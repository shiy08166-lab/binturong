import { HQ_FOLLOW_UP_ROW_PREFIX, hqMessagesForRoom, hqUnreadMentions } from "@t3tools/contracts";

import { unreadAttention } from "./chat";
import type { HqRegistryView } from "./registry";

/** Why something waits for the user. */
export type HqInboxKind = "mention" | "attention" | "approval" | "failed" | "join";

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
export function hqInboxItems(registry: HqRegistryView): readonly HqInboxItem[] {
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
    // A reminder is not activity: it must not restart the wait of a task aged by the room.
    const activity = rows.filter((row) => !row.id.startsWith(HQ_FOLLOW_UP_ROW_PREFIX));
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
      items.push({
        id: `attention:${row.id}`,
        kind: "attention",
        roomId: room.id,
        title: snippet(row.body),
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
