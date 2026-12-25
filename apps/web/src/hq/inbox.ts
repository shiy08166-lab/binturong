import { msg } from "gt-react";
import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  HQ_FOLLOW_UP_ROW_PREFIX,
  hqMessagesForRoom,
  hqRoomModeratorKey,
  hqUnreadMentions,
  type HqMessageSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";

import { m } from "../i18n/messages";
import { unreadAttention } from "./chat";
import type { HqRegistryView } from "./registry";

/** Why something waits for the user. */
export type HqInboxKind =
  | "mention"
  | "attention"
  | "approval"
  | "failed"
  | "join"
  | "review"
  | "question"
  | "moderator_failed"
  | "host_reminder";

/** Moderator signal rows (t34/t35): attention rows carrying a plain-language reason in `body`. */
export const HQ_MODERATOR_FAILURE_ROW_PREFIX = "hq-mod-failure:";
export const HQ_HOST_ROOM_REMINDER_ROW_PREFIX = "hq-mod-host-reminder:";
const HQ_MODERATOR_INCIDENT_ROW_PREFIX = "hq-mod-incident:";

/** Which inbox kind a moderator signal row raises, or null for any other row. */
function hqModeratorSignalKind(messageId: string): "moderator_failed" | "host_reminder" | null {
  if (messageId.startsWith(HQ_HOST_ROOM_REMINDER_ROW_PREFIX)) return "host_reminder";
  if (
    messageId.startsWith(HQ_MODERATOR_FAILURE_ROW_PREFIX) ||
    messageId.startsWith(HQ_MODERATOR_INCIDENT_ROW_PREFIX)
  )
    return "moderator_failed";
  return null;
}

/** A bookkeeping row never counts as room activity, so it cannot restart a task's wait. */
function isHqBookkeepingRow(messageId: string): boolean {
  return (
    messageId.startsWith(HQ_FOLLOW_UP_ROW_PREFIX) ||
    messageId.startsWith(HQ_CROSS_REVIEW_ROW_PREFIX) ||
    hqModeratorSignalKind(messageId) !== null
  );
}

/** Attention row prefixes the cross-review pipeline (t31) raises; each names the task it is about. */
const REVIEW_ROW_PREFIXES = [
  "hq-review-unresolved:",
  "hq-review-unclear:",
  "hq-review-fix-stopped:",
] as const;

/** The cross-review row prefix a message id starts with, or null for any other row. */
function hqReviewRowPrefix(messageId: string): (typeof REVIEW_ROW_PREFIXES)[number] | null {
  return REVIEW_ROW_PREFIXES.find((prefix) => messageId.startsWith(prefix)) ?? null;
}

/** Inbox title for a cross-review attention row, naming the task it is about. */
function hqReviewTitle(prefix: (typeof REVIEW_ROW_PREFIXES)[number], title: string): string {
  switch (prefix) {
    case "hq-review-unresolved:":
      return m(msg("Cross-review unresolved: {title}"), { title });
    case "hq-review-unclear:":
      return m(msg("Review verdict unrecognized: {title}"), { title });
    case "hq-review-fix-stopped:":
      return m(msg("Fix task not finished: {title}"), { title });
  }
}

/**
 * One thing that waits for the user. Every item is derived from the registry, so it
 * leaves the inbox the moment its cause is settled: a mention or an escalation once the
 * room is read, a task once it is approved, retried or cancelled, a request once decided.
 */
export interface HqInboxItem {
  /** `${kind}:${id of the row, task or request}`; stable while the cause is the same. */
  readonly id: string;
  readonly kind: HqInboxKind;
  readonly roomId: string;
  /** Who or what waits, as one short line under the room name. */
  readonly title: string;
  /**
   * When the cause appeared. A task takes the moment it entered its waiting status, or its
   * room's latest row on older tasks that were saved before that stamp existed.
   */
  readonly createdAt: number;
  /** More than one coding-thread request folded into this item (t32). */
  readonly count?: number;
  /** Short previews of the folded requests (t32), newest first. */
  readonly previews?: readonly string[];
  /** Coding-thread request targets this item stands for (t32). */
  readonly targets?: readonly HqCodingThreadTarget[];
}

/** One pending approval or question on a coding thread, addressable by thread + request. */
export interface HqCodingThreadTarget {
  readonly environmentId: string;
  readonly threadId: string;
  readonly requestId: string;
}

const SNIPPET_LENGTH = 80;
const HOST_LABEL = "Binturong";
const MINUTE_MS = 60_000;

/** How long an item has waited, compact: "12m" or "1h 5m"; empty under a minute. */
export function hqWaitedLabel(createdAt: number, now = Date.now()): string {
  const minutes = Math.floor((now - createdAt) / MINUTE_MS);
  if (minutes < 1) return "";
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
}

/**
 * Everything that waits for the user, across rooms, newest first. Nothing here is
 * stored: the inbox is a view of the registry, so it cannot drift from the rooms.
 */
export function hqInboxItems(
  registry: HqRegistryView,
  now: number = Date.now(),
): readonly HqInboxItem[] {
  const items: HqInboxItem[] = [];
  const lastActivity = new Map<string, number>();
  const snippet = (body: string): string =>
    body.length > SNIPPET_LENGTH ? `${body.slice(0, SNIPPET_LENGTH)}…` : body;
  const authorLabel = (authorKey: string): string =>
    authorKey === "host"
      ? HOST_LABEL
      : registry.agents.find((agent) => agent.key === authorKey)?.shortName || authorKey;

  for (const room of registry.rooms) {
    const rows = hqMessagesForRoom(registry.messages, room.id);
    // A reminder or a cross-review bookkeeping row is not activity: it must not restart the
    // wait of a task aged by the room.
    const activity = rows.filter((row) => !isHqBookkeepingRow(row.id));
    lastActivity.set(room.id, activity.at(-1)?.createdAt ?? 0);
    const mentions = hqUnreadMentions(registry.messages, registry.readMarks, room.id);
    const mentioned = new Set(mentions.map((row) => row.id));
    for (const row of mentions) {
      if (row.authorKey === "user") continue;
      items.push({
        id: `mention:${row.id}`,
        kind: "mention",
        roomId: room.id,
        title: `${authorLabel(row.authorKey)}: ${snippet(row.body)}`,
        createdAt: row.createdAt,
      });
    }
    for (const row of unreadAttention(rows, registry.readMarks, room.id)) {
      // A row that both mentions the user and escalates is one thing to read, not two.
      if (mentioned.has(row.id)) continue;
      const moderatorKind = hqModeratorSignalKind(row.id);
      if (moderatorKind !== null) {
        if (moderatorKind === "host_reminder" && hqRoomModeratorKey(registry, room) !== "host")
          continue;
        const status = m(moderatorKind === "host_reminder" ? msg("Waiting") : msg("Failed"));
        const reason = snippet(row.body);
        items.push({
          id: `${moderatorKind}:${row.id}`,
          kind: moderatorKind,
          roomId: room.id,
          // The reason is carried by the row body, never replaced with a blank banner.
          title: reason.length === 0 ? status : reason,
          createdAt: row.createdAt,
        });
        continue;
      }
      const review = hqReviewRowPrefix(row.id);
      if (review !== null) {
        const taskTitle = registry.tasks.find(
          (task) => task.id === row.id.slice(review.length),
        )?.title;
        items.push({
          id: `review:${row.id}`,
          kind: "review",
          roomId: room.id,
          title: hqReviewTitle(review, taskTitle ?? row.body),
          createdAt: row.createdAt,
        });
        continue;
      }
      items.push({
        id: `attention:${row.id}`,
        kind: "attention",
        roomId: room.id,
        title: snippet(row.body),
        createdAt: row.createdAt,
      });
    }
    // A question card waits for its pick until the user answers it or the deadline closes it.
    for (const row of rows) {
      const question = row.question;
      if (question === undefined || now >= question.deadline) continue;
      if (rows.some((candidate) => candidate.questionAnswer?.questionId === row.id)) continue;
      items.push({
        id: `question:${row.id}`,
        kind: "question",
        roomId: room.id,
        title: `${authorLabel(row.authorKey)}: ${snippet(row.body)}`,
        createdAt: row.createdAt,
      });
    }
  }

  for (const task of registry.tasks) {
    const kind =
      task.status === "proposed" || task.status === "waiting_approval"
        ? "approval"
        : task.status === "failed"
          ? "failed"
          : null;
    if (kind === null) continue;
    items.push({
      id: `${kind}:${task.id}`,
      kind,
      roomId: task.roomId,
      title: task.title,
      createdAt: task.statusAt ?? lastActivity.get(task.roomId) ?? 0,
    });
  }

  for (const request of registry.membershipRequests) {
    if (request.state !== "pending") continue;
    items.push({
      id: `join:${request.id}`,
      kind: "join",
      roomId: request.roomId,
      title:
        registry.agents.find((agent) => agent.key === request.agentKey)?.name ?? request.agentKey,
      createdAt: request.ts,
    });
  }

  return items.sort(
    (left, right) => right.createdAt - left.createdAt || (left.id < right.id ? -1 : 1),
  );
}

/**
 * The moderator failure row that left `task` waiting, if any. The server names the task in the
 * row id (`hq-mod-failure:<roomId>:<triggerRowId>:<taskId>`) or in the reason body; when the
 * task is still proposed and the row is newer than its status stamp, the room's latest failure
 * row is the reason it never dispatched.
 */
export function hqModeratorFailureForTask(
  messages: readonly HqMessageSetting[],
  task: HqTaskSetting,
  tasks: readonly HqTaskSetting[] = [task],
): HqMessageSetting | undefined {
  const failureRows = messages.filter(
    (row) =>
      row.roomId === task.roomId &&
      hqModeratorSignalKind(row.id) === "moderator_failed" &&
      row.body.trim().length > 0,
  );
  if (failureRows.length === 0) return undefined;
  const named = failureRows.find((row) => row.id.endsWith(`:${task.id}`));
  if (named !== undefined) return named;
  const byTitle = failureRows.find((row) => row.body.includes(task.title));
  if (byTitle !== undefined) return byTitle;
  if (task.status !== "proposed" && task.status !== "failed") return undefined;
  const pending = tasks
    .filter(
      (candidate) =>
        candidate.roomId === task.roomId &&
        (candidate.status === "proposed" || candidate.status === "failed"),
    )
    .sort((left, right) => (right.statusAt ?? 0) - (left.statusAt ?? 0));
  if (pending[0]?.id !== task.id) return undefined;
  const stamp = task.statusAt ?? 0;
  return failureRows.filter((row) => row.createdAt >= stamp).at(-1);
}
