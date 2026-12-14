import type { HqTaskSetting } from "@t3tools/contracts";

/**
 * What is running right now, counted by owner. "Working" means a task of that contact
 * is running somewhere in HQ; it is a different fact from being online, which only says
 * the contact's session answers.
 */
export interface HqRunningSummary {
  /** Running tasks in every room. */
  readonly total: number;
  /** Running tasks per contact key. */
  readonly byAgent: ReadonlyMap<string, number>;
  /** Running tasks per room id. */
  readonly byRoom: ReadonlyMap<string, number>;
}

const count = (map: Map<string, number>, key: string | undefined): void => {
  if (key === undefined) return;
  map.set(key, (map.get(key) ?? 0) + 1);
};

export function hqRunningSummary(tasks: readonly HqTaskSetting[]): HqRunningSummary {
  const byAgent = new Map<string, number>();
  const byRoom = new Map<string, number>();
  for (const task of tasks) {
    if (task.status !== "running") continue;
    count(byAgent, task.agentKey);
    count(byRoom, task.roomId);
  }
  return {
    total: [...byRoom.values()].reduce((sum, value) => sum + value, 0),
    byAgent,
    byRoom,
  };
}
