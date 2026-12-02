import {
  hqRegistryAppendObservation,
  hqRegistryRequestRoomMembership,
  hqRegistrySetTaskStatus,
  hqRoomCanDispatch,
  hqRoomRole,
  OrchestratorMcpFailure,
  type HqRegistry,
  type HqRoomRole,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import type { ThreadId } from "@t3tools/contracts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import {
  ClaudeMemClient,
  contentSessionCandidates,
  memoryByThread,
  nativeSessionOfProviderThread,
  type MemoryBadge,
  type MemoryBridgeStatus,
  type MemorySessionsRead,
} from "./ClaudeMemClient.ts";
import { HqToolkit } from "./tools.ts";

const settingsError = (): OrchestratorMcpFailure => unavailable();

/** Harness session ids behind each thread; a thread that never started a turn has none. */
const nativeSessionsByThread = (
  rows: ReadonlyArray<{ readonly threadId?: unknown; readonly providerThreadId?: unknown }>,
): Map<string, ReadonlyArray<string>> => {
  const byThread = new Map<string, ReadonlyArray<string>>();
  for (const row of rows) {
    const native = nativeSessionOfProviderThread(String(row.providerThreadId ?? ""));
    if (native === null) continue;
    const threadKey = String(row.threadId);
    const existing = byThread.get(threadKey) ?? [];
    if (!existing.includes(native)) byThread.set(threadKey, [...existing, native]);
  }
  return byThread;
};

const callerSeatThreadId = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return scope.thread === undefined ? null : scope.thread.threadId;
});

const sameThread = (left: ThreadId, right: ThreadId): boolean => String(left) === String(right);

/** Caller seat lookup by seat thread id; every HQ seat runs a live thread with a known id. */
const findCallerSeat = (registry: HqRegistry, seatThreadId: ThreadId | null) =>
  seatThreadId === null
    ? undefined
    : registry.agents.find((agent) => sameThread(agent.seatThreadId, seatThreadId));

export const layer = McpToolAccess.toLayer(HqToolkit, {
  t3_hq_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const settings = yield* Settings.ServerSettingsService;
      const stored = yield* settings.getSettings.pipe(
        Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }),
      );
      const registry: HqRegistry = stored.hqRegistry;
      const seatThreadId = yield* callerSeatThreadId;
      const caller = findCallerSeat(registry, seatThreadId);
      return {
        environmentId: scope.environmentId,
        ...(caller === undefined
          ? {}
          : {
              callerSeat: {
                key: caller.key,
                name: caller.name,
                seatThreadId: String(caller.seatThreadId),
                isCaller: true,
                selfEdit: caller.capabilities?.selfEdit ?? "harness-native",
              },
            }),
        agents: registry.agents.map((agent) => ({
          key: agent.key,
          name: agent.name,
          seatThreadId: String(agent.seatThreadId),
          isCaller: caller !== undefined && agent.key === caller.key,
          selfEdit: agent.capabilities?.selfEdit ?? "harness-native",
        })),
        rooms: registry.rooms.map((room) => {
          const callerRole = caller === undefined ? null : hqRoomRole(room, caller.key);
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
      };
    }),
  ),
  t3_hq_threads: McpToolAccess.reads(({ limit }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const settings = yield* Settings.ServerSettingsService;
      const stored = yield* settings.getSettings.pipe(
        Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }),
      );
      const registry: HqRegistry = stored.hqRegistry;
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
      const memoryRead: MemorySessionsRead =
        memory.status.status === "ok" ? yield* memory.sessions() : memory.status;
      const badges =
        memoryRead.status === "ok"
          ? memoryByThread(nativeSessionsByThread(sessions), memoryRead.sessions)
          : new Map<string, MemoryBadge>();
      return {
        environmentId: scope.environmentId,
        memoryBridge: memoryRead.status,
        ...("reason" in memoryRead ? { memoryReason: memoryRead.reason } : {}),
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
      const candidates = [
        ...new Set(
          rows.flatMap((row) => {
            const native = nativeSessionOfProviderThread(String(row.providerThreadId ?? ""));
            return native === null ? [] : contentSessionCandidates(native);
          }),
        ),
      ];
      const reads = yield* Effect.forEach(candidates, (candidate) =>
        memory.session(candidate, cap),
      );
      // Sessions are merged newest first so one thread reads as one past, whatever ran it.
      const observations = reads
        .flatMap((read) => (read.status === "ok" ? [...read.observations] : []))
        .sort(
          (left, right) =>
            right.at.localeCompare(left.at) || (Number(right.id) || 0) - (Number(left.id) || 0),
        )
        .slice(0, cap);
      // A worker that answers nothing is reported as down, not as a thread without a past.
      const unreachableRead = reads.find(
        (read): read is { readonly status: "unreachable"; readonly reason: string } =>
          read.status === "unreachable",
      );
      const memoryBridge: MemoryBridgeStatus =
        unreachableRead !== undefined && reads.every((read) => read.status !== "ok")
          ? unreachableRead
          : memory.status;
      return {
        environmentId: scope.environmentId,
        threadId,
        memoryBridge: memoryBridge.status,
        ...("reason" in memoryBridge ? { memoryReason: memoryBridge.reason } : {}),
        sessions: candidates,
        observations,
      };
    }),
  ),
  t3_hq_membership_request: McpToolAccess.writesEnvironment(({ roomId }, check) =>
    Effect.gen(function* () {
      const seatThreadId = yield* callerSeatThreadId;
      if (seatThreadId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "caller thread is not an HQ seat",
        });
      }
      const settings = yield* Settings.ServerSettingsService;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const random = yield* SecureRandom.SecureRandom;
      const request = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const stored = yield* settings.getSettings.pipe(
          Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }),
        );
        const registry: HqRegistry = stored.hqRegistry;
        const caller = findCallerSeat(registry, seatThreadId);
        if (caller === undefined) {
          return { accepted: false, reason: "caller thread is not an HQ seat" } as const;
        }
        const room = registry.rooms.find((candidate) => candidate.id === roomId);
        if (room === undefined || room.kind !== "group") {
          return {
            accepted: false,
            agentKey: caller.key,
            reason: "room is not an HQ group room",
          } as const;
        }
        if (room.memberKeys.includes(caller.key)) {
          return {
            accepted: false,
            agentKey: caller.key,
            roomId: room.id,
            reason: "already a member of this room",
          } as const;
        }
        const waiting = registry.membershipRequests.filter(
          (candidate) =>
            candidate.state === "pending" &&
            candidate.roomId === room.id &&
            candidate.agentKey === caller.key,
        ).length;
        if (waiting > 0) {
          return {
            accepted: false,
            agentKey: caller.key,
            roomId: room.id,
            reason: "a pending request for this room already exists",
            pendingCount: waiting,
          } as const;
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
            accepted: false,
            agentKey: caller.key,
            roomId: room.id,
            reason: "membership request was not recorded",
          } as const;
        }
        yield* settings
          .updateSettings({ hqRegistry: updated })
          .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }));
        return {
          accepted: true,
          agentKey: caller.key,
          roomId: room.id,
          pendingCount: updated.membershipRequests.filter(
            (candidate) => candidate.state === "pending",
          ).length,
        } as const;
      });
      return yield* executor.withLock(seatThreadId, request);
    }),
  ),
  t3_hq_task_update: McpToolAccess.writesEnvironment(
    ({ taskId, status, providerRef, resultRef }, check) =>
      Effect.gen(function* () {
        const seatThreadId = yield* callerSeatThreadId;
        if (seatThreadId === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "caller thread is not an HQ seat",
          });
        }
        const settings = yield* Settings.ServerSettingsService;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const request = Effect.gen(function* () {
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          const stored = yield* settings.getSettings.pipe(
            Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }),
          );
          const registry: HqRegistry = stored.hqRegistry;
          const caller = findCallerSeat(registry, seatThreadId);
          if (caller === undefined) {
            return { accepted: false, reason: "caller thread is not an HQ seat" } as const;
          }
          const task = registry.tasks.find((candidate) => candidate.id === taskId);
          if (task === undefined) {
            return { accepted: false, agentKey: caller.key, reason: "task not found" } as const;
          }
          if (task.agentKey !== caller.key) {
            return {
              accepted: false,
              agentKey: caller.key,
              taskId: task.id,
              reason: "only the owning seat may move its task",
            } as const;
          }
          const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
          if (room === undefined || !hqRoomCanDispatch(room, caller.key)) {
            return {
              accepted: false,
              agentKey: caller.key,
              taskId: task.id,
              reason: "observer seats cannot dispatch into this room",
            } as const;
          }
          const now = yield* Clock.currentTimeMillis;
          const moved = hqRegistrySetTaskStatus(registry, task.id, status, {
            ...(providerRef === undefined ? {} : { providerRef }),
            ...(resultRef === undefined ? {} : { resultRef }),
            at: now,
          });
          if (moved === registry) {
            return {
              accepted: false,
              agentKey: caller.key,
              taskId: task.id,
              reason: `cannot move task from ${task.status} to ${status}`,
            } as const;
          }
          yield* settings
            .updateSettings({ hqRegistry: moved })
            .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }));
          return { accepted: true, agentKey: caller.key, taskId: task.id, status } as const;
        });
        return yield* executor.withLock(seatThreadId, request);
      }),
  ),
  t3_hq_observe_write: McpToolAccess.writesEnvironment(({ threadId, summary }, check) =>
    Effect.gen(function* () {
      const seatThreadId = yield* callerSeatThreadId;
      if (seatThreadId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "caller thread is not an HQ seat",
        });
      }
      const settings = yield* Settings.ServerSettingsService;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const random = yield* SecureRandom.SecureRandom;
      const request = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const stored = yield* settings.getSettings.pipe(
          Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }),
        );
        const registry: HqRegistry = stored.hqRegistry;
        const caller = findCallerSeat(registry, seatThreadId);
        if (caller === undefined) {
          return { accepted: false, reason: "caller thread is not an HQ seat" } as const;
        }
        if (summary.trim().length === 0) {
          return {
            accepted: false,
            agentKey: caller.key,
            reason: "observation summary must not be empty",
          } as const;
        }
        const observationId = yield* random.uuidV4();
        const now = yield* Clock.currentTimeMillis;
        const updated = hqRegistryAppendObservation(registry, {
          id: observationId,
          threadId,
          authorKey: caller.key,
          summary,
          ts: now,
        });
        yield* settings
          .updateSettings({ hqRegistry: updated })
          .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(settingsError()) }));
        return {
          accepted: true,
          agentKey: caller.key,
          observationId,
        } as const;
      });
      return yield* executor.withLock(seatThreadId, request);
    }),
  ),
});
