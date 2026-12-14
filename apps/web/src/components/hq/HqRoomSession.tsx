import type { EnvironmentId, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";

import { hqRoomHealth, toHqTimeline, type HqHealth, type HqTimelineEntry } from "../../hq/model";
import {
  hqRecoveryBanner,
  hqRoomRecovery,
  type HqRecoveryBanner,
  type HqRecoverySnapshot,
} from "../../hq/recovery";
import type { HqAgent, HqRoom } from "../../hq/registry";
import { useEnvironmentThread } from "../../state/threads";

export interface HqRoomSession {
  readonly connection: EnvironmentThreadState;
  readonly projection: OrchestrationV2ThreadProjection | undefined;
  readonly timeline: readonly HqTimelineEntry[];
  readonly health: HqHealth;
  /** Freshness of this room, and whether the user should refetch it. */
  readonly recovery: HqRecoveryBanner;
  /** Machine-readable freshness: the composer reads the phase to block sending offline. */
  readonly recoverySnapshot: HqRecoverySnapshot;
}

/**
 * A view of the canonical seat thread; HQ never owns a second message store. It turns the native
 * connection status into the freshness the user reads alongside the conversation.
 *
 * `sessionLost` marks a room whose thread id could not be launched: a missing thread then means
 * the session is gone, not that the room is waiting for its first message.
 */
export function useHqRoomSession(
  environmentId: EnvironmentId | null,
  room: HqRoom,
  agents: readonly HqAgent[],
  sessionLost = false,
  now: number,
): HqRoomSession {
  const connection = useEnvironmentThread(environmentId, room.threadId);
  const projection = connection.data._tag === "Some" ? connection.data.value : undefined;
  const timeline = projection ? toHqTimeline(projection.messages, room, agents) : [];

  const health = hqRoomHealth(
    {
      status: connection.status,
      error: connection.error._tag === "Some" ? connection.error.value : null,
    },
    projection
      ? {
          messages: projection.messages,
          failures: projection.visibleTurnItems.flatMap(({ item }) =>
            item.type === "error" ? [item] : [],
          ),
        }
      : undefined,
    now,
  );

  const recoveryInput = {
    status: connection.status,
    hasConnectionError: connection.error._tag === "Some",
    historyError: connection.history.error,
    roomKind: room.kind,
    sessionLost,
  };
  const recoverySnapshot = hqRoomRecovery(recoveryInput);
  const recovery = hqRecoveryBanner(recoverySnapshot);

  return { connection, projection, timeline, health, recovery, recoverySnapshot };
}
