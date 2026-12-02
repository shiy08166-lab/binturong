import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

/**
 * How HQ reaches one identity. A seat is a native thread today; the other transports are
 * declared now so one contact model covers any agent that can talk to HQ later.
 */
export const HqAgentTransport = Schema.Literals(["mcp-seat", "acp", "cli-bridge", "http"]);
export type HqAgentTransport = typeof HqAgentTransport.Type;

/**
 * Where a contact edits files on its own. Every current seat edits through the harness
 * that runs it, so HQ adds no file tool of its own: it only records the answer.
 */
export const HqAgentSelfEdit = Schema.Literals(["harness-native", "none"]);
export type HqAgentSelfEdit = typeof HqAgentSelfEdit.Type;

export const HqAgentCapabilities = Schema.Struct({
  nativeSession: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  resume: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  importSession: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  streaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  approvals: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  selfEdit: HqAgentSelfEdit.pipe(Schema.withDecodingDefault(Effect.succeed("harness-native"))),
});
export type HqAgentCapabilities = typeof HqAgentCapabilities.Type;

/** Only an admitted contact may post into a room; pending ones stay listed but silent. */
export const HqAgentAdmission = Schema.Literals(["admitted", "pending"]);
export type HqAgentAdmission = typeof HqAgentAdmission.Type;

export const HqAgentSetting = Schema.Struct({
  key: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: TrimmedString,
  seatThreadId: ThreadId,
  model: TrimmedString,
  color: TrimmedString,
  /** Omitted means the built-in default, which is a native T3 seat. */
  transport: Schema.optionalKey(HqAgentTransport),
  capabilities: Schema.optionalKey(HqAgentCapabilities),
  admission: Schema.optionalKey(HqAgentAdmission),
});
export type HqAgentSetting = typeof HqAgentSetting.Type;

const HqRoomBase = {
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** Rooms form a tree; omitted means a top-level room. */
  parentRoomId: Schema.optionalKey(TrimmedNonEmptyString),
} as const;

export const HqRoomSetting = Schema.Union([
  Schema.Struct({
    ...HqRoomBase,
    kind: Schema.Literal("group"),
    memberKeys: Schema.Array(TrimmedNonEmptyString),
    /** The room's owner; omitted means user-owned. Decides invitations in a future step. */
    ownerKey: Schema.optionalKey(TrimmedNonEmptyString),
    /** Read-only members: they see the timeline but cannot dispatch. Omitted means none. */
    observerKeys: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }),
  Schema.Struct({
    ...HqRoomBase,
    kind: Schema.Literal("direct"),
    agentKey: TrimmedNonEmptyString,
  }),
]);
export type HqRoomSetting = typeof HqRoomSetting.Type;

/**
 * An invitation into one group room waits for the user's approval: the request is
 * recorded, but the room's members only change once the user decides it.
 */
export const HqMembershipRequestState = Schema.Literals(["pending", "approved", "rejected"]);
export type HqMembershipRequestState = typeof HqMembershipRequestState.Type;

export const HqMembershipRequestSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  roomId: TrimmedNonEmptyString,
  /** Contact invited into the room; rooms own their members, requests never imply one. */
  agentKey: TrimmedNonEmptyString,
  /** Who asked for the invitation, e.g. an agent key or "user". */
  requestedBy: TrimmedNonEmptyString,
  state: HqMembershipRequestState,
  /** Requester-stamped epoch milliseconds. */
  ts: Schema.Number,
});
export type HqMembershipRequestSetting = typeof HqMembershipRequestSetting.Type;

/**
 * A task is a branch of work owned by one identity inside one room: the room stays the
 * place where it is discussed, the branch is where it is executed.
 */
export const HqTaskStatus = Schema.Literals([
  "proposed",
  "approved",
  "running",
  "waiting_approval",
  "blocked",
  "done",
  "failed",
  "cancelled",
]);
export type HqTaskStatus = typeof HqTaskStatus.Type;

export const HqTaskSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  roomId: TrimmedNonEmptyString,
  /** Omitted means the room itself owns the task, e.g. a group task. */
  agentKey: Schema.optionalKey(TrimmedNonEmptyString),
  status: HqTaskStatus,
  /** Who created the task; omitted means the user. An agent key means a seat self-assigned it. */
  createdBy: Schema.optionalKey(TrimmedNonEmptyString),
  /** Instance this branch is executed by; omitted means not dispatched yet. */
  parentContextId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Branch name; free-form so HQ never guesses git state. */
  branch: Schema.optionalKey(TrimmedString),
  /** Isolated worktree path; kept separate from the branch name on purpose. */
  worktreePath: Schema.optionalKey(TrimmedString),
  /** Dispatch record (native thread ref) that makes a `running` state real. */
  providerRef: Schema.optionalKey(TrimmedNonEmptyString),
  /** Terminal outcome reference, set together with `done` or `failed`. */
  resultRef: Schema.optionalKey(TrimmedString),
});
export type HqTaskSetting = typeof HqTaskSetting.Type;

/**
 * One execution instance of an identity: a native session, a worktree branch, or a
 * delegated worker. Instances of the same contact may talk to each other internally;
 * that traffic stays out of the room timeline unless an instance is promoted to a member.
 */
export const HqContextStatus = Schema.Literals(["idle", "running", "stopped"]);
export type HqContextStatus = typeof HqContextStatus.Type;

export const HqContextSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  agentKey: TrimmedNonEmptyString,
  /** Room where this instance is discussed; omitted means private to the contact. */
  roomId: Schema.optionalKey(TrimmedNonEmptyString),
  threadId: ThreadId,
  /** Working directory of the instance, free-form so HQ never probes the filesystem. */
  workdir: Schema.optionalKey(TrimmedString),
  /** Execution branch of the instance, free-form like a task branch. */
  branch: Schema.optionalKey(TrimmedString),
  status: HqContextStatus,
});
export type HqContextSetting = typeof HqContextSetting.Type;

/**
 * One entry of an identity's internal bus: instance-to-instance traffic that never
 * reaches a room timeline. Both endpoints are instances of the same identity; an
 * instance is only seen in a room after being promoted to a member there.
 */
export const HqInternalMessageKind = Schema.Literals(["message", "delegation", "result"]);
export type HqInternalMessageKind = typeof HqInternalMessageKind.Type;

export const HqInternalMessageSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Owner identity; the internal bus never crosses identities. */
  agentKey: TrimmedNonEmptyString,
  fromContextId: TrimmedNonEmptyString,
  /** Omitted means a broadcast to every other instance of the identity. */
  toContextId: Schema.optionalKey(TrimmedNonEmptyString),
  kind: HqInternalMessageKind,
  body: TrimmedString,
  /** Sender-stamped epoch milliseconds. */
  ts: Schema.Number,
});
export type HqInternalMessageSetting = typeof HqInternalMessageSetting.Type;

/**
 * Registry-side event ledger for one room: dispatches, approvals, completions and
 * disconnects with a monotonic per-room sequence. Room chatter itself stays in the
 * native thread (it is the source of truth); an event only points at it via
 * `payloadRef` and never copies the payload.
 */
export const HqEventKind = Schema.Literals(["dispatch", "approval", "completion", "disconnect"]);
export type HqEventKind = typeof HqEventKind.Type;

export const HqEventSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  roomId: TrimmedNonEmptyString,
  /** Monotonic per-room sequence assigned by the append helper, starting at 1. */
  seq: Schema.Number,
  kind: HqEventKind,
  /** A contact key, or "user" for human actions. */
  actorId: TrimmedNonEmptyString,
  /** Reference into the native thread or task store; never an inlined payload. */
  payloadRef: Schema.optionalKey(TrimmedNonEmptyString),
  /** Server-stamped epoch milliseconds. */
  at: Schema.Number,
});
export type HqEventSetting = typeof HqEventSetting.Type;

/** One compressed observation of a native thread, written by a seat or the user. */
export const HqObservationSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The observed T3 thread; existence is checked at read time, not on write. */
  threadId: TrimmedNonEmptyString,
  /** A contact key, or "user" for human actions. */
  authorKey: TrimmedNonEmptyString,
  summary: TrimmedString,
  /** Server-stamped epoch milliseconds. */
  ts: Schema.Number,
});
export type HqObservationSetting = typeof HqObservationSetting.Type;

export const HqRegistry = Schema.Struct({
  agents: Schema.Array(HqAgentSetting),
  rooms: Schema.Array(HqRoomSetting),
  membershipRequests: Schema.Array(HqMembershipRequestSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  tasks: Schema.Array(HqTaskSetting).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  contexts: Schema.Array(HqContextSetting).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  internalMessages: Schema.Array(HqInternalMessageSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  events: Schema.Array(HqEventSetting).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  observations: Schema.Array(HqObservationSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});

export type HqRegistry = typeof HqRegistry.Type;

export const EMPTY_HQ_REGISTRY: HqRegistry = {
  agents: [],
  rooms: [],
  membershipRequests: [],
  tasks: [],
  contexts: [],
  internalMessages: [],
  events: [],
  observations: [],
};

/**
 * Append one event to a room's ledger. The room must exist and the actor must be
 * "user" or a known contact; the incoming `seq` is ignored and reassigned as the
 * room's next monotonic value, so callers cannot create gaps or duplicates.
 */
export function hqRegistryAppendEvent(
  registry: HqRegistry,
  event: Omit<HqEventSetting, "seq"> & { seq?: number },
): HqRegistry {
  const room = registry.rooms.find((candidate) => candidate.id === event.roomId);
  if (!room) return registry;
  if (event.actorId !== "user" && !registry.agents.some((agent) => agent.key === event.actorId)) {
    return registry;
  }
  const nextSeq =
    registry.events.reduce((max, candidate) => {
      if (candidate.roomId !== event.roomId) return max;
      return Math.max(max, candidate.seq);
    }, 0) + 1;
  const { seq: _ignored, ...rest } = event;
  return { ...registry, events: [...registry.events, { ...rest, seq: nextSeq }] };
}

/** All events of one room in ascending sequence order. */
export function hqEventsForRoom(events: ReadonlyArray<HqEventSetting>, roomId: string) {
  return events
    .filter((event) => event.roomId === roomId)
    .sort((left, right) => left.seq - right.seq);
}

/** Highest sequence stamped inside one room, or 0 when the room has no events. */
export function hqRoomLatestSeq(events: ReadonlyArray<HqEventSetting>, roomId: string): number {
  return events.reduce(
    (max, event) => (event.roomId === roomId ? Math.max(max, event.seq) : max),
    0,
  );
}

/**
 * Append one compressed observation. The author must be "user" or a known
 * contact; the observed thread is NOT validated here (it may be created later),
 * so read-side joins decide whether an observation is visible.
 */
export function hqRegistryAppendObservation(
  registry: HqRegistry,
  observation: HqObservationSetting,
): HqRegistry {
  if (
    observation.authorKey !== "user" &&
    !registry.agents.some((agent) => agent.key === observation.authorKey)
  ) {
    return registry;
  }
  return { ...registry, observations: [...registry.observations, observation] };
}

/** All observations of one thread, newest first. */
export function hqObservationsForThread(
  observations: ReadonlyArray<HqObservationSetting>,
  threadId: string,
) {
  return observations
    .filter((observation) => observation.threadId === threadId)
    .sort((left, right) => right.ts - left.ts);
}

/** Drop one observation by id; unknown ids leave the registry unchanged. */
export function hqRegistryRemoveObservation(registry: HqRegistry, id: string): HqRegistry {
  const next = registry.observations.filter((observation) => observation.id !== id);
  if (next.length === registry.observations.length) return registry;
  return { ...registry, observations: next };
}
/**
 * Record a pending invitation into one group room; anything pointless is dropped:
 * non-groups, unknown invitees, existing members, duplicate pending requests.
 * Requester rules: "user" invites anyone; a contact invites others only as a
 * member, and may always ask to join itself (`agentKey === requestedBy`).
 */
export function hqRegistryRequestRoomMembership(
  registry: HqRegistry,
  request: HqMembershipRequestSetting,
): HqRegistry {
  const room = registry.rooms.find((candidate) => candidate.id === request.roomId);
  if (!room || room.kind !== "group") return registry;
  if (!registry.agents.some((agent) => agent.key === request.agentKey)) return registry;
  if (room.memberKeys.includes(request.agentKey)) return registry;
  if (request.requestedBy !== "user") {
    if (!registry.agents.some((agent) => agent.key === request.requestedBy)) return registry;
    const selfJoin = request.requestedBy === request.agentKey;
    if (!selfJoin && !room.memberKeys.includes(request.requestedBy)) return registry;
  }
  const waiting = registry.membershipRequests.some(
    (candidate) =>
      candidate.state === "pending" &&
      candidate.roomId === request.roomId &&
      candidate.agentKey === request.agentKey,
  );
  if (waiting) return registry;
  return { ...registry, membershipRequests: [...registry.membershipRequests, request] };
}

/**
 * Settle one pending invitation. Approving adds the contact to the room's members;
 * rejecting leaves the room untouched. A decided request can never be settled again.
 */
export function hqRegistryDecideRoomMembership(
  registry: HqRegistry,
  requestId: string,
  state: Exclude<HqMembershipRequestState, "pending">,
): HqRegistry {
  const request = registry.membershipRequests.find((candidate) => candidate.id === requestId);
  if (!request || request.state !== "pending") return registry;
  return {
    ...registry,
    membershipRequests: registry.membershipRequests.map((candidate) =>
      candidate.id === requestId ? { ...candidate, state } : candidate,
    ),
    rooms:
      state === "approved"
        ? registry.rooms.map((room) =>
            room.id === request.roomId &&
            room.kind === "group" &&
            !room.memberKeys.includes(request.agentKey)
              ? { ...room, memberKeys: [...room.memberKeys, request.agentKey] }
              : room,
          )
        : registry.rooms,
  };
}

/**
 * Settle one pending invitation and stamp the decision into the room's event
 * ledger (`approval`, pointing at `membership:<requestId>`). The timestamp comes
 * from the caller because contracts stay deterministic; a dangling room simply
 * records no event. Refused decisions return the registry untouched.
 */
export function hqRegistryDecideRoomMembershipWithEvent(
  registry: HqRegistry,
  requestId: string,
  state: Exclude<HqMembershipRequestState, "pending">,
  at: number,
): HqRegistry {
  const decided = hqRegistryDecideRoomMembership(registry, requestId, state);
  if (decided === registry) return registry;
  const request = registry.membershipRequests.find((candidate) => candidate.id === requestId);
  if (!request) return decided;
  return hqRegistryAppendEvent(decided, {
    id: `decision-${requestId}`,
    roomId: request.roomId,
    kind: "approval",
    actorId: "user",
    payloadRef: `membership:${requestId}`,
    at,
  });
}

/** One contact's standing in a group room; direct rooms have no role ladder. */
export type HqRoomRole = "owner" | "member" | "observer";

/**
 * The role of one contact in one room. Owner wins over member, member wins over
 * observer, and a contact listed nowhere is simply not part of the group.
 */
export function hqRoomRole(room: HqRoomSetting, agentKey: string): HqRoomRole | null {
  if (room.kind !== "group") return null;
  if (room.ownerKey === agentKey) return "owner";
  if (room.memberKeys.includes(agentKey)) return "member";
  if (room.observerKeys?.includes(agentKey)) return "observer";
  return null;
}

/**
 * Whether a contact may dispatch into the room. Observers see the conversation
 * but cannot speak; everyone else (owner, member, the user) can.
 */
export function hqRoomCanDispatch(room: HqRoomSetting, agentKey: string): boolean {
  return hqRoomRole(room, agentKey) !== "observer";
}

/**
 * Legal task status transitions. Terminal states (done/failed/cancelled) have no
 * outgoing edges: a cancelled branch cannot be quietly restarted, a new task is
 * created instead, and cancelling one branch never touches other branches.
 */
export const HQ_TASK_TRANSITIONS: Readonly<
  Record<HqTaskSetting["status"], readonly HqTaskSetting["status"][]>
> = {
  proposed: ["approved", "cancelled"],
  approved: ["running", "cancelled"],
  running: ["waiting_approval", "blocked", "done", "failed", "cancelled"],
  waiting_approval: ["running", "blocked", "cancelled"],
  blocked: ["running", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

/** Tasks discussed in one room, active work first so finished branches sink to the bottom. */
export function hqTasksForRoom(
  tasks: ReadonlyArray<HqTaskSetting>,
  roomId: string,
): ReadonlyArray<HqTaskSetting> {
  const rank: Readonly<Record<HqTaskSetting["status"], number>> = {
    running: 0,
    waiting_approval: 1,
    blocked: 2,
    approved: 3,
    proposed: 4,
    done: 5,
    failed: 6,
    cancelled: 7,
  };
  return tasks
    .filter((task) => task.roomId === roomId)
    .sort((left, right) => rank[left.status] - rank[right.status]);
}

/**
 * Move one task along the state machine; running needs a providerRef (existing or
 * passed), only done/failed take a resultRef. Entering running/done/failed stamps
 * a dispatch/completion event into the room ledger; the caller supplies the clock.
 */
export function hqRegistrySetTaskStatus(
  registry: HqRegistry,
  id: string,
  status: HqTaskSetting["status"],
  refs?: { providerRef?: string; resultRef?: string; at: number },
): HqRegistry {
  const task = registry.tasks.find((current) => current.id === id);
  if (!task) return registry;
  if (!HQ_TASK_TRANSITIONS[task.status].includes(status)) return registry;
  if (status === "running" && !refs?.providerRef && !task.providerRef) return registry;
  const providerRef =
    status === "running" && refs?.providerRef ? refs.providerRef : task.providerRef;
  const resultRef =
    (status === "done" || status === "failed") && refs?.resultRef ? refs.resultRef : task.resultRef;
  const moved = {
    ...registry,
    tasks: registry.tasks.map((current) =>
      current.id === id
        ? {
            ...current,
            status,
            ...(providerRef === undefined ? {} : { providerRef }),
            ...(resultRef === undefined ? {} : { resultRef }),
          }
        : current,
    ),
  };
  const eventKind =
    status === "running"
      ? "dispatch"
      : status === "done" || status === "failed"
        ? "completion"
        : null;
  if (eventKind === null || refs?.at === undefined) return moved;
  return hqRegistryAppendEvent(moved, {
    id: `task-${id}-${status}`,
    roomId: task.roomId,
    kind: eventKind,
    actorId: status === "running" ? "user" : (task.agentKey ?? "user"),
    payloadRef: `task:${id}`,
    at: refs.at,
  });
}
