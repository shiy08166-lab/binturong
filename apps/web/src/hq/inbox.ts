import { msg } from "gt-react";
import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  HQ_FOLLOW_UP_ROW_PREFIX,
  hqMessagesForRoom,
  hqUnreadMentions,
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
  | "question";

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
    const activity = rows.filter(
      (row) =>
        !row.id.startsWith(HQ_FOLLOW_UP_ROW_PREFIX) &&
        !row.id.startsWith(HQ_CROSS_REVIEW_ROW_PREFIX),
    );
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
