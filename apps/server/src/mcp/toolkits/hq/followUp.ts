import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  HQ_FOLLOW_UP_ROW_PREFIX,
  type HqMessageSetting,
  type HqRegistry,
} from "@t3tools/contracts";

/**
 * Follow-up reminders (t23, after alook's channel follow watchdog): a task nobody approved
 * and a contact nobody let in are said again after 5, 15, 30, 45 and 60 minutes, then left
 * alone. Nothing is stored for this; a reminder row's id (`<prefix><key>:<step>`, a prefix
 * shared with the web) is what tells which steps already went out.
 */

/** Minutes an item may wait before each reminder; the last step is the last reminder. */
const HQ_FOLLOW_UP_STEPS_MINUTES: readonly number[] = [5, 15, 30, 45, 60];
const STEP_MS: readonly number[] = HQ_FOLLOW_UP_STEPS_MINUTES.map((minutes) => minutes * 60 * 1000);

/**
 * An item older than this is never reminded. It also keeps a restart quiet: the steps end at
 * 60 minutes, so only a clock that jumped or an item restored from an old snapshot can exceed it.
 */
export const HQ_FOLLOW_UP_CAP_MS = 3 * 60 * 60 * 1000;

/** One thing that waits for the user, with the moment the wait started. */
export interface HqFollowUpTarget {
  /** `task:<id>` or `join:<id>`; stable while the cause is the same. */
  readonly key: string;
  readonly roomId: string;
  /** When the item entered the state that waits for the user. */
  readonly sinceMs: number;
  /** The reminder for a waited time, e.g. "the task \"Fix login\" in Ops has waited 15 min". */
  readonly describe: (waited: string) => string;
}

/** A reminder whose time has come. */
export interface HqFollowUp {
  readonly target: HqFollowUpTarget;
  /** Index into the step list; also the suffix of the row id. */
  readonly step: number;
  readonly row: HqMessageSetting;
}

/** "23 min", "1 h" or "1 h 12 min"; never "0 min", so a reminder always names a real wait. */
export const hqWaitedLabel = (waitedMs: number): string => {
  const minutes = Math.max(1, Math.floor(waitedMs / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

/**
 * Everything currently waiting for the user, in registry order. The same causes the "Needs
 * you" inbox lists as approval and join, with two omissions: a task whose dependencies are
 * not done is waiting for other work, not for the user, and nothing is listed without a
 * moment to measure from (a task then falls back to its room's latest row, like the inbox).
 */
export const hqFollowUpTargets = (registry: HqRegistry): ReadonlyArray<HqFollowUpTarget> => {
  // A reminder is not activity: counting it would move the wait's start forward on every step.
  const lastRow = new Map<string, number>();
  for (const row of registry.messages ?? []) {
    if (
      row.id.startsWith(HQ_FOLLOW_UP_ROW_PREFIX) ||
      row.id.startsWith(HQ_CROSS_REVIEW_ROW_PREFIX)
    ) {
      continue;
    }
    if (row.createdAt > (lastRow.get(row.roomId) ?? 0)) lastRow.set(row.roomId, row.createdAt);
  }
  const roomName = (roomId: string): string =>
    registry.rooms.find((room) => room.id === roomId)?.name ?? roomId;
  const agentName = (agentKey: string): string =>
    registry.agents.find((agent) => agent.key === agentKey)?.name ?? agentKey;
  const done = new Set(
    registry.tasks.filter((task) => task.status === "done").map((task) => task.id),
  );

  const targets: HqFollowUpTarget[] = [];
  for (const task of registry.tasks) {
    if (task.status !== "proposed" && task.status !== "waiting_approval") continue;
    if ((task.dependsOn ?? []).some((dependency) => !done.has(dependency))) continue;
    const sinceMs = task.statusAt ?? lastRow.get(task.roomId);
    if (sinceMs === undefined) continue;
    const what =
      task.status === "proposed" ? "for approval" : "for an approval inside the thread running it";
    targets.push({
      key: `task:${task.id}`,
      roomId: task.roomId,
      sinceMs,
      describe: (waited) =>
        `Still waiting for you: the task "${task.title}" in ${roomName(task.roomId)} has waited ${waited} ${what}.`,
    });
  }
  for (const request of registry.membershipRequests) {
    if (request.state !== "pending") continue;
    targets.push({
      key: `join:${request.id}`,
      roomId: request.roomId,
      sinceMs: request.ts,
      describe: (waited) =>
        `Still waiting for you: ${agentName(request.agentKey)} has waited ${waited} to join ${roomName(request.roomId)}.`,
    });
  }
  return targets;
};

/**
 * The reminders due right now: at most one per waiting item, for the newest step that has
 * passed and was not recorded yet. A step already in the room log is not repeated, and so is
 * every step below it: the log keeps the highest step per item even if older rows were archived.
 */
export const hqFollowUpDue = (registry: HqRegistry, now: number): ReadonlyArray<HqFollowUp> => {
  const remindedThrough = new Map<string, number>();
  for (const row of registry.messages ?? []) {
    if (!row.id.startsWith(HQ_FOLLOW_UP_ROW_PREFIX)) continue;
    const separator = row.id.lastIndexOf(":");
    const step = Number(row.id.slice(separator + 1));
    const key = row.id.slice(HQ_FOLLOW_UP_ROW_PREFIX.length, separator);
    if (Number.isInteger(step) && step >= 0) {
      remindedThrough.set(key, Math.max(step, remindedThrough.get(key) ?? -1));
    }
  }

  const due: HqFollowUp[] = [];
  for (const target of hqFollowUpTargets(registry)) {
    const waited = now - target.sinceMs;
    if (waited < 0 || waited > HQ_FOLLOW_UP_CAP_MS) continue;
    let step = -1;
    for (const [index, ms] of STEP_MS.entries()) {
      if (waited >= ms) step = index;
    }
    // The first step's index is 0; "reminded through -1" means nothing was sent yet.
    if (step <= (remindedThrough.get(target.key) ?? -1)) continue;
    due.push({
      target,
      step,
      row: {
        id: `${HQ_FOLLOW_UP_ROW_PREFIX}${target.key}:${step}`,
        roomId: target.roomId,
        authorKey: "system",
        kind: "system",
        body: target.describe(hqWaitedLabel(waited)),
        mentions: [],
        createdAt: now,
        delivery: "sent",
        attention: false,
      },
    });
  }
  return due;
};
