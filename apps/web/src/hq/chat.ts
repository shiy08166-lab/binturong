import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  HQ_MIRROR_ROW_PREFIX,
  hqRoomOfflineMemberKeys,
  hqRoomRole,
  type HqMessageSetting,
  type HqRoomSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { hqSeatHealth, type HqTimelineEntry } from "./model";
import type { HqAgent } from "./registry";

/** The user is named in mentions by this key; there is no registry row for it. */
export const HQ_USER_KEY = "user";
export const HQ_HOST_KEY = "host";

const ASCII_WORD = /[A-Za-z0-9_]/;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
]);

const TODAY_LABEL = msg("Today");
const YESTERDAY_LABEL = msg("Yesterday");
const NOW_LABEL = msg("now");
const OFFLINE_DELIVERY_HINT = msg(
  "{count, plural, one {{count} member offline, delivered when they are back} other {{count} members offline, delivered when they are back}}",
);

export interface HqMentionSpan {
  /** Offset of the "@" in the body. */
  readonly start: number;
  /** Offset just past the name (exclusive). */
  readonly end: number;
  readonly key: string;
}

type Mentionable = Pick<HqAgent, "key" | "name" | "shortName">;

interface MentionCandidate {
  readonly key: string;
  readonly alias: string;
  readonly lower: string;
}

/** Every name a contact answers to, longest first so "@DSH" never resolves to "@D". */
function mentionCandidates(
  agents: readonly Mentionable[],
  userAliases: readonly string[],
): MentionCandidate[] {
  const candidates: MentionCandidate[] = [];
  for (const agent of agents) {
    for (const alias of [agent.shortName, agent.name, agent.key]) {
      if (alias.length > 0) candidates.push({ key: agent.key, alias, lower: alias.toLowerCase() });
    }
  }
  for (const alias of userAliases) {
    if (alias.length > 0) {
      candidates.push({ key: HQ_USER_KEY, alias, lower: alias.toLowerCase() });
    }
  }
  return candidates.sort((left, right) => right.lower.length - left.lower.length);
}

/**
 * "@shortName", "@name" or "@key" of a contact, or a user alias; case-insensitive and
 * ending at a word boundary ("@D" does not match inside "@Data"). The longest name wins;
 * between equal lengths the one typed exactly as written wins ("@d" is the key "d",
 * not the short name "D").
 */
export function mentionSpans(
  body: string,
  agents: readonly Mentionable[],
  userAliases: readonly string[] = [HQ_USER_KEY],
): HqMentionSpan[] {
  const candidates = mentionCandidates(agents, userAliases);
  const spans: HqMentionSpan[] = [];
  let index = 0;
  while (index < body.length) {
    const at = body.indexOf("@", index);
    if (at < 0) break;
    index = at + 1;
    const before = at > 0 ? body[at - 1] : undefined;
    if (before !== undefined && ASCII_WORD.test(before)) continue;
    let match: MentionCandidate | undefined;
    for (const candidate of candidates) {
      const name = body.slice(at + 1, at + 1 + candidate.alias.length);
      if (name.toLowerCase() !== candidate.lower) continue;
      const after = body[at + 1 + candidate.alias.length];
      if (after !== undefined && ASCII_WORD.test(after)) continue;
      const exact = candidate.alias === name;
      if (match === undefined) match = candidate;
      else if (match.alias.length > candidate.alias.length) break;
      else if (exact && match.alias !== name) match = candidate;
      if (exact) break;
    }
    if (match === undefined) continue;
    spans.push({ start: at, end: at + 1 + match.alias.length, key: match.key });
    index = at + 1 + match.alias.length;
  }
  return spans;
}

/** Contact keys and "user" named in a body, in order of appearance, without repeats. */
export function parseMentions(
  body: string,
  agents: readonly Mentionable[],
  userAliases: readonly string[] = [HQ_USER_KEY],
): string[] {
  const keys: string[] = [];
  for (const span of mentionSpans(body, agents, userAliases)) {
    if (!keys.includes(span.key)) keys.push(span.key);
  }
  return keys;
}

/** The "@…" the caret is in, so the composer can offer contacts while typing. */
export function mentionQuery(
  draft: string,
  caret: number,
): { readonly query: string; readonly startIndex: number } | null {
  const before = draft.slice(0, Math.max(0, Math.min(caret, draft.length)));
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  const fragment = before.slice(at + 1);
  if (/\s|@/.test(fragment)) return null;
  if (at > 0 && ASCII_WORD.test(before[at - 1]!)) return null;
  return { query: fragment.toLowerCase(), startIndex: at };
}

/** Contacts whose short name, name or key starts with the query, then those containing it. */
export function mentionSuggestions<T extends Mentionable>(
  agents: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.toLowerCase();
  const scored = agents.map((agent) => {
    const names = [agent.shortName, agent.name, agent.key].map((name) => name.toLowerCase());
    const rank = names.some((name) => name.startsWith(needle))
      ? 0
      : names.some((name) => name.includes(needle))
        ? 1
        : 2;
    return { agent, rank };
  });
  return scored
    .filter((entry) => entry.rank < 2)
    .sort((left, right) => left.rank - right.rank)
    .map((entry) => entry.agent);
}

/** The row the composer writes for the user: pending until the room's dispatch lands. */
export function buildUserMessage(input: {
  readonly roomId: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly now?: number;
  readonly id?: string;
  readonly replyToId?: string;
  /**
   * The group room's explicit dispatch button: files the row as kind "task" so the
   * moderator classifies it as a trigger even when the text carries no @. Casual chat
   * (no @, no button) stays kind "text" and never wakes a seat.
   */
  readonly dispatch?: boolean;
}): HqMessageSetting {
  const mentions = [...input.mentions];
  return {
    id: input.id ?? randomUUID(),
    roomId: input.roomId,
    authorKey: HQ_USER_KEY,
    kind: input.dispatch === true ? "task" : mentions.length > 0 ? "mention" : "text",
    body: input.body.trim(),
    mentions,
    createdAt: input.now ?? Date.now(),
    delivery: "pending",
    attention: false,
    ...(input.replyToId === undefined ? {} : { replyToId: input.replyToId }),
  };
}

export interface HqDayGroup<T> {
  readonly label: string;
  readonly rows: readonly T[];
}

function startOfLocalDay(epochMs: number): number {
  const date = new Date(epochMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * Rows split at day boundaries with a separator label: "Today", "Yesterday", or the
 * locale's date. Rows stay in their given order; a gap or a midnight crossing starts
 * a new group.
 */
export function groupMessagesByDay<T extends { readonly createdAt: number }>(
  rows: readonly T[],
  locale: string,
  now = Date.now(),
): Array<HqDayGroup<T>> {
  const formatter = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const today = startOfLocalDay(now);
  const yesterdayDate = new Date(today);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = yesterdayDate.getTime();
  const groups: Array<{ label: string; rows: T[] }> = [];
  let currentDay: number | null = null;
  for (const row of rows) {
    const day = Number.isFinite(row.createdAt) ? startOfLocalDay(row.createdAt) : today;
    if (currentDay !== day) {
      const label =
        day === today
          ? m(TODAY_LABEL)
          : day === yesterday
            ? m(YESTERDAY_LABEL)
            : formatter.format(new Date(day));
      groups.push({ label, rows: [] });
      currentDay = day;
    }
    groups[groups.length - 1]!.rows.push(row);
  }
  return groups;
}

/** Compact time for a room list: now, minutes, the clock, yesterday, then the date. */
export function formatRelativeTime(createdAt: number, now = Date.now(), locale?: string): string {
  const elapsed = now - createdAt;
  if (elapsed < 60 * 1000) return m(NOW_LABEL);
  if (elapsed < 60 * 60 * 1000) return `${Math.floor(elapsed / (60 * 1000))}m`;
  const today = startOfLocalDay(now);
  const day = startOfLocalDay(createdAt);
  if (day === today) {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
      new Date(createdAt),
    );
  }
  if (today - day <= DAY_MS) return m(YESTERDAY_LABEL);
  return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(
    new Date(createdAt),
  );
}

/** The newest row to mark read, or null when the room has nothing unread. */
export function nextReadMark(
  rows: readonly HqMessageSetting[],
  readMarks: Readonly<Record<string, string>> | undefined,
  roomId: string,
): string | null {
  const mark = readMarks?.[roomId];
  const index = mark === undefined ? -1 : rows.findIndex((row) => row.id === mark);
  const unread = rows.slice(index + 1);
  const needsAttention = unread.some(
    (row) => (row.authorKey !== HQ_USER_KEY && row.kind !== "system") || row.attention,
  );
  return needsAttention && rows.length > 0 ? rows[rows.length - 1]!.id : null;
}

/** Moderator escalations not read yet, oldest first; the newest one pins to the stream top. */
export function unreadAttention(
  rows: readonly HqMessageSetting[],
  readMarks: Readonly<Record<string, string>> | undefined,
  roomId: string,
): readonly HqMessageSetting[] {
  const mark = readMarks?.[roomId];
  const index = mark === undefined ? -1 : rows.findIndex((row) => row.id === mark);
  return rows.slice(index + 1).filter((row) => row.attention);
}

/** Moderator records the user may still undo: a mute or auto-approval nothing retracted. */
export function retractableRecords(
  records: readonly HqMessageSetting[],
  rows: readonly HqMessageSetting[],
): readonly HqMessageSetting[] {
  return records.filter(
    (record) =>
      (record.action === "mute" || record.action === "auto-approve") &&
      record.retractsId === undefined &&
      !rows.some((row) => row.retractsId === record.id),
  );
}

/**
 * The task a "task" row describes: a room-scoped title match first, then a mirror run
 * row (`${HQ_MIRROR_ROW_PREFIX}run:${threadId}:${runId}:${status}`) matched by the task
 * whose terminal `resultRef` names that run.
 */
export function taskForRow<
  T extends { readonly roomId: string; readonly title: string; readonly resultRef?: string },
>(row: HqMessageSetting, tasks: ReadonlyArray<T>): T | undefined {
  const byTitle = tasks.find((task) => task.roomId === row.roomId && task.title === row.body);
  if (byTitle !== undefined) return byTitle;
  if (!row.id.startsWith(HQ_MIRROR_ROW_PREFIX)) return undefined;
  const rest = row.id.slice(HQ_MIRROR_ROW_PREFIX.length);
  if (!rest.startsWith("run:")) return undefined;
  const runId = rest.split(":")[2];
  return tasks.find((task) => task.resultRef === `run:${runId}`);
}

export type HqSeatStates = Readonly<Record<string, EnvironmentThreadState | undefined>>;

function seatProjection(state: EnvironmentThreadState | undefined) {
  const projection = state?.data._tag === "Some" ? state.data.value : undefined;
  return projection
    ? {
        messages: projection.messages,
        failures: projection.visibleTurnItems.flatMap(({ item }) =>
          item.type === "error" ? [item] : [],
        ),
      }
    : undefined;
}

/** A seat is online while its thread is live or cached and not failing; same rule as a room. */
function hqSeatOnline(state: EnvironmentThreadState | undefined, now = Date.now()): boolean {
  if (state === undefined) return false;
  return (
    hqSeatHealth(
      { status: state.status, error: state.error._tag === "Some" ? state.error.value : null },
      seatProjection(state),
      now,
    ).kind === "online"
  );
}

function seatTyping(state: EnvironmentThreadState | undefined): boolean {
  const projection = state?.data._tag === "Some" ? state.data.value : undefined;
  if (projection === undefined) return false;
  return (
    projection.runs.some((run) => RUNNING_STATUSES.has(run.status)) ||
    projection.messages.some((message) => message.streaming)
  );
}

type SeatAgent = Pick<HqAgent, "key" | "seatThreadId">;

function seatStatesByAgent(agents: ReadonlyArray<SeatAgent>, seatStates: HqSeatStates) {
  return agents.map((agent) => ({ agent, state: seatStates[agent.seatThreadId] }));
}

/** Contact keys whose seat thread is connected right now. */
export function onlineAgentKeys(
  agents: ReadonlyArray<SeatAgent>,
  seatStates: HqSeatStates,
  now = Date.now(),
): ReadonlySet<string> {
  const online = new Set<string>();
  for (const { agent, state } of seatStatesByAgent(agents, seatStates)) {
    if (hqSeatOnline(state, now)) online.add(agent.key);
  }
  return online;
}

/** Contact keys whose seat thread is streaming a reply: the "typing…" line of a room. */
export function typingAgentKeys(
  agents: ReadonlyArray<SeatAgent>,
  seatStates: HqSeatStates,
): ReadonlySet<string> {
  const typing = new Set<string>();
  for (const { agent, state } of seatStatesByAgent(agents, seatStates)) {
    if (seatTyping(state)) typing.add(agent.key);
  }
  return typing;
}

export interface HqDeliveryHint {
  /** Members the dispatch cannot reach right now. */
  readonly keys: readonly string[];
  readonly count: number;
  /** "" when everyone is online. */
  readonly label: string;
}

/** "N members offline, delivered when they are back" for the room header. */
export function offlineDeliveryHint(
  room: HqRoomSetting,
  onlineKeys: ReadonlySet<string>,
): HqDeliveryHint {
  const keys = hqRoomOfflineMemberKeys(room, onlineKeys);
  return {
    keys,
    count: keys.length,
    label: keys.length === 0 ? "" : m(OFFLINE_DELIVERY_HINT, { count: keys.length }),
  };
}

export interface HqRoomMembers {
  /** The contact that owns a group (undefined when the host moderates). */
  readonly owner: HqAgent | undefined;
  /** Contacts that may speak, the owner excluded; a direct room lists its contact. */
  readonly members: readonly HqAgent[];
  readonly contacts: readonly HqAgent[];
  readonly observers: readonly HqAgent[];
}

/** The contacts of a room by role, in registry order, skipping keys of deleted contacts. */
export function groupRoomMembers(room: HqRoomSetting, agents: readonly HqAgent[]): HqRoomMembers {
  const byKey = new Map(agents.map((agent) => [agent.key, agent]));
  const keys = room.kind === "group" ? room.memberKeys : [room.agentKey];
  const contacts = keys.flatMap((key) => byKey.get(key) ?? []);
  const observers = room.kind === "group" ? (room.observerKeys ?? []) : [];
  const owner = contacts.find((agent) => hqRoomRole(room, agent.key) === "owner");
  return {
    owner,
    members: contacts.filter((agent) => agent !== owner),
    contacts,
    observers: observers.flatMap((key) => byKey.get(key) ?? []),
  };
}

export type HqStreamItem =
  | { readonly source: "ledger"; readonly row: HqMessageSetting }
  | { readonly source: "thread"; readonly entry: HqTimelineEntry };

/** Epoch milliseconds of a stream item, whatever it was minted from. */
export function hqStreamItemTime(item: HqStreamItem): number {
  return item.source === "ledger"
    ? item.row.createdAt
    : DateTime.toEpochMillis(item.entry.createdAt);
}

/** How far from its ledger row a relayed copy may land and still count as the same message. */
const TRANSCRIPT_BODY_DEDUPE_WINDOW_MS = 5 * 60_000;

/**
 * The stream: every ledger row, plus the seat thread's transcript where the log has no
 * row yet. Exact mirror-id identity dedupes at any age; the weaker author+body match
 * (including a mirror-truncated body) only covers a copy within the relay window —
 * a later repeat of an older message still shows.
 */
export function mergeRoomStream(
  rows: readonly HqMessageSetting[],
  timeline: readonly HqTimelineEntry[],
): HqStreamItem[] {
  const items: HqStreamItem[] = rows.map((row) => ({ source: "ledger", row }));
  for (const entry of timeline) {
    const mirrorId =
      entry.senderThreadId === undefined
        ? undefined
        : `${HQ_MIRROR_ROW_PREFIX}msg:${entry.senderThreadId}:${entry.id}`;
    const body = entry.text.trim();
    const entryMs = DateTime.toEpochMillis(entry.createdAt);
    const covered = rows.some((row) => {
      if (row.id === mirrorId) return true;
      if (row.authorKey !== entry.authorKey) return false;
      if (Math.abs(row.createdAt - entryMs) > TRANSCRIPT_BODY_DEDUPE_WINDOW_MS) return false;
      return (
        row.body === body || (row.body.endsWith("…") && body.startsWith(row.body.slice(0, -1)))
      );
    });
    if (!covered) items.push({ source: "thread", entry });
  }
  return items.sort((left, right) => hqStreamItemTime(left) - hqStreamItemTime(right));
}

/** Human label for a task status; the i18n layer maps the English source per locale. */
export function hqTaskStatusLabel(status: HqTaskSetting["status"]): string {
  switch (status) {
    case "proposed":
      return m(msg("Proposed"));
    case "approved":
      return m(msg("Approved"));
    case "running":
      return m(msg("Running"));
    case "waiting_approval":
      return m(msg("Waiting approval"));
    case "blocked":
      return m(msg("Blocked"));
    case "done":
      return m(msg("Done"));
    case "failed":
      return m(msg("Failed"));
    case "cancelled":
      return m(msg("Cancelled"));
    default:
      return status;
  }
}
