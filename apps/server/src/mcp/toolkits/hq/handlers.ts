import {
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
import type { ThreadId } from "@t3tools/contracts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { HqToolkit } from "./tools.ts";

const settingsError = (): OrchestratorMcpFailure => unavailable();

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
              },
            }),
        agents: registry.agents.map((agent) => ({
          key: agent.key,
          name: agent.name,
          seatThreadId: String(agent.seatThreadId),
          isCaller: caller !== undefined && agent.key === caller.key,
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
});
