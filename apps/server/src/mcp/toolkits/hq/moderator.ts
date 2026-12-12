import {
  hqMembershipAutoDecision,
  hqRegistryAppendMessage,
  hqRegistryDecideRoomMembershipWithEvent,
  hqRoomDispatchTargets,
  hqRoomModeratorKey,
  hqRoomRole,
  type HqMessageSetting,
  type HqRegistry,
  type HqRoomSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";

/**
 * Silent moderator automation: every rule leaves a thin system record in the room
 * log (attention false); only an escalation asks the user. Nothing waits for a
 * contact or fails: work that cannot be dispatched stays in the log.
 */

/** Retries the moderator grants a failing task before it escalates to the user. */
export const HQ_TASK_RETRY_LIMIT = 2;

export type HqModeratorInput =
  | {
      readonly roomId: string;
      readonly event: "membership-requested";
      readonly requestId: string;
      readonly agentKey: string;
    }
  | {
      readonly roomId: string;
      readonly event: "dispatch";
      /** Contact keys and "user" named in the message being dispatched. */
      readonly mentioned: ReadonlyArray<string>;
      /** Contacts online right now; everyone else is left for the log. */
      readonly onlineKeys: ReadonlySet<string>;
    }
  | {
      readonly roomId: string;
      readonly event: "task-failed";
      readonly taskId: string;
      /** 1 for the first failure, counted up per retry. */
      readonly attempt: number;
      /**
       * Contacts the caller deems able to take the task over (C5: capable group
       * members other than the failed assignee). Empty or omitted means nobody.
       */
      readonly reassignableKeys?: ReadonlyArray<string>;
    }
  | {
      readonly roomId: string;
      readonly event: "moderator-stuck";
      readonly moderatorKey: string;
      /** How long the pending coordination round made no progress. */
      readonly stuckMs: number;
      /** "timeout" is the silent deadline; "failed" is the engine's explicit failure. */
      readonly reason: "timeout" | "failed";
    }
  | {
      readonly roomId: string;
      readonly event: "moderator-offline";
      readonly moderatorKey: string;
    };

export interface HqModeratorOutcome {
  readonly registry: HqRegistry;
  /** The records this run appended, in order; empty when the rule decided to stay silent. */
  readonly records: ReadonlyArray<HqMessageSetting>;
}

export interface HqModeratorOptions {
  /** Id of the record; defaults to a deterministic id from the event, so a replay is a no-op. */
  readonly recordId?: string;
}

const agentName = (registry: HqRegistry, agentKey: string): string =>
  registry.agents.find((agent) => agent.key === agentKey)?.name ?? agentKey;

/**
 * Whether a contact may write in the log as itself: the contact of a direct
 * room, or an owner or member of a group. Observers and outsiders may not.
 */
export const hqRoomCanPost = (room: HqRoomSetting, agentKey: string): boolean => {
  if (room.kind === "direct") return room.agentKey === agentKey;
  const role = hqRoomRole(room, agentKey);
  return role === "owner" || role === "member";
};

/**
 * Contacts that may take a failed task over (C5): members of the task's group
 * room other than the assignee that declare at least one capability. Pure
 * registry data; live providers are re-checked when a dispatch actually happens.
 */
export const hqTaskReassignableKeys = (registry: HqRegistry, task: HqTaskSetting): string[] => {
  const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
  if (room === undefined || room.kind !== "group") return [];
  return registry.agents
    .filter(
      (agent) =>
        agent.key !== task.agentKey &&
        (agent.capabilityTags?.length ?? 0) > 0 &&
        room.memberKeys.includes(agent.key),
    )
    .map((agent) => agent.key);
};

/**
 * Append a moderator record under the moderator's identity when that contact may
 * write in the room; otherwise under "system", so a record is never lost to a
 * membership technicality. Refused records (unknown room) return the same registry.
 */
export const appendModeratorRecord = (
  registry: HqRegistry,
  room: HqRoomSetting,
  moderatorKey: string,
  record: Omit<HqMessageSetting, "authorKey">,
): HqRegistry => {
  const asModerator = hqRegistryAppendMessage(registry, { ...record, authorKey: moderatorKey });
  if (asModerator !== registry) return asModerator;
  return hqRegistryAppendMessage(registry, { ...record, authorKey: "system" });
};

const systemRecord = (
  room: HqRoomSetting,
  now: number,
  id: string,
  body: string,
  extra: Partial<Pick<HqMessageSetting, "action" | "targetKey" | "attention">> = {},
): Omit<HqMessageSetting, "authorKey"> => ({
  id,
  roomId: room.id,
  kind: "system",
  body,
  mentions: [],
  createdAt: now,
  delivery: "sent",
  attention: false,
  ...extra,
});

/**
 * Apply one moderator rule to the registry. Pure: the registry and the rows are
 * returned for the caller to persist, and the clock is an argument.
 */
export const runModerator = (
  registry: HqRegistry,
  input: HqModeratorInput,
  now: number,
  options: HqModeratorOptions = {},
): HqModeratorOutcome => {
  const room = registry.rooms.find((candidate) => candidate.id === input.roomId);
  if (room === undefined) return { registry, records: [] };
  const moderatorKey = hqRoomModeratorKey(registry, room);
  const roomName = room.name;
  const withRecord = (
    current: HqRegistry,
    record: Omit<HqMessageSetting, "authorKey">,
  ): HqModeratorOutcome => {
    const appended = appendModeratorRecord(current, room, moderatorKey, record);
    const last = appended.messages?.at(-1);
    if (appended === current || last === undefined) return { registry: current, records: [] };
    return { registry: appended, records: [last] };
  };

  switch (input.event) {
    case "membership-requested": {
      // Only the join policy settles a request without the user; otherwise it stays pending.
      if (hqMembershipAutoDecision(registry, input.agentKey) !== "approve") {
        return { registry, records: [] };
      }
      const decided = hqRegistryDecideRoomMembershipWithEvent(
        registry,
        input.requestId,
        "approved",
        now,
      );
      if (decided === registry) return { registry, records: [] };
      return withRecord(
        decided,
        systemRecord(
          room,
          now,
          options.recordId ?? `mod-auto-approve-${input.requestId}`,
          `Auto-approved ${agentName(registry, input.agentKey)}'s request to join ${roomName}: the join policy admits it.`,
          { action: "auto-approve", targetKey: input.agentKey },
        ),
      );
    }
    case "dispatch": {
      // Mentioned online members first, else the online members that may speak; never waits for anyone.
      const targets = hqRoomDispatchTargets(
        room,
        registry.agents,
        input.onlineKeys,
        input.mentioned,
      );
      if (targets.length === 0) {
        return withRecord(
          registry,
          systemRecord(
            room,
            now,
            options.recordId ?? `mod-waits-${now}`,
            `Everyone in ${roomName} is offline right now; the message waits in the log until someone is back.`,
          ),
        );
      }
      const names = targets.map((key) => agentName(registry, key));
      const [first] = targets;
      return withRecord(
        registry,
        systemRecord(
          room,
          now,
          options.recordId ?? `mod-assign-${now}`,
          `Dispatched to ${names.join(", ")} in ${roomName}.`,
          { action: "assign", ...(first === undefined ? {} : { targetKey: first }) },
        ),
      );
    }
    case "task-failed": {
      const retrying = input.attempt <= HQ_TASK_RETRY_LIMIT;
      // After exactly two retries, one capable contact gets the task (AC-06);
      // every later failure escalates — the retry chain never grows past two.
      const reassigning =
        !retrying &&
        input.attempt === HQ_TASK_RETRY_LIMIT + 1 &&
        (input.reassignableKeys?.length ?? 0) > 0;
      const reassignKey = reassigning
        ? input.reassignableKeys?.find((key) => registry.agents.some((agent) => agent.key === key))
        : undefined;
      if (reassignKey !== undefined) {
        return withRecord(
          registry,
          systemRecord(
            room,
            now,
            options.recordId ?? `mod-reassign-${input.taskId}-${input.attempt}`,
            `Task ${input.taskId} failed ${input.attempt} times; reassigning to ${agentName(registry, reassignKey)}.`,
            { action: "assign", targetKey: reassignKey },
          ),
        );
      }
      const id =
        options.recordId ??
        `mod-${retrying ? "retry" : "escalate"}-${input.taskId}-${input.attempt}`;
      if (retrying) {
        return withRecord(
          registry,
          systemRecord(
            room,
            now,
            id,
            `Task ${input.taskId} failed (attempt ${input.attempt}). Retry ${input.attempt} of ${HQ_TASK_RETRY_LIMIT}: try another member or model.`,
            { action: "retry" },
          ),
        );
      }
      return withRecord(
        registry,
        systemRecord(
          room,
          now,
          id,
          `Task ${input.taskId} failed ${input.attempt} times; the user is asked to decide how to continue.`,
          { action: "escalate", attention: true },
        ),
      );
    }
    case "moderator-stuck": {
      // KD8: the watchdog only asks the user; it never writes tasks or seats itself.
      const seconds = Math.max(1, Math.round(input.stuckMs / 1000));
      const body =
        (input.reason === "failed"
          ? `Moderator ${agentName(registry, input.moderatorKey)}'s coordination run failed.`
          : `Moderator ${agentName(registry, input.moderatorKey)} made no coordination progress for ${seconds}s.`) +
        " Actions: retry the moderator round, swap the moderator for another member, or take over manually.";
      return withRecord(
        registry,
        systemRecord(room, now, options.recordId ?? `mod-stuck-${now}`, body, {
          action: "fallback",
          attention: true,
          targetKey: input.moderatorKey,
        }),
      );
    }
    case "moderator-offline": {
      return withRecord(
        registry,
        systemRecord(
          room,
          now,
          options.recordId ?? `mod-fallback-${now}`,
          `Moderator ${agentName(registry, input.moderatorKey)} is offline; the host moderates ${roomName}.`,
          { action: "fallback", targetKey: input.moderatorKey },
        ),
      );
    }
  }
};
