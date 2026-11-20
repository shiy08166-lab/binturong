import type { EnvironmentId } from "@t3tools/contracts";

import { hqRoomHealth, toHqTimeline } from "../../hq/model";
import type { HqAgent, HqRoom } from "../../hq/registry";
import { useEnvironmentThread } from "../../state/threads";

/** A view of the canonical seat thread; HQ never owns a second message store. */
export function useHqRoomSession(
  environmentId: EnvironmentId | null,
  room: HqRoom,
  agents: readonly HqAgent[],
) {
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
  );
  return { connection, projection, timeline, health };
}
