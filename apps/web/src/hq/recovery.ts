import { msg } from "gt-react";

import { m } from "../i18n/messages";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";

/**
 * C4 recovery: one room's connection, as the user should read it. The projection keeps the last
 * snapshot on screen, so these phases describe freshness rather than presence of data.
 */
/**
 * "new": a group room whose thread does not exist yet; the first send creates it.
 * "unbound": a direct room whose contact has no seat thread yet.
 * "unavailable": the session was deleted, or creating it failed and its id is spent.
 */
export type HqConnectionPhase =
  | "new"
  | "live"
  | "catching-up"
  | "cached"
  | "offline"
  | "unbound"
  | "unavailable";

export type HqRecoveryReason = "none" | "cached" | "history-error";

export interface HqRecoverySnapshot {
  readonly phase: HqConnectionPhase;
  readonly needsResync: boolean;
  readonly reason: HqRecoveryReason;
}

/**
 * The server answers "not found" both for a thread that was never created and for one that
 * was deleted, so the client state calls both "deleted". What it means depends on the room:
 * a group room creates its thread on the first send, a direct room's thread is its contact's
 * seat and only the contact can provide it, and an id whose launch already failed is spent.
 */
function hqConnectionPhase(
  status: EnvironmentThreadState["status"],
  hasError: boolean,
  roomKind: "group" | "direct",
  sessionLost: boolean,
): HqConnectionPhase {
  if (status === "deleted") {
    if (sessionLost) return "unavailable";
    return roomKind === "direct" ? "unbound" : "new";
  }
  if (hasError) return "offline";
  if (status === "live") return "live";
  if (status === "cached") return "cached";
  return "catching-up";
}

export function hqRoomRecovery(input: {
  readonly status: EnvironmentThreadState["status"];
  readonly hasConnectionError: boolean;
  readonly historyError: string | null;
  readonly roomKind: "group" | "direct";
  /** The room's thread id could not be launched, so it will never come back as it is. */
  readonly sessionLost?: boolean;
}): HqRecoverySnapshot {
  const phase = hqConnectionPhase(
    input.status,
    input.hasConnectionError,
    input.roomKind,
    input.sessionLost === true,
  );
  if (input.historyError !== null) {
    return { phase, needsResync: true, reason: "history-error" };
  }
  // A cached snapshot is history, not the live conversation: say so and offer a refetch.
  if (phase === "cached") {
    return { phase, needsResync: true, reason: "cached" };
  }
  // An interrupted stream keeps the last snapshot on screen, so it is stale by definition.
  if (phase === "offline") {
    return { phase, needsResync: true, reason: "none" };
  }
  return { phase, needsResync: false, reason: "none" };
}

const HQ_CATCHING_UP_LABEL = msg("正在追平");
const HQ_CACHED_LABEL = msg("显示缓存");
const HQ_OFFLINE_CONNECTION_LABEL = msg("连接中断");
const HQ_UNBOUND_LABEL = msg("Contact not connected yet");
const HQ_UNAVAILABLE_LABEL = msg("会话不可用");
const HQ_CATCHING_UP_DETAIL = msg("正在重新同步这条会话，历史会保持可见。");
const HQ_CACHED_DETAIL = msg("当前显示的是缓存快照，不是实时会话。");
const HQ_HISTORY_ERROR_DETAIL = msg("加载更早的历史时出错。");
const HQ_UNBOUND_DETAIL = msg(
  "The conversation appears here once this contact connects to Binturong.",
);
const HQ_RESYNC_LABEL = msg("重新同步");

export interface HqRecoveryBanner {
  /** Null when the room needs no banner: live and consistent. */
  readonly label: string | null;
  readonly detail: string | null;
  readonly actionLabel: string | null;
}

export function hqRecoveryBanner(snapshot: HqRecoverySnapshot): HqRecoveryBanner {
  const actionLabel = snapshot.needsResync ? m(HQ_RESYNC_LABEL) : null;
  switch (snapshot.reason) {
    case "history-error":
      return { label: m(HQ_CACHED_LABEL), detail: m(HQ_HISTORY_ERROR_DETAIL), actionLabel };
    case "cached":
      return { label: m(HQ_CACHED_LABEL), detail: m(HQ_CACHED_DETAIL), actionLabel };
    case "none":
      break;
  }
  switch (snapshot.phase) {
    case "new":
      return { label: null, detail: null, actionLabel: null };
    case "catching-up":
      return { label: m(HQ_CATCHING_UP_LABEL), detail: m(HQ_CATCHING_UP_DETAIL), actionLabel };
    case "offline":
      return { label: m(HQ_OFFLINE_CONNECTION_LABEL), detail: null, actionLabel };
    case "unbound":
      return { label: m(HQ_UNBOUND_LABEL), detail: m(HQ_UNBOUND_DETAIL), actionLabel };
    case "unavailable":
      return { label: m(HQ_UNAVAILABLE_LABEL), detail: null, actionLabel };
    case "cached":
      return { label: m(HQ_CACHED_LABEL), detail: m(HQ_CACHED_DETAIL), actionLabel };
    case "live":
      return { label: null, detail: null, actionLabel: null };
  }
}
