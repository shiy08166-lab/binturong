import {
  hqRegistryUpsertTask,
  type HqMessageSetting,
  type HqRegistry,
  type HqRoomSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";

import { appendModeratorRecord } from "../mcp/toolkits/hq/moderator.ts";

/**
 * Bounded recovery for agentic HQ moderator rounds (t34) and host-moderated rooms (t35).
 * All signals are deterministic, attention-bearing registry rows so they flow through the
 * ordinary HQ inbox and never duplicate on bus replay. The optional host auto-dispatch
 * fallback is strictly default-off; a human moderates those rooms unless explicitly opted in.
 */

/** Maximum automatic retries of a failed moderator round, beyond the initial attempt. */
export const HQ_MODERATOR_RETRY_LIMIT = 2;

/** Bounded backoff per retry attempt (1-based), in milliseconds. */
const HQ_MODERATOR_RETRY_BACKOFF_MS: ReadonlyArray<number> = [1_500, 3_000];

/** Deterministic attention row for a moderator round that failed after its retries. */
const HQ_MODERATOR_FAILURE_ROW_PREFIX = "hq-mod-failure:";

/** Deterministic lightweight reminder for a host-moderated room thread. */
const HQ_MODERATOR_HOST_REMINDER_ROW_PREFIX = "hq-mod-host-reminder:";

/** Opt-in env var for the host-room auto-dispatch fallback (default off). */
export const HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV = "HQ_MODERATOR_HOST_AUTO_DISPATCH";

export const hqModeratorFailureRowId = (
  roomId: string,
  triggerRowId: string,
  taskId?: string,
): string =>
  `${HQ_MODERATOR_FAILURE_ROW_PREFIX}${roomId}:${triggerRowId}` +
  (taskId === undefined ? "" : `:${taskId}`);

export const hqModeratorHostReminderRowId = (roomId: string, triggerRowId: string): string =>
  `${HQ_MODERATOR_HOST_REMINDER_ROW_PREFIX}${roomId}:${triggerRowId}`;

export const hqModeratorRetryBackoffMs = (attempt: number): number =>
  HQ_MODERATOR_RETRY_BACKOFF_MS[
    Math.min(Math.max(Math.floor(attempt), 1), HQ_MODERATOR_RETRY_BACKOFF_MS.length) - 1
  ] ?? 3_000;

/** Default-off: the host decides in host-moderated rooms unless this is explicitly "1". */
export const hqModeratorHostAutoDispatchEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => env[HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV] === "1";

export const hqModeratorFailureBody = (
  moderatorKey: string,
  retries: number,
  reason: string,
): string =>
  `Moderator ${moderatorKey} failed after ${retries} automatic retries: ${reason}. ` +
  "Needs you: retry the task, switch the moderator, or take over manually.";

export const hqModeratorHostReminderBody = (reason: string): string =>
  `Host-moderated room thread ${reason}. ` +
  "Needs you: create a task, reply to the room, or take over manually.";

/** Append one deterministic attention-bearing system/log row, refusing duplicate ids. */
export const hqModeratorAppendAttentionRow = (
  registry: HqRegistry,
  room: HqRoomSetting,
  moderatorKey: string,
  row: Omit<HqMessageSetting, "authorKey">,
): HqRegistry =>
  appendModeratorRecord(registry, room, moderatorKey, {
    ...row,
    kind: "system",
    mentions: [],
    delivery: "sent",
    attention: true,
    action: "escalate",
  });

/**
 * Flip a still-proposed task to failed so the existing web Retry action becomes available
 * (web only offers Retry on failed tasks). Never mutates a task already past proposed.
 */
export const hqModeratorMarkTaskRetryable = (
  registry: HqRegistry,
  task: HqTaskSetting,
  now: number,
  failureRowId: string,
): HqRegistry =>
  task.status === "proposed"
    ? hqRegistryUpsertTask(
        registry,
        {
          ...task,
          status: "failed",
          statusAt: now,
          resultRef: failureRowId,
        },
        now,
      )
    : registry;

/** Select the proposed task most plausibly waiting on this round, if any. */
export const hqModeratorProposedTaskForRoom = (
  registry: HqRegistry,
  roomId: string,
  preferredTaskId?: string,
): HqTaskSetting | undefined => {
  const tasks = (registry.tasks ?? []).filter((task) => task.roomId === roomId);
  if (preferredTaskId !== undefined) {
    const preferred = tasks.find((task) => task.id === preferredTaskId);
    if (preferred !== undefined) return preferred;
  }
  return [...tasks].reverse().find((task) => task.status === "proposed");
};
