import {
  hqMessagesForRoom,
  hqRegistryAppendInternalMessage,
  hqRegistryAppendMessage,
  hqRegistryAppendObservation,
  hqRegistryRequestRoomMembership,
  hqRegistryRetractAction,
  hqRegistrySetTaskStatus,
  hqRegistryUpsertTask,
  hqRoomCanDispatch,
  hqRoomModeratorKey,
  hqRoomMutedAgentKeys,
  hqRoomOfflineMemberKeys,
  hqRoomRole,
  hqUnreadCount,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqRoomRole,
  type HqRoomSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { ThreadId } from "@t3tools/contracts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ClaudeMemClient } from "./ClaudeMemClient.ts";
import { HqDispatchService } from "./dispatch.ts";
import {
  appendModeratorRecord,
  hqRoomCanPost,
  hqTaskReassignableKeys,
  runModerator,
} from "./moderator.ts";
import {
  hqTaskAttemptCount,
  invalidRequest,
  persistRegistryChange,
  readRegistry,
  settingsError,
} from "./registryWrite.ts";
import { bridgeOf, readThreadMemory, threadMemoryBadges } from "./threadMemory.ts";
import { HqToolkit } from "./tools.ts";
import {
  BRAINSTORM_ROUND_OBS_ID_PREFIX,
  HQ_BRAINSTORM_MAX_ROUNDS,
  brainstormRoundExhausted,
  brainstormRoundInternalMessage,
  brainstormRoundObservation,
  brainstormNextRound,
  scoopForRound,
} from "./brainstorm.ts";

/** Posts one contact may write in a room within the flood window before the moderator mutes it. */
const HQ_FLOOD_ROWS_PER_WINDOW = 6;
const HQ_FLOOD_WINDOW_MS = 60_000;
/** Question cards are posts too: their flood count shares the post window. */
const HQ_FLOOD_KINDS: ReadonlySet<HqMessageSetting["kind"]> = new Set([
  "text",
  "mention",
  "question",
]);
const HQ_QUESTION_MIN_OPTIONS = 2;
const HQ_QUESTION_MAX_OPTIONS = 8;
const HQ_QUESTION_DEFAULT_DEADLINE_MINUTES = 120;
const HQ_QUESTION_MAX_DEADLINE_MINUTES = 10_080;
const HQ_READ_DEFAULT_LIMIT = 100;
const HQ_READ_MAX_LIMIT = 500;

/** Online while a provider session stays bound: attached binds, updated keeps (jitter never
 * changes presence), detached removes. Feeds offline hints and dispatch targets only; the
 * watchdog keys off run events, never presence (KD8). */
export const onlineSeatKeys = Effect.fn("onlineSeatKeys")(function* (registry: HqRegistry) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT DISTINCT bindings.thread_id AS "threadId"
    FROM orchestration_v2_projection_provider_session_bindings AS bindings
    INNER JOIN orchestration_v2_projection_provider_sessions AS sessions
      ON sessions.provider_session_id = bindings.provider_session_id
  `.pipe(Effect.mapError(() => settingsError()));
  const onlineThreads = new Set(rows.map((row) => String(row.threadId)));
  return new Set(
    registry.agents
      .filter((agent) => onlineThreads.has(String(agent.seatThreadId)))
      .map((agent) => agent.key),
  );
});

const callerSeatThreadId = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return scope.thread === undefined ? null : scope.thread.threadId;
});

/**
 * The project a dispatched task lands in. A transport that carries a project wins; otherwise
 * the room is read through its own threads, because a thread's project is the project the
 * user opened the room in: the caller's thread first, then the assignee's seat, then the
 * other seats of the room. A seat whose thread was never launched has no shell and is skipped.
 */
const roomProjectId = Effect.fn("HqToolkit.roomProjectId")(function* (
  registry: HqRegistry,
  assigneeKey: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.projectId !== undefined) return scope.projectId;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orderedAgents = [
    ...registry.agents.filter((agent) => agent.key === assigneeKey),
    ...registry.agents.filter((agent) => agent.key !== assigneeKey),
  ];
  const candidates = [scope.thread?.threadId, ...orderedAgents.map((agent) => agent.seatThreadId)];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const threadId = ThreadId.make(String(candidate));
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell !== null) return shell.projectId;
  }
  return undefined;
});

const sameThread = (left: ThreadId, right: ThreadId): boolean => String(left) === String(right);

/** Caller seat lookup by seat thread id; every HQ seat runs a live thread with a known id. */
const findCallerSeat = (registry: HqRegistry, seatThreadId: ThreadId | null) =>
  seatThreadId === null
    ? undefined
    : registry.agents.find((agent) => sameThread(agent.seatThreadId, seatThreadId));

/** Binturong's own seat key: the host moderates a room from the room's session thread. */
const HQ_HOST_KEY = "host";

/**
 * Whether the thread is the room's host thread: the room's own session thread, in a room no
 * contact moderates (the default moderator is the host).
 */
const isRoomHostThread = (
  registry: HqRegistry,
  room: HqRoomSetting,
  threadId: ThreadId | null,
): boolean =>
  threadId !== null &&
  room.kind === "group" &&
  sameThread(room.threadId, threadId) &&
  hqRoomModeratorKey(registry, room) === HQ_HOST_KEY;

/**
 * Caller lookup by thread id. A registered seat is itself everywhere. A thread that is not a
 * seat is the host, and only in the rooms its own thread hosts: pass roomId to scope the lookup
 * to one room, or undefined for "any room it hosts".
 */
const findCaller = (
  registry: HqRegistry,
  threadId: ThreadId | null,
  roomId: string | undefined,
): HqAgentSetting | undefined => {
  const seat = findCallerSeat(registry, threadId);
  if (seat !== undefined) return seat;
  const hosted = registry.rooms.some(
    (room) =>
      (roomId === undefined || room.id === roomId) && isRoomHostThread(registry, room, threadId),
  );
  return threadId !== null && hosted
    ? {
        key: HQ_HOST_KEY,
        name: "Host",
        shortName: "Binturong",
        seatThreadId: threadId,
        model: "",
        color: "",
      }
    : undefined;
};

/** Whether the caller is the host acting from a room's own thread rather than a contact seat. */
const isHostCaller = (registry: HqRegistry, threadId: ThreadId | null): boolean =>
  findCallerSeat(registry, threadId) === undefined &&
  registry.rooms.some((room) => isRoomHostThread(registry, room, threadId));

/** Whether a contact may read a room: any role in a group, the contact of a direct room. */
const hqRoomCanRead = (room: HqRoomSetting, agentKey: string): boolean =>
  room.kind === "direct" ? room.agentKey === agentKey : hqRoomRole(room, agentKey) !== null;

const authorName = (registry: HqRegistry, authorKey: string): string => {
  if (authorKey === "user") return "User";
  if (authorKey === "host") return "Host";
  if (authorKey === "system") return "System";
  return registry.agents.find((agent) => agent.key === authorKey)?.name ?? authorKey;
};

/** `since` is a message id (rows after it) or an epoch-ms timestamp (rows at or after it). */
const sinceFilter = (
  since: string | undefined,
): ((rows: ReadonlyArray<HqMessageSetting>) => ReadonlyArray<HqMessageSetting>) => {
  if (since === undefined) return (rows) => rows;
  const trimmed = since.trim();
  if (/^\d+$/.test(trimmed)) {
    const at = Number(trimmed);
    return (rows) => rows.filter((row) => row.createdAt >= at);
  }
  return (rows) => {
    const index = rows.findIndex((row) => row.id === trimmed);
    return index < 0 ? rows : rows.slice(index + 1);
  };
};

/** Newest text rows of a room's resident thread, ascending: the fallback for rooms without a log. */
const projectRoomThread = Effect.fn("projectRoomThread")(function* (
  room: HqRoomSetting,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = String(room.threadId);
  const rows = yield* sql`
    SELECT message_id AS "id", role, created_at AS "createdAt",
           json_extract(payload_json, '$.text') AS "text"
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.text') IS NOT NULL
    ORDER BY created_at DESC, message_id DESC
    LIMIT ${limit}
  `.pipe(Effect.mapError(() => settingsError()));
  return rows
    .map((row) => ({
      id: String(row.id),
      role: String(row.role),
      text: String(row.text ?? ""),
      createdAt: Date.parse(String(row.createdAt ?? "")) || 0,
    }))
    .reverse();
});

/**
 * Whether adding `candidate` (an id plus its dependsOn) closes a dependency cycle. Follows the
 * dependsOn edges from each dependency; reaching the candidate's own id is a self, two- or N-task
 * cycle. A DAG whose dependency chain never leads back is accepted (AC-22).
 */
export const wouldCreateCycle = (
  tasks: ReadonlyArray<HqTaskSetting>,
  candidate: { id: string; dependsOn?: ReadonlyArray<string> },
): boolean => {
  const edges = new Map<string, ReadonlyArray<string>>();
  for (const task of tasks) edges.set(task.id, task.dependsOn ?? []);
  edges.set(candidate.id, candidate.dependsOn ?? []);
  const seen = new Set<string>();
  const stack = [...(candidate.dependsOn ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    if (current === candidate.id) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...(edges.get(current) ?? []));
  }
  return false;
};

export const layer = McpToolAccess.toLayer(HqToolkit, {
  t3_hq_read: McpToolAccess.reads(({ roomId, since, limit }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const settings = yield* Settings.ServerSettingsService;
      const registry = yield* readRegistry(settings);
      const seatThreadId = yield* callerSeatThreadId;
      const caller = findCaller(registry, seatThreadId, roomId);
      // R6: reads are seat-only like the writes — a caller without a seat or a hosted room has no
      // HQ credentials.
      if (caller === undefined) {
        return yield* invalidRequest("caller thread is not an HQ seat");
      }
      const now = yield* Clock.currentTimeMillis;
      const cap =
        limit === undefined || limit <= 0
          ? HQ_READ_DEFAULT_LIMIT
          : Math.min(Math.floor(limit), HQ_READ_MAX_LIMIT);
      // A seat reads the rooms it is in (R6: nobody reads a wider scope).
      const canRead = (room: HqRoomSetting): boolean =>
        hqRoomCanRead(room, caller.key) || isRoomHostThread(registry, room, seatThreadId);
      const only =
        roomId === undefined ? undefined : registry.rooms.find((room) => room.id === roomId);
      if (roomId !== undefined && only === undefined) {
        return yield* invalidRequest(`room ${roomId} is not an HQ room`);
      }
      if (only !== undefined && !canRead(only)) {
        return yield* invalidRequest(
          `${caller.key} is not in ${only.name}; request membership first`,
        );
      }
      const inScope = only !== undefined ? [only] : registry.rooms.filter(canRead);
      const logRows = inScope.map((room) => hqMessagesForRoom(registry.messages, room.id));
      const after = sinceFilter(since);
      const messages = inScope
        .flatMap((room, index) =>
          after(logRows[index] ?? []).map((row) => ({
            id: row.id,
            roomId: room.id,
            authorKey: row.authorKey,
            authorName: authorName(registry, row.authorKey),
            ...(row.authorThreadId === undefined ? {} : { authorThreadId: row.authorThreadId }),
            kind: row.kind,
            body: row.body,
            ...(row.replyToId === undefined ? {} : { replyToId: row.replyToId }),
            mentions: [...row.mentions],
            createdAt: row.createdAt,
            delivery: row.delivery,
            attention: row.attention,
            ...(row.action === undefined ? {} : { action: row.action }),
            ...(row.targetKey === undefined ? {} : { targetKey: row.targetKey }),
            ...(row.retractsId === undefined ? {} : { retractsId: row.retractsId }),
          })),
        )
        .sort((left, right) => left.createdAt - right.createdAt)
        .slice(-cap);
      const onlineKeys = yield* onlineSeatKeys(registry);
      const roomState = inScope.map((room) => {
        const lastReadId = registry.readMarks?.[room.id];
        return {
          roomId: room.id,
          moderatorKey: hqRoomModeratorKey(registry, room),
          mutedKeys: [...hqRoomMutedAgentKeys(registry.messages, room.id, now)].sort(),
          offlineMembers: [...hqRoomOfflineMemberKeys(room, onlineKeys)],
          ...(lastReadId === undefined ? {} : { lastReadId }),
          unreadCount: hqUnreadCount(registry.messages, registry.readMarks, room.id),
        };
      });
      // Fallback for a room that predates the log: project its resident thread.
      const projected = yield* Effect.suspend(() => {
        const room = only;
        if (room === undefined || (logRows[0] ?? []).length > 0) return Effect.undefined;
        return projectRoomThread(room, cap).pipe(
          Effect.map((rows) => (rows.length === 0 ? undefined : rows)),
        );
      });
      return {
        environmentId: scope.environmentId,
        callerSeat: {
          key: caller.key,
          name: caller.name,
          seatThreadId: String(caller.seatThreadId),
          isCaller: true,
          selfEdit: caller.capabilities?.selfEdit ?? "harness-native",
        },
        agents: registry.agents.map((agent) => ({
          key: agent.key,
          name: agent.name,
          seatThreadId: String(agent.seatThreadId),
          isCaller: agent.key === caller.key,
          selfEdit: agent.capabilities?.selfEdit ?? "harness-native",
        })),
        rooms: registry.rooms.map((room) => {
          const callerRole = hqRoomRole(room, caller.key);
          return {
            id: room.id,
            kind: room.kind,
            name: room.name,
            memberKeys: room.kind === "group" ? room.memberKeys : [room.agentKey],
            ...(callerRole === null ? {} : { callerRole: callerRole as HqRoomRole }),
          };
        }),
        membershipRequests: registry.membershipRequests.map((request) => ({
          id: request.id,
          roomId: request.roomId,
          agentKey: request.agentKey,
          requestedBy: request.requestedBy,
          state: request.state,
        })),
        observations: registry.observations.map((observation) => ({
          id: observation.id,
          threadId: observation.threadId,
          authorKey: observation.authorKey,
          summary: observation.summary,
          ts: observation.ts,
        })),
        source: projected === undefined ? ("log" as const) : ("projection" as const),
        messages,
        roomState,
        ...(projected === undefined ? {} : { projection: projected }),
      };
    }),
  ),
  t3_hq_post: McpToolAccess.writesEnvironment(
    ({ roomId, body, replyToId, mentions, clientRef, action, targetKey }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            const caller = findCaller(registry, seatThreadId, roomId);
            if (caller === undefined) {
              return yield* invalidRequest("caller thread is not an HQ seat");
            }
            const room = registry.rooms.find((candidate) => candidate.id === roomId);
            if (room === undefined) {
              return yield* invalidRequest(`room ${roomId} is not an HQ room`);
            }
            if (caller.admission === "pending") {
              return yield* invalidRequest(
                "your seat's admission is pending; wait for the user to admit it before posting",
              );
            }
            if (
              !hqRoomCanPost(room, caller.key) &&
              !isRoomHostThread(registry, room, seatThreadId)
            ) {
              return yield* invalidRequest(
                `${caller.key} is not a member of ${room.name}; request membership with t3_hq_membership_request`,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            // Moderator action (AC-20): mute a contact or retract its mute. Runs before the muted
            // check so a moderator can still act even if they are themselves muted.
            if (action !== undefined) {
              const moderatorKey = hqRoomModeratorKey(registry, room);
              if (caller.key !== moderatorKey) {
                return yield* invalidRequest(
                  `${caller.name} is not the moderator of ${room.name}; only the room moderator may mute or retract`,
                );
              }
              if (targetKey === undefined || targetKey.trim().length === 0) {
                return yield* invalidRequest("targetKey is required for a mute or retract action");
              }
              if (action === "mute") {
                const mutedRegistry = appendModeratorRecord(registry, room, moderatorKey, {
                  id: `mute-${yield* random.uuidV4()}`,
                  roomId: room.id,
                  kind: "system",
                  body,
                  mentions: [],
                  createdAt: now,
                  delivery: "sent",
                  attention: false,
                  action: "mute",
                  targetKey,
                });
                return {
                  persist: true,
                  registry: mutedRegistry,
                  roomId: room.id,
                  rows: [],
                  finish: () =>
                    Effect.succeed({
                      accepted: true,
                      agentKey: caller.key,
                      roomId: room.id,
                      action: "mute",
                      targetKey,
                    } as const),
                };
              }
              // Retract: undo the target's active mute record(s) so it may post and dispatch again.
              const rows = hqMessagesForRoom(registry.messages, room.id);
              const retractedIds = new Set(
                rows.flatMap((row) => (row.retractsId === undefined ? [] : [row.retractsId])),
              );
              const activeMutes = rows.filter(
                (row) =>
                  row.action === "mute" &&
                  row.targetKey === targetKey &&
                  row.retractsId === undefined &&
                  !retractedIds.has(row.id),
              );
              if (activeMutes.length === 0) {
                return {
                  persist: false,
                  registry,
                  roomId: "",
                  rows: [],
                  finish: () =>
                    Effect.succeed({
                      accepted: false,
                      agentKey: caller.key,
                      roomId: room.id,
                      action: "retract",
                      targetKey,
                      reason: `${targetKey} is not muted in ${room.name}`,
                    } as const),
                };
              }
              let undone = registry;
              for (const muteRow of activeMutes) {
                undone = hqRegistryRetractAction(undone, muteRow.id, now);
              }
              return {
                persist: true,
                registry: undone,
                roomId: room.id,
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: true,
                    agentKey: caller.key,
                    roomId: room.id,
                    action: "retract",
                    targetKey,
                  } as const),
              };
            }
            if (hqRoomMutedAgentKeys(registry.messages, room.id, now).has(caller.key)) {
              return yield* invalidRequest(
                `${caller.name} is muted in ${room.name} for up to 10 minutes`,
              );
            }
            const log = hqMessagesForRoom(registry.messages, room.id);
            // Idempotent re-post: the same clientRef resolves to the same row id.
            const id =
              clientRef === undefined
                ? `msg-${yield* random.uuidV4()}`
                : `msg-${room.id}-${caller.key}-${clientRef}`;
            if (log.some((row) => row.id === id)) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: true,
                    agentKey: caller.key,
                    roomId: room.id,
                    messageId: id,
                    duplicate: true,
                  } as const),
              };
            }
            const recent = log.filter(
              (row) =>
                row.authorKey === caller.key &&
                HQ_FLOOD_KINDS.has(row.kind) &&
                row.createdAt > now - HQ_FLOOD_WINDOW_MS &&
                row.createdAt <= now,
            ).length;
            if (recent >= HQ_FLOOD_ROWS_PER_WINDOW) {
              // Flood: the moderator mutes the seat in the log instead of recording the post.
              const mutedRegistry = appendModeratorRecord(
                registry,
                room,
                hqRoomModeratorKey(registry, room),
                {
                  id: `mute-${yield* random.uuidV4()}`,
                  roomId: room.id,
                  kind: "system",
                  body: `Muted ${caller.name} in ${room.name} for 10 minutes: more than ${HQ_FLOOD_ROWS_PER_WINDOW} posts in ${HQ_FLOOD_WINDOW_MS / 1000} seconds.`,
                  mentions: [],
                  createdAt: now,
                  delivery: "sent",
                  attention: false,
                  action: "mute",
                  targetKey: caller.key,
                },
              );
              return {
                persist: true,
                registry: mutedRegistry,
                roomId: room.id,
                rows: [],
                finish: (muted) =>
                  muted.messages?.some(
                    (row) =>
                      row.action === "mute" &&
                      row.targetKey === caller.key &&
                      row.createdAt === now,
                  )
                    ? invalidRequest(
                        `${caller.name} posted more than ${HQ_FLOOD_ROWS_PER_WINDOW} messages in ${HQ_FLOOD_WINDOW_MS / 1000} seconds; the moderator muted it in ${room.name} for 10 minutes`,
                      )
                    : invalidRequest(
                        `${caller.name} is posting too fast in ${room.name}; slow down before posting again`,
                      ),
              };
            }
            const kind: "text" | "mention" =
              mentions !== undefined && mentions.length > 0 ? "mention" : "text";
            const row: HqMessageSetting = {
              id,
              roomId: room.id,
              authorKey: caller.key,
              authorThreadId: String(seatThreadId),
              kind,
              body,
              ...(replyToId === undefined ? {} : { replyToId }),
              mentions: [
                ...new Set(
                  (mentions ?? []).map((key) => key.trim()).filter((key) => key.length > 0),
                ),
              ],
              createdAt: now,
              delivery: "sent",
              attention: false,
            };
            return {
              persist: true,
              registry,
              roomId: room.id,
              rows: [row],
              finish: (updated) =>
                Effect.succeed(
                  updated.messages?.some((stored) => stored.id === id)
                    ? ({
                        accepted: true,
                        agentKey: caller.key,
                        roomId: room.id,
                        messageId: id,
                        kind,
                        createdAt: now,
                        duplicate: false,
                      } as const)
                    : ({
                        accepted: false,
                        agentKey: caller.key,
                        roomId: room.id,
                        reason: "message was not recorded",
                      } as const),
                ),
            };
          }),
        );
      }),
    // A seat may run on a linked machine (HqAgentSetting.environmentId) and still speak here.
    { linkedCallers: "allowed" },
  ),
  t3_hq_ask: McpToolAccess.writesEnvironment(
    ({ roomId, body, options, multiSelect, deadlineMinutes, clientRef }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            const caller = findCaller(registry, seatThreadId, roomId);
            if (caller === undefined) {
              return yield* invalidRequest("caller thread is not an HQ seat");
            }
            const room = registry.rooms.find((candidate) => candidate.id === roomId);
            if (room === undefined) {
              return yield* invalidRequest(`room ${roomId} is not an HQ room`);
            }
            if (caller.admission === "pending") {
              return yield* invalidRequest(
                "your seat's admission is pending; wait for the user to admit it before asking",
              );
            }
            if (
              !hqRoomCanPost(room, caller.key) &&
              !isRoomHostThread(registry, room, seatThreadId)
            ) {
              return yield* invalidRequest(
                `${caller.key} is not a member of ${room.name}; request membership with t3_hq_membership_request`,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            if (hqRoomMutedAgentKeys(registry.messages, room.id, now).has(caller.key)) {
              return yield* invalidRequest(
                `${caller.name} is muted in ${room.name} for up to 10 minutes`,
              );
            }
            const question = body.trim();
            if (question.length === 0) {
              return yield* invalidRequest("the question body is required");
            }
            const labels = options.map((option) => option.trim());
            if (
              labels.length < HQ_QUESTION_MIN_OPTIONS ||
              labels.length > HQ_QUESTION_MAX_OPTIONS
            ) {
              return yield* invalidRequest(
                `options must list between ${HQ_QUESTION_MIN_OPTIONS} and ${HQ_QUESTION_MAX_OPTIONS} choices`,
              );
            }
            if (labels.some((label) => label.length === 0)) {
              return yield* invalidRequest("every option must be a non-empty label");
            }
            if (new Set(labels).size !== labels.length) {
              return yield* invalidRequest("options must be distinct labels");
            }
            const minutes = deadlineMinutes ?? HQ_QUESTION_DEFAULT_DEADLINE_MINUTES;
            if (
              !Number.isFinite(minutes) ||
              minutes <= 0 ||
              minutes > HQ_QUESTION_MAX_DEADLINE_MINUTES
            ) {
              return yield* invalidRequest(
                `deadlineMinutes must be between 1 and ${HQ_QUESTION_MAX_DEADLINE_MINUTES}`,
              );
            }
            const deadline = now + Math.round(minutes * 60_000);
            const log = hqMessagesForRoom(registry.messages, room.id);
            // Idempotent re-ask: the same clientRef resolves to the same row id.
            const id =
              clientRef === undefined
                ? `msg-${yield* random.uuidV4()}`
                : `msg-${room.id}-${caller.key}-${clientRef}`;
            if (log.some((row) => row.id === id)) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: true,
                    agentKey: caller.key,
                    roomId: room.id,
                    messageId: id,
                    duplicate: true,
                  } as const),
              };
            }
            const recent = log.filter(
              (row) =>
                row.authorKey === caller.key &&
                HQ_FLOOD_KINDS.has(row.kind) &&
                row.createdAt > now - HQ_FLOOD_WINDOW_MS &&
                row.createdAt <= now,
            ).length;
            if (recent >= HQ_FLOOD_ROWS_PER_WINDOW) {
              // Flood: the moderator mutes the seat in the log instead of recording the question.
              const mutedRegistry = appendModeratorRecord(
                registry,
                room,
                hqRoomModeratorKey(registry, room),
                {
                  id: `mute-${yield* random.uuidV4()}`,
                  roomId: room.id,
                  kind: "system",
                  body: `Muted ${caller.name} in ${room.name} for 10 minutes: more than ${HQ_FLOOD_ROWS_PER_WINDOW} posts in ${HQ_FLOOD_WINDOW_MS / 1000} seconds.`,
                  mentions: [],
                  createdAt: now,
                  delivery: "sent",
                  attention: false,
                  action: "mute",
                  targetKey: caller.key,
                },
              );
              return {
                persist: true,
                registry: mutedRegistry,
                roomId: room.id,
                rows: [],
                finish: (muted) =>
                  muted.messages?.some(
                    (row) =>
                      row.action === "mute" &&
                      row.targetKey === caller.key &&
                      row.createdAt === now,
                  )
                    ? invalidRequest(
                        `${caller.name} posted more than ${HQ_FLOOD_ROWS_PER_WINDOW} messages in ${HQ_FLOOD_WINDOW_MS / 1000} seconds; the moderator muted it in ${room.name} for 10 minutes`,
                      )
                    : invalidRequest(
                        `${caller.name} is posting too fast in ${room.name}; slow down before asking again`,
                      ),
              };
            }
            const row: HqMessageSetting = {
              id,
              roomId: room.id,
              authorKey: caller.key,
              authorThreadId: String(seatThreadId),
              kind: "question",
              body: question,
              mentions: [],
              createdAt: now,
              delivery: "sent",
              attention: false,
              question: {
                options: labels.map((label, index) => ({ id: `option-${index + 1}`, label })),
                multiSelect: multiSelect ?? false,
                deadline,
              },
            };
            return {
              persist: true,
              registry,
              roomId: room.id,
              rows: [row],
              finish: (updated) =>
                Effect.succeed(
                  updated.messages?.some((stored) => stored.id === id)
                    ? ({
                        accepted: true,
                        agentKey: caller.key,
                        roomId: room.id,
                        messageId: id,
                        kind: "question",
                        createdAt: now,
                        deadline,
                        duplicate: false,
                      } as const)
                    : ({
                        accepted: false,
                        agentKey: caller.key,
                        roomId: room.id,
                        reason: "question was not recorded",
                      } as const),
                ),
            };
          }),
        );
      }),
    // A seat may run on a linked machine (HqAgentSetting.environmentId) and still ask here.
    { linkedCallers: "allowed" },
  ),
  t3_hq_threads: McpToolAccess.reads(({ limit }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const settings = yield* Settings.ServerSettingsService;
      const registry = yield* readRegistry(settings);
      const sql = yield* SqlClient.SqlClient;
      const cap = limit === undefined || limit <= 0 ? 100 : Math.min(Math.floor(limit), 200);
      const threads = yield* sql`
        SELECT thread_id AS "threadId", title, created_at AS "createdAt", updated_at AS "updatedAt",
               archived_at AS "archivedAt",
               json_extract(payload_json, '$.forkedFrom.threadId') AS "forkedFrom"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
        ORDER BY updated_at DESC
        LIMIT ${cap}
      `.pipe(Effect.mapError(() => settingsError()));
      const sessions = yield* sql`
        SELECT thread_id AS "threadId", provider_thread_id AS "providerThreadId", provider, status, updated_at AS "updatedAt"
        FROM orchestration_v2_projection_provider_threads
      `.pipe(Effect.mapError(() => settingsError()));
      const transfers = yield* sql`
        SELECT source_thread_id AS "source", target_thread_id AS "target"
        FROM orchestration_v2_projection_context_transfers
        WHERE source_thread_id <> target_thread_id
      `.pipe(Effect.mapError(() => settingsError()));
      const latestSession = new Map<string, { provider: string; status: string; at: string }>();
      for (const row of sessions) {
        const threadKey = String(row.threadId);
        const at = String(row.updatedAt ?? "");
        const existing = latestSession.get(threadKey);
        if (existing === undefined || at >= existing.at) {
          latestSession.set(threadKey, {
            provider: String(row.provider ?? ""),
            status: String(row.status ?? ""),
            at,
          });
        }
      }
      const links = [
        ...transfers.map((row) => ({
          kind: "transfer" as const,
          source: String(row.source),
          target: String(row.target),
        })),
        ...threads
          .filter((row) => row.forkedFrom !== null && row.forkedFrom !== undefined)
          .map((row) => ({
            kind: "fork" as const,
            source: String(row.forkedFrom),
            target: String(row.threadId),
          })),
      ];
      const memory = yield* ClaudeMemClient;
      const memoryBadges = yield* threadMemoryBadges(memory, sessions);
      const badges = memoryBadges.badges;
      return {
        environmentId: scope.environmentId,
        ...bridgeOf(memoryBadges.memoryBridge),
        threads: threads.map((row) => {
          const threadId = String(row.threadId);
          const seat = registry.agents.find((agent) => String(agent.seatThreadId) === threadId);
          const room = registry.rooms.find((candidate) => String(candidate.threadId) === threadId);
          const session = latestSession.get(threadId);
          const badge = badges.get(threadId);
          return {
            threadId,
            title: String(row.title ?? ""),
            archived: row.archivedAt !== null && row.archivedAt !== undefined,
            createdAt: String(row.createdAt ?? ""),
            updatedAt: String(row.updatedAt ?? ""),
            ...(session === undefined || session.provider === ""
              ? {}
              : { provider: session.provider, sessionStatus: session.status }),
            ...(seat === undefined ? {} : { seatAgentKey: seat.key }),
            ...(room === undefined ? {} : { roomId: room.id }),
            ...(badge === undefined ? {} : { memory: badge }),
          };
        }),
        links,
      };
    }),
  ),
  t3_hq_thread_memory: McpToolAccess.reads(({ threadId, limit }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const sql = yield* SqlClient.SqlClient;
      const memory = yield* ClaudeMemClient;
      const cap = limit === undefined || limit <= 0 ? 20 : Math.min(Math.floor(limit), 100);
      const rows = yield* sql`
        SELECT provider_thread_id AS "providerThreadId"
        FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(() => settingsError()));
      const read = yield* readThreadMemory(memory, rows, cap);
      return {
        environmentId: scope.environmentId,
        threadId,
        ...bridgeOf(read.memoryBridge),
        sessions: read.sessions,
        observations: read.observations,
      };
    }),
  ),
  t3_hq_membership_request: McpToolAccess.writesEnvironment(
    ({ roomId }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            // Membership is a contact's request for itself; the host has no membership to request.
            const caller = findCallerSeat(registry, seatThreadId);
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            const room = registry.rooms.find((candidate) => candidate.id === roomId);
            if (room === undefined || room.kind !== "group") {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    reason: "room is not an HQ group room",
                  } as const),
              };
            }
            if (room.memberKeys.includes(caller.key)) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    roomId: room.id,
                    reason: "already a member of this room",
                  } as const),
              };
            }
            const waiting = registry.membershipRequests.filter(
              (candidate) =>
                candidate.state === "pending" &&
                candidate.roomId === room.id &&
                candidate.agentKey === caller.key,
            ).length;
            if (waiting > 0) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    roomId: room.id,
                    reason: "a pending request for this room already exists",
                    pendingCount: waiting,
                  } as const),
              };
            }
            const requestId = yield* random.uuidV4();
            const now = yield* Clock.currentTimeMillis;
            const updated = hqRegistryRequestRoomMembership(registry, {
              id: requestId,
              roomId: room.id,
              agentKey: caller.key,
              requestedBy: caller.key,
              state: "pending",
              ts: now,
            });
            if (updated === registry) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    roomId: room.id,
                    reason: "membership request was not recorded",
                  } as const),
              };
            }
            // The join policy may admit the seat without the user; otherwise the request stays pending.
            const moderated = runModerator(
              updated,
              { roomId: room.id, event: "membership-requested", requestId, agentKey: caller.key },
              now,
              { recordId: `mod-${yield* random.uuidV4()}` },
            );
            const autoApproved = moderated.records.length > 0;
            return {
              persist: true,
              registry: moderated.registry,
              roomId: room.id,
              rows: moderated.records,
              finish: (final) =>
                Effect.succeed({
                  accepted: true,
                  agentKey: caller.key,
                  roomId: room.id,
                  pendingCount: final.membershipRequests.filter(
                    (candidate) => candidate.state === "pending",
                  ).length,
                  ...(autoApproved ? { autoApproved: true } : {}),
                } as const),
            };
          }),
        );
      }),
    { linkedCallers: "allowed" },
  ),
  t3_hq_task_update: McpToolAccess.writesEnvironment(
    ({ taskId, status, agentKey, providerRef, resultRef }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        const outcome = yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            // A contact acts on any task it may touch; the host only on tasks of the room it hosts.
            const caller = findCaller(
              registry,
              seatThreadId,
              registry.tasks.find((candidate) => candidate.id === taskId)?.roomId,
            );
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            const task = registry.tasks.find((candidate) => candidate.id === taskId);
            if (task === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    reason: "task not found",
                  } as const),
              };
            }
            const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
            if (room === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: "task's room is not an HQ room",
                  } as const),
              };
            }
            // AC-19: the moderator may move any task in the room they moderate; otherwise only its
            // owner may. A moderator of another room is neither here, so cross-room moves are refused.
            const isModerator = hqRoomModeratorKey(registry, room) === caller.key;
            const isOwner = task.agentKey === caller.key;
            if (!isOwner && !isModerator) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: "only the owning seat or the room moderator may move this task",
                  } as const),
              };
            }
            // An observer may not dispatch into a room they do not moderate.
            if (!isModerator && !hqRoomCanDispatch(room, caller.key)) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: "observer seats cannot dispatch into this room",
                  } as const),
              };
            }
            // AC-06 reassignment: a changed agentKey hands the task to another contact. A task that
            // is not yet running only swaps its owner (never dispatches); a running task is cancelled
            // and re-dispatched to the new assignee below, outside this lock (mirroring t3_hq_dispatch).
            const isReassign = agentKey !== undefined && agentKey !== task.agentKey;
            if (isReassign) {
              const newAgent = registry.agents.find((candidate) => candidate.key === agentKey);
              if (newAgent === undefined) {
                return {
                  persist: false,
                  registry,
                  roomId: "",
                  rows: [],
                  finish: () =>
                    Effect.succeed({
                      accepted: false,
                      agentKey: caller.key,
                      taskId: task.id,
                      reason: "the new assignee is not a known HQ contact",
                    } as const),
                };
              }
              const reassignedAt = yield* Clock.currentTimeMillis;
              const swapped = hqRegistryUpsertTask(registry, { ...task, agentKey: newAgent.key });
              const reassignRow: HqMessageSetting = {
                id: `task-${task.id}-reassign-${newAgent.key}-${reassignedAt}`,
                roomId: room.id,
                authorKey: "system",
                kind: "system",
                body: `Task ${task.title} reassigned to ${newAgent.name} by ${caller.name}.`,
                mentions: [],
                createdAt: reassignedAt,
                delivery: "sent",
                attention: false,
              };
              const logged = hqRegistryAppendMessage(swapped, reassignRow);
              if (task.status === "running") {
                // The old dispatch target is resolved exactly as t3_hq_dispatch resolves it, so the
                // cancel derives the same prior child id and terminates the real prior thread. The
                // owner swap above is already committed; the cancel + new spawn run outside this lock.
                const oldTargetKey =
                  task.agentKey ??
                  (room.kind === "group" ? room.memberKeys[0] : undefined) ??
                  caller.key;
                const oldAgent =
                  registry.agents.find((candidate) => candidate.key === oldTargetKey) ??
                  registry.agents[0] ??
                  caller;
                return {
                  persist: true,
                  registry: logged,
                  roomId: room.id,
                  rows: [],
                  finish: (persisted: HqRegistry) =>
                    Effect.succeed({
                      reassign: { registry: persisted, task, oldAgent, newAgent, caller },
                    } as const),
                };
              }
              return {
                persist: true,
                registry: logged,
                roomId: room.id,
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: true,
                    agentKey: caller.key,
                    taskId: task.id,
                    status: task.status,
                    reassignedTo: newAgent.key,
                  } as const),
              };
            }
            if (status === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: "status is required to move a task",
                  } as const),
              };
            }
            const now = yield* Clock.currentTimeMillis;
            const moved = hqRegistrySetTaskStatus(registry, task.id, status, {
              ...(providerRef === undefined ? {} : { providerRef }),
              ...(resultRef === undefined ? {} : { resultRef }),
              at: now,
            });
            if (moved === registry) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: `cannot move task from ${task.status} to ${status}`,
                  } as const),
              };
            }
            // The task change is a system row in the room log, so the room remembers it.
            const systemRow: HqMessageSetting = {
              id: `task-${task.id}-${status}-${now}`,
              roomId: room.id,
              authorKey: "system",
              kind: "system",
              body: `Task ${task.title} moved from ${task.status} to ${status} by ${caller.name}.`,
              mentions: [],
              createdAt: now,
              delivery: "sent",
              attention: false,
            };
            const logged = hqRegistryAppendMessage(moved, systemRow);
            // A failure is the moderator's business: retry first, escalate later. The attempt is
            // this task's place in its retryOf chain (1 for a fresh task), not a hardcoded 1, so a
            // retried task fails again at attempt 2 then 3 and the moderator escalates after two retries.
            const moderated =
              status === "failed"
                ? runModerator(
                    logged,
                    {
                      roomId: room.id,
                      event: "task-failed",
                      taskId: task.id,
                      attempt: hqTaskAttemptCount(registry, task),
                      reassignableKeys: hqTaskReassignableKeys(logged, task),
                    },
                    now,
                    {
                      recordId: `mod-${yield* random.uuidV4()}`,
                    },
                  )
                : undefined;
            return {
              persist: true,
              registry: moderated === undefined ? logged : moderated.registry,
              roomId: room.id,
              rows: [],
              finish: () =>
                Effect.succeed({
                  accepted: true,
                  agentKey: caller.key,
                  taskId: task.id,
                  status,
                } as const),
            };
          }),
        );
        // AC-06 running reassignment runs outside the lock above (the services write their own
        // records): terminate the prior assignee's thread first (termination record, no orphan),
        // then spawn a fresh thread for the new assignee — exactly as t3_hq_dispatch does.
        if (typeof outcome === "object" && outcome !== null && "reassign" in outcome) {
          const {
            registry: reassignedRegistry,
            task: reassignedTask,
            oldAgent,
            newAgent,
            caller: reassigner,
          } = outcome.reassign;
          const projectId = yield* roomProjectId(reassignedRegistry, newAgent.key);
          if (projectId === undefined) {
            return yield* invalidRequest(
              "cannot reassign: no project is resolved for this HQ room",
            );
          }
          const dispatch = yield* HqDispatchService;
          yield* dispatch.cancel({
            registry: reassignedRegistry,
            task: reassignedTask,
            agent: oldAgent,
            projectId,
          });
          const result = yield* dispatch.dispatchTask({
            registry: reassignedRegistry,
            task: reassignedTask,
            agent: newAgent,
            prompt: reassignedTask.title,
            projectId,
          });
          return {
            accepted: true,
            agentKey: reassigner.key,
            taskId: reassignedTask.id,
            status: "running",
            reassignedTo: newAgent.key,
            providerRef: String(result.childThreadId),
          } as const;
        }
        return outcome;
      }),
    { linkedCallers: "allowed" },
  ),
  t3_hq_task_create: McpToolAccess.writesEnvironment(
    ({ roomId, title, agentKey, dependsOn, subtasks, body }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            yield* check;
            const caller = findCaller(registry, seatThreadId, roomId);
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            const room = registry.rooms.find((candidate) => candidate.id === roomId);
            if (room === undefined) {
              return yield* invalidRequest(`room ${roomId} is not an HQ room`);
            }
            // Moderator-only: the room's moderator creates tasks and posts the decomposition card.
            const moderatorKey = hqRoomModeratorKey(registry, room);
            if (caller.key !== moderatorKey) {
              return yield* invalidRequest(
                `${caller.name} is not the moderator of ${room.name}; only the room moderator may create tasks`,
              );
            }
            const lines = subtasks ?? [];
            if (subtasks !== undefined && lines.length < 2) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    roomId: room.id,
                    reason: "a decomposition card needs at least 2 subtasks",
                  } as const),
              };
            }
            const now = yield* Clock.currentTimeMillis;
            const mainId = `task-${yield* random.uuidV4()}`;
            const mainDeps = dependsOn ?? [];
            // AC-22: refuse a dependency cycle (self, two- or N-task).
            if (wouldCreateCycle(registry.tasks, { id: mainId, dependsOn: mainDeps })) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    roomId: room.id,
                    reason: "task dependsOn would create a dependency cycle",
                  } as const),
              };
            }
            const mainTask: HqTaskSetting = {
              id: mainId,
              title,
              roomId: room.id,
              ...(agentKey === undefined ? {} : { agentKey }),
              status: "proposed",
              createdBy: caller.key,
              ...(mainDeps.length === 0 ? {} : { dependsOn: mainDeps }),
              dispatchOrigin: "moderator",
            };
            let updated = hqRegistryUpsertTask(registry, mainTask, now);
            const subtaskIds: Array<string> = [];
            for (const line of lines) {
              const subId = `task-${yield* random.uuidV4()}`;
              const sub: HqTaskSetting = {
                id: subId,
                title: line.title,
                roomId: room.id,
                ...(line.agentKey === undefined ? {} : { agentKey: line.agentKey }),
                status: "proposed",
                createdBy: caller.key,
                dependsOn: [mainId],
                dispatchOrigin: "moderator",
              };
              updated = hqRegistryUpsertTask(updated, sub, now);
              subtaskIds.push(subId);
            }
            // The decomposition card is posted as the moderator and lists each subtask's assignee + reason.
            const cardLines = lines.map(
              (line) =>
                `  - ${line.title}${line.agentKey === undefined ? "" : ` -> ${line.agentKey}`}${line.reason === undefined ? "" : ` (${line.reason})`}`,
            );
            const cardBody = `${body === undefined ? "" : `${body}\n`}Decomposition: ${title}\n${cardLines.join("\n")}`;
            const card: Omit<HqMessageSetting, "authorKey"> = {
              id: `card-${mainId}`,
              roomId: room.id,
              kind: "task",
              body: cardBody,
              mentions: [
                ...new Set(
                  [agentKey, ...lines.map((line) => line.agentKey)].filter(
                    (key): key is string => key !== undefined && key.trim().length > 0,
                  ),
                ),
              ],
              createdAt: now,
              delivery: "sent",
              attention: false,
            };
            const logged =
              lines.length >= 2
                ? appendModeratorRecord(updated, room, moderatorKey, card)
                : updated;
            return {
              persist: true,
              registry: logged,
              roomId: room.id,
              rows: [],
              finish: () =>
                Effect.succeed({
                  accepted: true,
                  agentKey: caller.key,
                  roomId: room.id,
                  taskId: mainId,
                  status: "proposed",
                  ...(mainDeps.length === 0 ? {} : { dependsOn: mainDeps }),
                  subtaskIds,
                } as const),
            };
          }),
        );
      }),
    { linkedCallers: "allowed" },
  ),
  t3_hq_dispatch: McpToolAccess.writesEnvironment(
    ({ taskId }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const outcome = yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            yield* check;
            // A contact acts on any task it may touch; the host only on tasks of the room it hosts.
            const caller = findCaller(
              registry,
              seatThreadId,
              registry.tasks.find((candidate) => candidate.id === taskId)?.roomId,
            );
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            const task = registry.tasks.find((candidate) => candidate.id === taskId);
            if (task === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    reason: "task not found",
                  } as const),
              };
            }
            const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
            if (room === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: "task's room is not an HQ room",
                  } as const),
              };
            }
            // The moderator dispatches any task in the room; its owner may dispatch their own.
            const isModerator = caller.key === hqRoomModeratorKey(registry, room);
            const isOwner = task.agentKey === caller.key;
            if (!isModerator && !isOwner) {
              return yield* invalidRequest(
                `${caller.name} may not dispatch ${task.title}: only the room moderator or its owner may`,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            // AC-04: refuse to dispatch until every dependency is done.
            const blockedBy = (task.dependsOn ?? []).filter((depId) => {
              const dep = registry.tasks.find((candidate) => candidate.id === depId);
              return dep === undefined || dep.status !== "done";
            });
            if (blockedBy.length > 0) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: `cannot dispatch ${task.title}: dependency ${blockedBy[0]} is not done`,
                  } as const),
              };
            }
            // AC-20: refuse to dispatch new work to a muted target.
            const muted = hqRoomMutedAgentKeys(registry.messages, room.id, now);
            if (task.agentKey !== undefined && muted.has(task.agentKey)) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    taskId: task.id,
                    reason: `cannot dispatch ${task.title}: ${task.agentKey} is muted in ${room.name}`,
                  } as const),
              };
            }
            // dispatchTask owns the NC1 approve → running transition and the literal child
            // spawn; this handler must not pre-transition (dispatchTask refuses a task that is
            // already running). Hand it the resolved target and let it dispatch. capability and
            // baseRef are resolved from the agent inside dispatchTask, so we pass none here.
            const targetKey =
              task.agentKey ??
              (room.kind === "group" ? room.memberKeys[0] : undefined) ??
              caller.key;
            // The host is never a dispatch target: with no contact to run the task, refuse.
            const agent =
              registry.agents.find((candidate) => candidate.key === targetKey) ??
              registry.agents[0] ??
              (isHostCaller(registry, seatThreadId) ? undefined : caller);
            if (agent === undefined) {
              return yield* invalidRequest(
                `cannot dispatch ${task.title}: ${room.name} has no contact to dispatch to`,
              );
            }
            return {
              persist: false,
              registry,
              roomId: room.id,
              rows: [],
              finish: () =>
                Effect.succeed({
                  spawn: { registry, task, agent, caller },
                } as const),
            };
          }),
        );
        if (!("spawn" in outcome)) {
          return outcome;
        }
        const projectId = yield* roomProjectId(outcome.spawn.registry, outcome.spawn.agent.key);
        if (projectId === undefined) {
          return yield* invalidRequest("cannot dispatch: no project is resolved for this HQ room");
        }
        const dispatch = yield* HqDispatchService;
        const result = yield* dispatch.dispatchTask({
          registry: outcome.spawn.registry,
          task: outcome.spawn.task,
          agent: outcome.spawn.agent,
          prompt: outcome.spawn.task.title,
          projectId,
        });
        return {
          accepted: true,
          agentKey: outcome.spawn.caller.key,
          taskId: outcome.spawn.task.id,
          status: "running",
          providerRef: String(result.childThreadId),
        } as const;
      }),
    { linkedCallers: "allowed" },
  ),
  t3_hq_observe_write: McpToolAccess.writesEnvironment(
    ({ threadId, summary }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            const caller = findCallerSeat(registry, seatThreadId);
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            if (summary.trim().length === 0) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    agentKey: caller.key,
                    reason: "observation summary must not be empty",
                  } as const),
              };
            }
            const observationId = yield* random.uuidV4();
            const now = yield* Clock.currentTimeMillis;
            // Observations are seat-scoped, not room-log rows: there is no room to archive against.
            const updated = hqRegistryAppendObservation(registry, {
              id: observationId,
              threadId,
              authorKey: caller.key,
              summary,
              ts: now,
            });
            return {
              persist: true,
              registry: updated,
              roomId: "",
              rows: [],
              finish: () =>
                Effect.succeed({
                  accepted: true,
                  agentKey: caller.key,
                  observationId,
                } as const),
            };
          }),
        );
      }),
    { linkedCallers: "allowed" },
  ),
  t3_hq_scoop: McpToolAccess.writesEnvironment(
    ({ roomId, round, participantKeys, selectedRowIds, maxRowsPerParticipant, maxChars }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* invalidRequest("caller thread is not an HQ seat");
        }
        const random = yield* SecureRandom.SecureRandom;
        return yield* persistRegistryChange((registry) =>
          Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            const caller = findCaller(registry, seatThreadId, roomId);
            if (caller === undefined) {
              return {
                persist: false,
                registry,
                roomId: "",
                rows: [],
                finish: () =>
                  Effect.succeed({
                    accepted: false,
                    reason: "caller thread is not an HQ seat",
                  } as const),
              };
            }
            const room = registry.rooms.find((candidate) => candidate.id === roomId);
            if (room === undefined) {
              return yield* invalidRequest(`room ${roomId} is not an HQ room`);
            }
            // A brainstorm is a group-room ritual; direct rooms have no membership to spoon.
            if (room.kind !== "group") {
              return yield* invalidRequest(`room ${room.name} is not an HQ group room`);
            }
            // Moderator-only: the moderator composes every spoon of the round (KD4).
            const moderatorKey = hqRoomModeratorKey(registry, room);
            if (caller.key !== moderatorKey) {
              return yield* invalidRequest(
                `${caller.name} is not the moderator of ${room.name}; only the room moderator may scoop a round`,
              );
            }
            if (!Number.isInteger(round) || round < 1) {
              return yield* invalidRequest(`round must be a positive integer, got ${round}`);
            }
            // AC-09: rounds are sequential and bounded — past the cap the brainstorm is closed.
            if (brainstormRoundExhausted(registry, room.id)) {
              return yield* invalidRequest(
                `brainstorm of ${room.name} already ran its ${HQ_BRAINSTORM_MAX_ROUNDS} rounds; open a new brainstorm instead`,
              );
            }
            const nextRound = brainstormNextRound(registry, room.id);
            if (round !== nextRound) {
              return yield* invalidRequest(
                `brainstorm round ${round} is out of order; the next round of ${room.name} is ${nextRound}`,
              );
            }
            const selected = selectedRowIds ?? [];
            // AC-07: round 1 has no prior ideas; a spoon on round 1 would smuggle one in.
            if (round === 1 && selected.length > 0) {
              return yield* invalidRequest(
                "round 1 scoops nothing; there are no prior ideas before the first round",
              );
            }
            // AC-08 audit precision: a selected id must be a real row of this room's log,
            // so a typo can never silently narrow (or fake) the spoon.
            const logRows = hqMessagesForRoom(registry.messages, room.id);
            const unknownIds = selected.filter((id) => !logRows.some((row) => row.id === id));
            if (unknownIds.length > 0) {
              return yield* invalidRequest(
                `selected row(s) are not in the room log of ${room.name}: ${unknownIds.join(", ")}`,
              );
            }
            // A spoon feeds a round's participants; only members of this group take part.
            const missingKeys = participantKeys.filter((key) => !room.memberKeys.includes(key));
            if (participantKeys.length === 0 || missingKeys.length > 0) {
              return yield* invalidRequest(
                `participants must be members of ${room.name}${missingKeys.length > 0 ? `; not members: ${missingKeys.join(", ")}` : ""}`,
              );
            }
            const excerpts = scoopForRound({
              registry,
              roomId: room.id,
              round,
              participantKeys,
              selectedRowIds: selected,
              maxRowsPerParticipant,
              maxChars,
            });
            const now = yield* Clock.currentTimeMillis;
            const observationId = `${BRAINSTORM_ROUND_OBS_ID_PREFIX}${room.id}:${round}:${yield* random.uuidV4()}`;
            // D4: the round ledger is an observation row attributed to the moderator.
            let updated = hqRegistryAppendObservation(
              registry,
              brainstormRoundObservation(
                room.id,
                round,
                observationId,
                String(room.threadId),
                caller.key,
                now,
                participantKeys.length,
                excerpts.length,
              ),
            );
            // D4: internal bookkeeping rides the identity's own bus — best effort, dropped
            // while the moderator identity has no context instance to send from.
            const fromContext = (registry.contexts ?? []).find(
              (context) => context.agentKey === caller.key,
            );
            if (fromContext !== undefined) {
              updated = hqRegistryAppendInternalMessage(
                updated,
                brainstormRoundInternalMessage({
                  id: `hq-brainstorm-round-msg:${observationId}`,
                  agentKey: caller.key,
                  fromContextId: fromContext.id,
                  body: `scoop round ${round} of ${room.id}: ${excerpts.length} excerpt(s) for ${participantKeys.join(", ")}`,
                  ts: now,
                }),
              );
            }
            return {
              persist: true,
              registry: updated,
              roomId: room.id,
              rows: [],
              finish: () =>
                Effect.succeed({
                  accepted: true,
                  agentKey: caller.key,
                  roomId: room.id,
                  round,
                  excerpts: [...excerpts],
                  nextRound: round + 1,
                } as const),
            };
          }),
        );
      }),
    { linkedCallers: "allowed" },
  ),
});
