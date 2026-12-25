import {
  CommandId,
  HQ_MIRROR_ROW_PREFIX,
  HQ_UNPROVISIONED_SEAT_THREAD_ID,
  hqRegistryAppendObservation,
  hqRegistryUpsertTask,
  isProviderAvailable,
  MessageId,
  ThreadId,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqRoomSetting,
  type HqTaskSetting,
  type OrchestrationV2DomainEvent,
  type OrchestratorMcpFailure,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { resolveDispatchTarget, type HqDispatchInstance } from "../mcp/toolkits/hq/capabilities.ts";
import { appendModeratorRecord, runModerator } from "../mcp/toolkits/hq/moderator.ts";
import * as HqDispatch from "../mcp/toolkits/hq/dispatch.ts";
import { HqRegistryEvents, type HqRegistryWriteEvent } from "../mcp/toolkits/hq/registryEvents.ts";
import { persistRegistryChange, type HqRegistryChange } from "../mcp/toolkits/hq/registryWrite.ts";
import { withHqStandingRules } from "../mcp/toolkits/hq/standingRules.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  HQ_MODERATOR_RETRY_LIMIT,
  hqModeratorAppendAttentionRow,
  hqModeratorFailureBody,
  hqModeratorFailureRowId,
  hqModeratorHostAutoDispatchEnabled,
  hqModeratorHostReminderBody,
  hqModeratorHostReminderRowId,
  hqModeratorMarkTaskRetryable,
  hqModeratorProposedTaskForRoom,
  hqModeratorRetryBackoffMs,
} from "./HqModeratorResilience.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * Agentic moderator reactor (Step 11 scope completion). Group rooms trigger one
 * moderator round per mention / explicit user task / steering reply; direct rooms
 * get AC-24 user-request dispatch; terminal runs wake batch synthesis rounds.
 * R2 constraints bound replay, flood, batch and hourly cost; incidents escalate.
 */

/** Command envelope accepted by ThreadManagementService.dispatch. */
type ServerCommand = Parameters<
  ThreadManagementService.ThreadManagementServiceShape["dispatch"]
>[0];

/** Run statuses that mean the seat cannot take another round right now. */
const ACTIVE_RUN_STATUSES: ReadonlyArray<string> = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
];

/** Recent trigger row ids; a replayed row (bus redelivery after restart) is dropped. */
const SEEN_ROW_ID_LIMIT = 500;

/** R2: a task batch never gets more than this many synthesis rounds. */
export const HQ_MAX_ROUNDS_PER_BATCH = 6;

/** R2: at most this many moderator rounds per room inside the flood window. */
export const HQ_MODERATOR_ROUNDS_PER_WINDOW = 5;

/** R2: the sliding flood window, in milliseconds. */
export const HQ_MODERATOR_WINDOW_MS = 60_000;

/** R2: at most this many moderator rounds per room per rolling hour. */
export const HQ_MODERATOR_HOURLY_ROUND_BUDGET = 40;

/**
 * KD8: a coordination round with no seat progress for this long is stuck; the
 * watchdog asks the user instead of retrying forever. The registry's
 * `moderator.watchdogMs` overrides this default when present and positive.
 */
const HQ_MODERATOR_WATCHDOG_MS = 120_000;

/** Watchdog sweep cadence; deadlines themselves come from the threshold above. */
const HQ_WATCHDOG_TICK = Duration.seconds(1);

const watchdogThresholdMs = (registry: HqRegistry): number => {
  const configured = registry.moderator?.watchdogMs;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : HQ_MODERATOR_WATCHDOG_MS;
};

/** Prompt bounds: ledger rows, body slice, active-board cap and terminal-board entries. */
const PROMPT_LEDGER_ROWS = 12;
const PROMPT_BODY_SLICE = 200;
const PROMPT_ACTIVE_TASKS = 8;
const PROMPT_TERMINAL_TASKS = 5;
const TERMINAL_TASK_STATUSES: ReadonlyArray<HqTaskSetting["status"]> = [
  "done",
  "failed",
  "cancelled",
];
const HOUR_MS = 3_600_000;

export interface HqModeratorReactorShape {
  /**
   * Launch the row-event and domain-event daemons; the fibers park with the server
   * activation and die with the caller's scope. Handling is idempotent by (room,
   * row) and (batch, run) ids, so replayed events cost nothing.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class HqModeratorReactor extends Context.Service<
  HqModeratorReactor,
  HqModeratorReactorShape
>()("t3/orchestration-v2/HqModeratorReactor") {}

type HqGroupRoom = Extract<HqRoomSetting, { kind: "group" }>;
type HqDirectRoom = Extract<HqRoomSetting, { kind: "direct" }>;

/** What a group-room row asks the moderator to do, or null when it must not. */
type GroupTrigger =
  | { kind: "mention" }
  | { kind: "task" }
  | { kind: "steering"; target: HqMessageSetting };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * M1 health pre-filter, mirrored from `dispatch.ts`: capabilities.ts only checks
 * `enabled`, so an enabled-but-unauthenticated instance would resolve ok.
 */
const isSeatHealthy = (provider: ServerProvider): boolean => {
  if (!isProviderAvailable(provider)) return false;
  if (!provider.enabled) return true;
  return (
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated"
  );
};

const toDispatchInstance = (provider: ServerProvider): HqDispatchInstance => ({
  instanceId: provider.instanceId,
  driver: provider.driver,
  enabled: provider.enabled,
  models: provider.models,
});

const isTerminalStatus = (status: HqTaskSetting["status"]): boolean =>
  TERMINAL_TASK_STATUSES.includes(status);

/** Deterministic per-agent seat ids (spec fix): one seat per moderator contact. */
const seatThreadIdFor = (moderatorKey: string): ThreadId =>
  ThreadId.make(`server:hq-moderator-seat:${moderatorKey}`);

const seatCommandIdFor = (moderatorKey: string): CommandId =>
  CommandId.make(`server:hq-moderator-seat:${moderatorKey}`);

const shortHash = (value: string): string => {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(16);
};

/**
 * A dead seat's deterministic replacement: derived from the dead thread id so the
 * revive command is receipt-guarded against crash replay of the same event.
 */
const reviveThreadIdFor = (moderatorKey: string, deadThreadId: ThreadId): ThreadId =>
  ThreadId.make(
    `server:hq-moderator-seat:${moderatorKey}:revive-${shortHash(String(deadThreadId))}`,
  );

const reviveCommandIdFor = (moderatorKey: string, deadThreadId: ThreadId): CommandId =>
  CommandId.make(
    `server:hq-moderator-seat:${moderatorKey}:revive:${shortHash(String(deadThreadId))}`,
  );

// Deviation from the AC-23 spec: the spec's literal trigger id ("prompt"/"task")
// is not persisted; dedupe rides the deterministic round command/message ids and
// the round observation id instead, and busy seats queue synthesis via the
// engine's queue_after_active contract.
const roundCommandIdFor = (roomId: string, triggerId: string): CommandId =>
  CommandId.make(`server:hq-mod-round:${roomId}:${triggerId}`);

const roundMessageIdFor = (roomId: string, triggerId: string): MessageId =>
  MessageId.make(`server:hq-mod-round-msg:${roomId}:${triggerId}`);

/**
 * Pure flood-window probe (exported for tests): how many recorded rounds fall
 * inside the window ending at `now`.
 */
export const hqModeratorRoundsInWindow = (
  recent: ReadonlyArray<number>,
  now: number,
  windowMs: number,
): number => recent.filter((ts) => ts > now - windowMs).length;

/** Mirror rows and system rows never trigger anything (the host may, when tagged). */
const isTriggerableRow = (row: HqMessageSetting): boolean =>
  !row.id.startsWith(HQ_MIRROR_ROW_PREFIX) && row.authorKey !== "system";

const classifyGroupTrigger = (
  registry: HqRegistry,
  moderatorKey: string,
  row: HqMessageSetting,
): GroupTrigger | null => {
  if (row.mentions.includes(moderatorKey)) return { kind: "mention" };
  if (row.authorKey === "user" && row.kind === "task") return { kind: "task" };
  if (row.authorKey === "user" && row.replyToId !== undefined) {
    const target = (registry.messages ?? []).find((message) => message.id === row.replyToId);
    if (target !== undefined && target.authorKey === moderatorKey) {
      return { kind: "steering", target };
    }
  }
  return null;
};

/**
 * The batch owning `task`: its parent (or itself when top-level) plus the sibling
 * subtasks that depend on that parent.
 */
const batchForTask = (
  registry: HqRegistry,
  task: HqTaskSetting,
): { readonly parent: HqTaskSetting; readonly batch: ReadonlyArray<HqTaskSetting> } => {
  const parentId =
    task.dependsOn !== undefined && task.dependsOn.length > 0 ? task.dependsOn[0] : task.id;
  const parent = (registry.tasks ?? []).find((candidate) => candidate.id === parentId) ?? task;
  const batch = [
    parent,
    ...(registry.tasks ?? []).filter(
      (candidate) =>
        candidate.id !== parent.id && candidate.dependsOn?.includes(parent.id) === true,
    ),
  ];
  return { parent, batch };
};

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const clock = yield* Clock.Clock;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const events = yield* HqRegistryEvents;
  const engine = yield* Orchestrator.OrchestratorV2;
  const hqDispatch = yield* HqDispatch.HqDispatchService;

  const seenRowIds: string[] = [];
  const seenRowIdSet = new Set<string>();
  /** R2 flood guard: recent round timestamps per room id. */
  const roomRoundTimes = new Map<string, number[]>();
  /** R2 hourly budget: rooms that already raised their exhaustion incident. */
  const hourlyBudgetRaised = new Set<string>();

  /** Registry snapshot or null when the settings store fails; null skips the round. */
  const readRegistry = settings.getSettings.pipe(
    Effect.map((stored) => stored.hqRegistry as HqRegistry | null),
    Effect.orElseSucceed(() => null),
  );

  const markSeenRow = (rowId: string): boolean => {
    if (seenRowIdSet.has(rowId)) return false;
    seenRowIds.push(rowId);
    seenRowIdSet.add(rowId);
    while (seenRowIds.length > SEEN_ROW_ID_LIMIT) {
      const dropped = seenRowIds.shift();
      if (dropped !== undefined) seenRowIdSet.delete(dropped);
    }
    return true;
  };

  /**
   * Child thread ids that already carried a terminal run, bounded FIFO; keyed by
   * thread id so the triggering event doubles as its own "now terminal" signal.
   * The bridge consumes the same stream, so a seen run is already-or-imminently
   * written; consumption-time completion checks use this set, not polling.
   */
  const seenTerminalThreadIds: string[] = [];
  const seenTerminalThreadSet = new Set<string>();
  const markTerminalRun = (threadId: string): void => {
    if (seenTerminalThreadSet.has(threadId)) return;
    seenTerminalThreadIds.push(threadId);
    seenTerminalThreadSet.add(threadId);
    while (seenTerminalThreadIds.length > SEEN_ROW_ID_LIMIT) {
      const dropped = seenTerminalThreadIds.shift();
      if (dropped !== undefined) seenTerminalThreadSet.delete(dropped);
    }
  };

  /** Bounded FIFO dedupe for retry schedules and host-room reminders. */
  const makeBoundedKeySet = () => {
    const keys: string[] = [];
    const set = new Set<string>();
    return (key: string): boolean => {
      if (set.has(key)) return false;
      keys.push(key);
      set.add(key);
      while (keys.length > SEEN_ROW_ID_LIMIT) {
        const dropped = keys.shift();
        if (dropped !== undefined) set.delete(dropped);
      }
      return true;
    };
  };
  const markRetryKey = makeBoundedKeySet();
  const markReminderKey = makeBoundedKeySet();
  const markRetryTaskId = makeBoundedKeySet();

  /** One registry write with the reactor's own service context attached. */
  const persistRegistry = <A>(
    change: (registry: HqRegistry) => Effect.Effect<HqRegistryChange<A>, OrchestratorMcpFailure>,
  ) =>
    persistRegistryChange(change).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );

  /**
   * Batch completeness at consumption time: every member is terminal in the
   * registry, or its child thread already carried a terminal run this consumer
   * observed (the freshly-written status may still lag the bridge).
   */
  const batchComplete = (batch: ReadonlyArray<HqTaskSetting>): boolean =>
    batch.every(
      (candidate) =>
        isTerminalStatus(candidate.status) ||
        (candidate.providerRef !== undefined && seenTerminalThreadSet.has(candidate.providerRef)),
    );

  /** The contact key moderating this room, or undefined when nobody does (host seat). */
  const moderatorKeyForRoom = (registry: HqRegistry, room: HqGroupRoom): string | undefined =>
    room.ownerKey ?? registry.moderator?.agentKey;

  /**
   * The room's project id, read from the room's native thread shell — the registry
   * alone never names a project. A room whose thread cannot load yields undefined.
   */
  const roomProjectId = (roomThreadId: ThreadId) =>
    threads.getThreadProjection(roomThreadId).pipe(
      Effect.map((projection) => projection.thread.projectId as ProjectId | undefined),
      Effect.orElseSucceed(() => undefined),
    );

  /** The live seat thread shell, or undefined when it cannot be loaded (needs bootstrap). */
  const seatThreadShell = (seatThreadId: ThreadId) =>
    threads.getThreadProjection(seatThreadId).pipe(
      Effect.map((projection) => projection.thread),
      Effect.orElseSucceed(() => undefined),
    );

  /** Whether the seat already has a run in flight (a queued or running round). */
  const seatRoundInFlight = (seatThreadId: ThreadId) =>
    threads.getThreadProjection(seatThreadId).pipe(
      Effect.map((projection) =>
        projection.runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status as string)),
      ),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Record an incident as a moderator record that asks the user for attention. The
   * appended row itself fans back out over the bus, so a broken seat surfaces as a
   * visible registry row instead of a silent daemon death.
   */
  const recordIncident = (room: HqRoomSetting, moderatorKey: string, rowId: string, body: string) =>
    Effect.flatMap(clock.currentTimeMillis, (now) =>
      persistRegistryChange((registry) =>
        Effect.succeed({
          persist: true,
          registry: appendModeratorRecord(registry, room, moderatorKey, {
            id: `hq-mod-incident:${room.id}:${rowId}`,
            roomId: room.id,
            kind: "system",
            body,
            mentions: [],
            createdAt: now,
            delivery: "sent",
            attention: true,
            action: "escalate",
          }),
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        }),
      ).pipe(
        Effect.provideService(Settings.ServerSettingsService, settings),
        Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.asVoid,
      ),
    );

  /** Bounded recovery state for one failed moderator round, keyed by (room, trigger). */
  interface RoundFailureContext {
    readonly roomId: string;
    readonly triggerId: string;
    readonly seatThreadId: ThreadId;
    readonly moderatorKey: string;
    readonly text: string;
    readonly kind: string;
    readonly batchKey?: string;
    readonly preferredTaskId?: string;
    attempts: number;
    readonly failedRunIds: Set<string>;
  }
  const retryContexts = new Map<string, RoundFailureContext>();
  const retryContextKeys: string[] = [];
  const contextKeyFor = (roomId: string, triggerId: string): string => `${roomId}:${triggerId}`;
  const rememberContext = (context: RoundFailureContext): RoundFailureContext => {
    const key = contextKeyFor(context.roomId, context.triggerId);
    const existing = retryContexts.get(key);
    if (existing !== undefined) return existing;
    retryContexts.set(key, context);
    retryContextKeys.push(key);
    while (retryContextKeys.length > SEEN_ROW_ID_LIMIT) {
      const dropped = retryContextKeys.shift();
      if (dropped !== undefined) retryContexts.delete(dropped);
    }
    return context;
  };

  /**
   * t34 exhaustion: one deterministic attention row describing the failed round plus
   * marking the still-proposed task failed so the web Retry action becomes available.
   * The row id includes the task id when one exists; replays are no-ops.
   */
  const writeModeratorFailureRow = (context: RoundFailureContext, reason: string, at: number) =>
    Effect.flatMap(clock.currentTimeMillis, (now) =>
      persistRegistry((fresh) => {
        const room = fresh.rooms.find((candidate) => candidate.id === context.roomId);
        if (room === undefined || room.kind !== "group") {
          return Effect.succeed({
            persist: false,
            registry: fresh,
            roomId: context.roomId,
            rows: [],
            finish: () => Effect.void,
          });
        }
        const task = hqModeratorProposedTaskForRoom(fresh, context.roomId, context.preferredTaskId);
        const rowId = hqModeratorFailureRowId(context.roomId, context.triggerId, task?.id);
        if ((fresh.messages ?? []).some((row) => row.id === rowId)) {
          return Effect.succeed({
            persist: false,
            registry: fresh,
            roomId: room.id,
            rows: [],
            finish: () => Effect.void,
          });
        }
        const withRow = hqModeratorAppendAttentionRow(fresh, room, context.moderatorKey, {
          id: rowId,
          roomId: room.id,
          kind: "system",
          body: hqModeratorFailureBody(context.moderatorKey, context.attempts, reason),
          mentions: [],
          createdAt: now,
          delivery: "sent",
          attention: true,
          action: "escalate",
        });
        const registry =
          task === undefined ? withRow : hqModeratorMarkTaskRetryable(withRow, task, now, rowId);
        return Effect.succeed({
          persist: true,
          registry,
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        });
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("hq moderator failure signal failed", { cause, at }),
      ),
      Effect.asVoid,
    );

  /**
   * t34 retry: bounded backoff, one serialized `queue_after_active` round per attempt,
   * deterministic command/message ids per attempt, and no new task creation. On exhaustion
   * the failure row is written once.
   */
  const rearmWatchdogAfterRetry = Effect.fn("HqModeratorReactor.rearmWatchdogAfterRetry")(
    function* (context: RoundFailureContext, attempt: number) {
      const registry = yield* readRegistry;
      if (registry === null) return;
      const room = registry.rooms.find((candidate) => candidate.id === context.roomId);
      if (room === undefined || room.kind !== "group") return;
      const now = yield* clock.currentTimeMillis;
      armWatchdog(
        registry,
        room,
        context.moderatorKey,
        context.seatThreadId,
        context.triggerId,
        now,
        attempt,
      );
    },
  );

  const onRoundFailed: (
    context: RoundFailureContext,
    reason: string,
    at: number,
  ) => Effect.Effect<void, never, Scope.Scope> = Effect.fn("HqModeratorReactor.onRoundFailed")(
    function* (context: RoundFailureContext, reason: string, at: number) {
      if (context.attempts >= HQ_MODERATOR_RETRY_LIMIT) {
        yield* writeModeratorFailureRow(context, reason, at);
        return;
      }
      const attempt = context.attempts + 1;
      if (!markRetryKey(`${contextKeyFor(context.roomId, context.triggerId)}:${attempt}`)) return;
      context.attempts = attempt;
      yield* forkParked(
        Effect.sleep(Duration.millis(hqModeratorRetryBackoffMs(attempt))).pipe(
          Effect.andThen(
            dispatchRound(
              context.roomId,
              context.triggerId,
              context.seatThreadId,
              context.text,
              "queue_after_active",
              attempt,
            ),
          ),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.flatMap(clock.currentTimeMillis, (now) =>
                onRoundFailed(context, errorMessage(error), now),
              ),
            onSuccess: () => rearmWatchdogAfterRetry(context, attempt),
          }),
          Effect.catchCause((cause) => Effect.logWarning("hq moderator retry failed", { cause })),
        ),
      );
    },
  );

  /**
   * t35: a lightweight deterministic attention row for a host-moderated room thread
   * that ended or failed without a task. No agent is dispatched by default.
   */
  const emitHostRoomReminder = Effect.fn("HqModeratorReactor.emitHostRoomReminder")(function* (
    room: HqGroupRoom,
    triggerId: string,
    reason: string,
  ) {
    if (!markReminderKey(contextKeyFor(room.id, triggerId))) return;
    const now = yield* clock.currentTimeMillis;
    yield* persistRegistry((fresh) => {
      const current = fresh.rooms.find((candidate) => candidate.id === room.id);
      if (current === undefined || current.kind !== "group") {
        return Effect.succeed({
          persist: false,
          registry: fresh,
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        });
      }
      const id = hqModeratorHostReminderRowId(room.id, triggerId);
      if ((fresh.messages ?? []).some((row) => row.id === id)) {
        return Effect.succeed({
          persist: false,
          registry: fresh,
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        });
      }
      const registry = hqModeratorAppendAttentionRow(fresh, current, "host", {
        id,
        roomId: room.id,
        kind: "system",
        body: hqModeratorHostReminderBody(reason),
        mentions: [],
        createdAt: now,
        delivery: "sent",
        attention: true,
        action: "escalate",
      });
      return Effect.succeed({
        persist: true,
        registry,
        roomId: room.id,
        rows: [],
        finish: () => Effect.void,
      });
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("hq host room reminder failed", { cause })),
      Effect.asVoid,
    );
  });

  /** Default-off (HQ_MODERATOR_HOST_AUTO_DISPATCH=1) rule-engine fallback for host rooms. */
  const handleHostAutoDispatch = Effect.fn("HqModeratorReactor.handleHostAutoDispatch")(function* (
    registry: HqRegistry,
    room: HqGroupRoom,
    row: HqMessageSetting,
    now: number,
  ) {
    if (hasRoundObservation(registry, row.id)) return;
    if (floodWindowFull(room.id, now)) return;
    if (yield* hourlyBudgetExhausted(registry, room, "host", now)) return;
    const agent =
      registry.agents.find((candidate) => candidate.key === row.mentions[0]) ??
      registry.agents.find((candidate) => candidate.admission !== "pending");
    if (agent === undefined || agent.admission === "pending") return;
    const projectId = yield* roomProjectId(room.threadId);
    if (projectId === undefined) return;
    const taskId = `task-hq-host-${room.id}-${row.id}`;
    const existing = (registry.tasks ?? []).find((candidate) => candidate.id === taskId);
    if (existing !== undefined && existing.status !== "proposed") return;
    const task: HqTaskSetting = existing ?? {
      id: taskId,
      title: row.body.trim().slice(0, 80) || `Host task ${room.id}`,
      roomId: room.id,
      agentKey: agent.key,
      status: "proposed",
      createdBy: "system",
      dispatchOrigin: "system",
    };
    if (existing === undefined) {
      yield* persistRegistry((fresh) =>
        Effect.succeed({
          persist: true,
          registry: hqRegistryUpsertTask(fresh, task, now),
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        }),
      );
    }
    yield* hqDispatch
      .dispatchTask({
        registry,
        task,
        agent,
        prompt: withHqStandingRules(row.body),
        projectId,
      })
      .pipe(
        Effect.catchCause((cause) => Effect.logWarning("hq host auto-dispatch failed", { cause })),
      );
    noteRoundTime(room.id, now);
    yield* writeRoundObservation(room, agent.key, room.threadId, row.id, "host-auto");
  });

  /**
   * t34 server-side support for the web Retry action: a failed task retried from the UI
   * becomes a proposed task with `retryOf`. Dispatch it once through the existing headless
   * dispatch path so the user's recovery works even if the moderator model is still broken.
   */
  const sweepRetryableTasks = Effect.fn("HqModeratorReactor.sweepRetryableTasks")(function* () {
    const registry = yield* readRegistry;
    if (registry === null) return;
    const candidates = (registry.tasks ?? []).filter(
      (task) => task.status === "proposed" && task.retryOf !== undefined,
    );
    if (candidates.length === 0) return;
    for (const task of candidates) {
      const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
      if (room === undefined) continue;
      if (room.kind === "group") {
        const moderatorKey = moderatorKeyForRoom(registry, room);
        if (moderatorKey === undefined && !hqModeratorHostAutoDispatchEnabled()) continue;
      }
      const agent = registry.agents.find((candidate) => candidate.key === task.agentKey);
      if (agent === undefined || agent.admission === "pending") continue;
      if (!markRetryTaskId(task.id)) continue;
      const projectId = yield* roomProjectId(room.threadId);
      if (projectId === undefined) continue;
      const prompt = withHqStandingRules(`Retry of ${task.retryOf}: ${task.title}`);
      yield* hqDispatch
        .dispatchTask({ registry, task, agent, prompt, projectId })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("hq moderator retry task dispatch failed", { cause }),
          ),
        );
    }
  });

  /**
   * KD8: one pending coordination obligation per forwarded moderator round,
   * keyed by trigger id. The deadline slides on any seat progress, and fires
   * one fallback card when it lapses or the seat run fails outright.
   */
  interface WatchdogArm {
    readonly roomId: string;
    readonly seatThreadId: string;
    readonly moderatorKey: string;
    readonly triggerId: string;
    readonly armedAtMs: number;
    /** Sliding deadline in milliseconds; any seat event pushes it out. */
    deadlineMs: number;
    /** Current retry attempt (0 = initial round). */
    readonly attempt: number;
    /** Key of the bounded recovery context for this round. */
    readonly contextKey: string;
  }
  const watchdogArms = new Map<string, WatchdogArm>();

  const armWatchdog = (
    registry: HqRegistry,
    room: HqGroupRoom,
    moderatorKey: string,
    seatThreadId: ThreadId,
    triggerId: string,
    now: number,
    attempt = 0,
  ): void => {
    watchdogArms.set(triggerId, {
      roomId: room.id,
      seatThreadId: String(seatThreadId),
      moderatorKey,
      triggerId,
      armedAtMs: now,
      deadlineMs: now + watchdogThresholdMs(registry),
      attempt,
      contextKey: contextKeyFor(room.id, triggerId),
    });
  };

  /**
   * Post the moderator-stuck fallback card once and forget the arm. The pure
   * rule (moderator.ts) computes the record; this only persists it, and a
   * persist failure degrades to a log line so the watchdog loop never dies.
   */
  const fireWatchdogFallback = Effect.fn("HqModeratorReactor.fireWatchdogFallback")(function* (
    arm: WatchdogArm,
    now: number,
    reason: "timeout" | "failed",
  ) {
    watchdogArms.delete(arm.triggerId);
    const registry = yield* readRegistry;
    if (registry === null) return;
    const room = registry.rooms.find((candidate) => candidate.id === arm.roomId);
    if (room === undefined || room.kind !== "group") return;
    const moderated = runModerator(
      registry,
      {
        roomId: room.id,
        event: "moderator-stuck",
        moderatorKey: arm.moderatorKey,
        stuckMs: Math.max(0, now - arm.armedAtMs),
        reason,
      },
      now,
      { recordId: `mod-stuck:${arm.triggerId}` },
    );
    if (moderated.records.length === 0) return;
    yield* persistRegistryChange(() =>
      Effect.succeed({
        persist: true,
        registry: moderated.registry,
        roomId: room.id,
        rows: [],
        finish: () => Effect.void,
      }),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.catchCause((cause) =>
        Effect.logWarning("hq moderator watchdog fallback failed", { cause }),
      ),
      Effect.asVoid,
    );
  });

  /**
   * KD8 consumption: a seat event either settles the pending obligations or is
   * live progress that slides their deadlines out. A failed seat run fires the
   * fallback immediately; a completed one settles every obligation armed on it.
   */
  const processWatchdogEvent = Effect.fn("HqModeratorReactor.processWatchdogEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    const armed = [...watchdogArms.values()].filter(
      (candidate) => candidate.seatThreadId === String(event.threadId),
    );
    if (armed.length === 0) return;
    const now = yield* clock.currentTimeMillis;
    if (event.type === "run.updated" && event.payload.status === "failed") {
      // An explicit driver failure never waits out the deadline: retry with bounded
      // backoff first, then escalate once the retries are exhausted.
      const runId = String(event.payload.id);
      for (const arm of armed) {
        watchdogArms.delete(arm.triggerId);
        const context = retryContexts.get(arm.contextKey);
        if (context === undefined || context.failedRunIds.has(runId)) {
          yield* fireWatchdogFallback(arm, now, "failed");
          continue;
        }
        context.failedRunIds.add(runId);
        yield* onRoundFailed(context, "the moderator model turn failed", now);
      }
      return;
    }
    if (event.type === "run.updated" && event.payload.status === "completed") {
      for (const arm of armed) {
        watchdogArms.delete(arm.triggerId);
        retryContexts.delete(arm.contextKey);
      }
      return;
    }
    const registry = yield* readRegistry;
    if (registry === null) return;
    const threshold = watchdogThresholdMs(registry);
    for (const arm of armed) arm.deadlineMs = now + threshold;
  });

  const sweepWatchdog = Effect.fn("HqModeratorReactor.sweepWatchdog")(function* () {
    if (watchdogArms.size === 0) return;
    const now = yield* clock.currentTimeMillis;
    const expired = [...watchdogArms.values()].filter((arm) => arm.deadlineMs <= now);
    for (const arm of expired) {
      retryContexts.delete(arm.contextKey);
      yield* fireWatchdogFallback(arm, now, "timeout");
    }
  });

  const watchdogLoop = Effect.forever(
    Effect.flatMap(clock.sleep(HQ_WATCHDOG_TICK), () =>
      Effect.all(
        [
          sweepWatchdog().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq moderator watchdog sweep failed", { cause }),
            ),
          ),
          sweepRetryableTasks().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq moderator retry task sweep failed", { cause }),
            ),
          ),
        ],
        { discard: true },
      ),
    ),
  );

  const provisionSeat = Effect.fn("HqModeratorReactor.provisionSeat")(function* (
    room: HqGroupRoom,
    moderator: HqAgentSetting,
    seatThreadId: ThreadId,
    commandId: CommandId,
    projectId: ProjectId,
  ) {
    if (yield* threads.hasReceipt(commandId)) {
      return seatThreadId;
    }
    const live = yield* providers.getProviders;
    const resolution = resolveDispatchTarget(
      moderator,
      live.filter(isSeatHealthy).map(toDispatchInstance),
      { roomId: room.id },
    );
    if (!resolution.ok) {
      return yield* Effect.fail(`no dispatch target: ${resolution.message}`);
    }
    yield* threads
      .dispatch({
        type: "thread.create",
        createdBy: "system",
        creationSource: "server",
        commandId,
        threadId: seatThreadId,
        projectId,
        title: `HQ moderator seat: ${moderator.name}`,
        modelSelection: resolution.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      } as ServerCommand)
      .pipe(Effect.mapError((error) => `seat thread.create failed: ${errorMessage(error)}`));
    const now = yield* clock.currentTimeMillis;
    yield* persistRegistryChange((fresh) =>
      Effect.succeed({
        persist: true,
        registry: {
          ...fresh,
          agents: fresh.agents.map((agent) =>
            agent.key === moderator.key ? { ...agent, seatThreadId } : agent,
          ),
        },
        roomId: room.id,
        rows: [
          {
            id: `hq-mod-seat:${room.id}:${now}`,
            roomId: room.id,
            authorKey: moderator.key,
            kind: "activity",
            body: `Moderator seat provisioned (thread ${seatThreadId}).`,
            mentions: [],
            createdAt: now,
            delivery: "sent",
            attention: false,
          },
        ],
        finish: () => Effect.void,
      }),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.mapError((error) => `seat rebind failed: ${errorMessage(error)}`),
    );
    return seatThreadId;
  });

  /** Resolve the live seat thread: reuse a healthy seat, revive a dead one, or build. */
  const resolveSeat = Effect.fn("HqModeratorReactor.resolveSeat")(function* (
    registry: HqRegistry,
    room: HqGroupRoom,
    moderator: HqAgentSetting,
    projectId: ProjectId,
  ) {
    const provisioned = moderator.seatThreadId;
    if (provisioned !== HQ_UNPROVISIONED_SEAT_THREAD_ID) {
      const shell = yield* seatThreadShell(provisioned);
      if (shell !== undefined && shell.archivedAt === null && shell.deletedAt === null) {
        return provisioned;
      }
      return yield* provisionSeat(
        room,
        moderator,
        reviveThreadIdFor(moderator.key, provisioned),
        reviveCommandIdFor(moderator.key, provisioned),
        projectId,
      );
    }
    return yield* provisionSeat(
      room,
      moderator,
      seatThreadIdFor(moderator.key),
      seatCommandIdFor(moderator.key),
      projectId,
    );
  });

  const bodySlice = (body: string): string =>
    body.length > PROMPT_BODY_SLICE ? `${body.slice(0, PROMPT_BODY_SLICE)}…` : body;

  const taskBoardLines = (tasks: ReadonlyArray<HqTaskSetting>): string[] => {
    const active = tasks.filter((task) => !isTerminalStatus(task.status));
    const shownActive = active.slice(0, PROMPT_ACTIVE_TASKS);
    const hiddenActive = active.length - shownActive.length;
    const terminal = tasks.filter((task) => isTerminalStatus(task.status));
    const lines: string[] = [];
    for (const task of shownActive) {
      const deps = task.dependsOn === undefined ? "" : ` (dependsOn: ${task.dependsOn.join(", ")})`;
      lines.push(`- ${task.status} ${task.id}: ${task.title}${deps}`);
    }
    if (hiddenActive > 0) {
      lines.push(`(+${hiddenActive} active tasks hidden)`);
    }
    for (const task of terminal.slice(-PROMPT_TERMINAL_TASKS)) {
      lines.push(`- ${task.status} ${task.id}: ${task.title}`);
    }
    return lines.length > 0 ? lines : ["(no tasks yet)"];
  };

  /** The scoped round prompt (AC-06): goal, bounded ledger, board, cards, trigger. */
  const buildScopedPrompt = (
    room: HqGroupRoom,
    moderator: HqAgentSetting,
    registry: HqRegistry,
    row: HqMessageSetting,
    trigger: GroupTrigger,
  ): string => {
    const ledger = (registry.messages ?? [])
      .filter((message) => message.roomId === room.id)
      .slice(-PROMPT_LEDGER_ROWS)
      .map((message) => `- ${message.authorKey} (${message.kind}): ${bodySlice(message.body)}`);
    const capabilityCards = room.memberKeys.map((memberKey) => {
      const agent = registry.agents.find((candidate) => candidate.key === memberKey);
      if (agent === undefined) return `- ${memberKey}: (unknown contact)`;
      const tags = agent.capabilityTags?.join(", ") ?? "default capabilities";
      return `- ${agent.name} (${agent.key}, model ${agent.model}): ${tags}`;
    });
    const triggerLines = [`Kind: ${trigger.kind}`, `Author: ${row.authorKey}`];
    if (trigger.kind === "steering") {
      triggerLines.push(`Steering target: ${bodySlice(trigger.target.body)}`);
    }
    triggerLines.push(`Message: ${bodySlice(row.body)}`);
    const scoped = [
      `You are "${moderator.name}", the moderator of the HQ group room "${room.name}".`,
      "",
      "## Room goal",
      `The room owner is ${room.ownerKey ?? "the user"}; the user is the final audience.`,
      "",
      "## Recent ledger (bounded)",
      ...(ledger.length > 0 ? ledger : ["(empty)"]),
      "",
      "## Task board",
      ...taskBoardLines(registry.tasks ?? []),
      "",
      "## Capability cards",
      ...capabilityCards,
      "",
      "## Trigger",
      ...triggerLines,
      "",
      "Act on this trigger with your HQ tools: t3_hq_post to reply into the room,",
      "t3_hq_task_create to decompose work, t3_hq_dispatch to run a task. Keep replies",
      "short; raise an attention row only when a human decision is needed.",
    ].join("\n");
    return withHqStandingRules(scoped);
  };

  const buildDirectPrompt = (room: HqDirectRoom, row: HqMessageSetting): string =>
    withHqStandingRules(
      [
        "## User request",
        bodySlice(row.body),
        "",
        "Work on this request directly. Reply into the direct room with t3_hq_post when",
        "you have news; keep replies short.",
      ].join("\n"),
    );

  const buildSynthesisPrompt = (
    room: HqGroupRoom,
    moderator: HqAgentSetting,
    parent: HqTaskSetting,
    batch: ReadonlyArray<HqTaskSetting>,
    complete: boolean,
  ): string => {
    const lines = batch.map(
      (task) =>
        `- ${task.status} ${task.id}: ${task.title}${
          task.resultRef === undefined ? "" : ` (result: ${task.resultRef})`
        }`,
    );
    const text = [
      `You are "${moderator.name}", the moderator of the HQ group room "${room.name}".`,
      "",
      complete ? "## Batch synthesis" : "## Batch progress",
      `Task ${parent.id} "${parent.title}" batch:`,
      ...lines,
      "",
      complete
        ? 'Post the synthesis card into this room with t3_hq_post: kind "result", one line per subtask with its conclusion and the contact that ran it (signature), then your overall conclusion for the user.'
        : "Post a short progress note into this room with t3_hq_post when it helps the user; wait for the remaining work otherwise.",
    ].join("\n");
    return withHqStandingRules(text);
  };

  const dispatchRound = Effect.fn("HqModeratorReactor.dispatchRound")(function* (
    roomId: string,
    triggerId: string,
    seatThreadId: ThreadId,
    text: string,
    dispatchMode: "start_immediately" | "queue_after_active",
    attempt = 0,
  ) {
    const attemptSuffix = attempt === 0 ? "" : `:retry-${attempt}`;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        createdBy: "system",
        creationSource: "server",
        commandId: roundCommandIdFor(roomId, `${triggerId}${attemptSuffix}`),
        threadId: seatThreadId,
        messageId: roundMessageIdFor(roomId, `${triggerId}${attemptSuffix}`),
        text,
        attachments: [],
        dispatchMode: { type: dispatchMode },
      } as ServerCommand)
      .pipe(Effect.mapError((error) => `round dispatch failed: ${errorMessage(error)}`));
  });

  /**
   * R2 bookkeeping: an observation row per round, written with the moderator contact
   * as author (the observation append only accepts user or known-agent authors).
   * The row replays over the bus but starts with the mirror prefix, so it re-triggers
   * nothing; its deterministic id makes round dedupe survive restarts.
   */
  const writeRoundObservation = (
    room: HqRoomSetting,
    authorKey: string,
    observedThreadId: ThreadId,
    triggerId: string,
    kind: string,
    batchKey?: string,
  ) =>
    Effect.flatMap(clock.currentTimeMillis, (now) =>
      persistRegistryChange((fresh) =>
        Effect.succeed({
          persist: true,
          registry: hqRegistryAppendObservation(fresh, {
            id: `hq-mod-round-obs:${triggerId}`,
            threadId: String(observedThreadId),
            authorKey,
            summary:
              `hq-mod-round:${room.id}:${kind}:${triggerId}` +
              (batchKey === undefined ? "" : ` batch=${batchKey}`),
            ts: now,
          }),
          roomId: room.id,
          rows: [],
          finish: () => Effect.void,
        }),
      ).pipe(
        Effect.provideService(Settings.ServerSettingsService, settings),
        Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.catchCause((cause) =>
          Effect.logWarning("hq moderator round bookkeeping failed", { cause }),
        ),
        Effect.asVoid,
      ),
    );

  /** R2: a round observation with this trigger id already exists — never re-run it. */
  const hasRoundObservation = (registry: HqRegistry, triggerId: string): boolean =>
    registry.observations.some((observation) => observation.id === `hq-mod-round-obs:${triggerId}`);

  const countBatchRounds = (registry: HqRegistry, batchKey: string): number =>
    registry.observations.filter((observation) =>
      observation.summary.endsWith(` batch=${batchKey}`),
    ).length;

  const countRoomRoundsSince = (registry: HqRegistry, roomId: string, sinceMs: number): number =>
    registry.observations.filter(
      (observation) =>
        observation.ts >= sinceMs && observation.summary.startsWith(`hq-mod-round:${roomId}:`),
    ).length;

  const floodWindowFull = (roomId: string, now: number): boolean =>
    hqModeratorRoundsInWindow(roomRoundTimes.get(roomId) ?? [], now, HQ_MODERATOR_WINDOW_MS) >=
    HQ_MODERATOR_ROUNDS_PER_WINDOW;

  const noteRoundTime = (roomId: string, now: number): void => {
    const recent = roomRoundTimes.get(roomId) ?? [];
    recent.push(now);
    roomRoundTimes.set(
      roomId,
      recent.filter((ts) => ts > now - 10 * HQ_MODERATOR_WINDOW_MS),
    );
  };

  /** R2: rolling-hour budget; exhaustion is surfaced once as an attention incident. */
  const hourlyBudgetExhausted = Effect.fn("HqModeratorReactor.hourlyBudgetExhausted")(function* (
    registry: HqRegistry,
    room: HqRoomSetting,
    moderatorKey: string,
    now: number,
  ) {
    const count = countRoomRoundsSince(registry, room.id, now - HOUR_MS);
    if (count < HQ_MODERATOR_HOURLY_ROUND_BUDGET) return false;
    if (!hourlyBudgetRaised.has(room.id)) {
      hourlyBudgetRaised.add(room.id);
      yield* recordIncident(
        room,
        moderatorKey,
        `budget:${Math.floor(now / HOUR_MS)}`,
        `HQ moderator hourly round budget (${HQ_MODERATOR_HOURLY_ROUND_BUDGET}) exhausted; ` +
          "moderator automation pauses for this room until the window slides.",
      );
    } else {
      yield* Effect.logDebug(
        `hq moderator round dropped: room ${room.id} exhausted its hourly budget`,
      );
    }
    return true;
  });

  /** One group-room round: guards, seat resolution, scoped prompt, dispatch, bookkeeping. */
  const runTriggerRound = Effect.fn("HqModeratorReactor.runTriggerRound")(function* (
    registry: HqRegistry,
    room: HqGroupRoom,
    moderator: HqAgentSetting,
    moderatorKey: string,
    row: HqMessageSetting,
    trigger: GroupTrigger,
    now: number,
  ) {
    if (hasRoundObservation(registry, row.id)) return;
    if (floodWindowFull(room.id, now)) {
      yield* Effect.logDebug(`hq moderator round dropped: room ${room.id} hit the flood window`);
      return;
    }
    if (yield* hourlyBudgetExhausted(registry, room, moderatorKey, now)) return;
    const projectId = yield* roomProjectId(room.threadId);
    if (projectId === undefined) {
      yield* Effect.logWarning(`hq moderator round skipped: room ${room.id} has no project`);
      return;
    }
    const seatOutcome = yield* Effect.result(resolveSeat(registry, room, moderator, projectId));
    if (seatOutcome._tag === "Failure") {
      yield* recordIncident(
        room,
        moderatorKey,
        row.id,
        `Agentic moderator seat could not be provisioned: ${errorMessage(seatOutcome.failure)}`,
      );
      return;
    }
    const seatThreadId = seatOutcome.success;
    const busy = yield* seatRoundInFlight(seatThreadId);
    if (busy) {
      yield* Effect.logDebug(`hq moderator round dropped: seat ${seatThreadId} is busy`);
      return;
    }
    const text = buildScopedPrompt(room, moderator, registry, row, trigger);
    const context = rememberContext({
      roomId: room.id,
      triggerId: row.id,
      seatThreadId,
      moderatorKey,
      text,
      kind: trigger.kind,
      attempts: 0,
      failedRunIds: new Set<string>(),
    });
    const roundOutcome = yield* Effect.result(
      dispatchRound(room.id, row.id, seatThreadId, text, "start_immediately", 0),
    );
    if (roundOutcome._tag === "Failure") {
      yield* onRoundFailed(
        context,
        `Agentic moderator round failed: ${errorMessage(roundOutcome.failure)}`,
        now,
      );
      return;
    }
    noteRoundTime(room.id, now);
    yield* writeRoundObservation(room, moderator.key, seatThreadId, row.id, trigger.kind);
    // KD8: the obligation is pending from the moment the round is forwarded.
    armWatchdog(registry, room, moderatorKey, seatThreadId, row.id, now);
  });

  /** AC-24: a user row in a direct room becomes a system-dispatched task immediately. */
  const handleDirectRow = Effect.fn("HqModeratorReactor.handleDirectRow")(function* (
    registry: HqRegistry,
    room: HqDirectRoom,
    row: HqMessageSetting,
    now: number,
  ) {
    if (hasRoundObservation(registry, row.id)) return;
    if (floodWindowFull(room.id, now)) {
      yield* Effect.logDebug(`hq moderator dispatch dropped: room ${room.id} hit the flood window`);
      return;
    }
    if (yield* hourlyBudgetExhausted(registry, room, room.agentKey, now)) return;
    const agent = registry.agents.find((candidate) => candidate.key === room.agentKey);
    if (agent === undefined || agent.admission === "pending") {
      yield* Effect.logDebug(`hq direct dispatch skipped: contact ${room.agentKey} unavailable`);
      return;
    }
    const projectId = yield* roomProjectId(room.threadId);
    if (projectId === undefined) {
      yield* Effect.logWarning(`hq direct dispatch skipped: room ${room.id} has no project`);
      return;
    }
    const taskId = `task-hq-direct-${room.id}-${row.id}`;
    const existing = (registry.tasks ?? []).find((task) => task.id === taskId);
    if (existing !== undefined && existing.status !== "proposed") return;
    const task: HqTaskSetting = existing ?? {
      id: taskId,
      title:
        row.body.slice(0, 80).trim() === ""
          ? `Direct request ${room.id}`
          : row.body.slice(0, 80).trim(),
      roomId: room.id,
      agentKey: room.agentKey,
      status: "proposed",
      createdBy: "system",
      dispatchOrigin: "system",
    };
    if (existing === undefined) {
      const persistOutcome = yield* Effect.result(
        persistRegistryChange((fresh) =>
          Effect.succeed({
            persist: true,
            registry: hqRegistryUpsertTask(fresh, task, now),
            roomId: room.id,
            rows: [],
            finish: () => Effect.void,
          }),
        ).pipe(
          Effect.provideService(Settings.ServerSettingsService, settings),
          Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
          Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        ),
      );
      if (persistOutcome._tag === "Failure") {
        yield* recordIncident(
          room,
          room.agentKey,
          row.id,
          `AC-24 direct dispatch failed to persist the task: ${errorMessage(persistOutcome.failure)}`,
        );
        return;
      }
    }
    const dispatchOutcome = yield* Effect.result(
      hqDispatch.dispatchTask({
        registry,
        task,
        agent,
        prompt: buildDirectPrompt(room, row),
        projectId,
      }),
    );
    if (dispatchOutcome._tag === "Failure") {
      yield* recordIncident(
        room,
        room.agentKey,
        row.id,
        `AC-24 direct dispatch failed: ${errorMessage(dispatchOutcome.failure)}`,
      );
      return;
    }
    noteRoundTime(room.id, now);
    yield* writeRoundObservation(
      room,
      room.agentKey,
      dispatchOutcome.success.childThreadId,
      row.id,
      "direct",
    );
  });

  /** Filter one write-event row and route it to its room kind's handler. */
  const handleRowEvent = Effect.fnUntraced(function* (event: HqRegistryWriteEvent) {
    if (event.type !== "message") return;
    const row = event.row;
    if (!markSeenRow(row.id)) return;
    const registry = yield* readRegistry;
    if (registry === null) return;
    if (!isTriggerableRow(row)) return;
    const room = registry.rooms.find((candidate) => candidate.id === row.roomId);
    if (room === undefined) return;
    const now = yield* clock.currentTimeMillis;
    if (room.kind === "direct") {
      if (row.authorKey !== "user") return;
      // A reply steers the running child through the bridge; only a fresh row dispatches (AC-24).
      if (row.replyToId !== undefined) return;
      yield* handleDirectRow(registry, room, row, now);
      return;
    }
    const moderatorKey = moderatorKeyForRoom(registry, room);
    if (moderatorKey === undefined) {
      // t35: the host moderates this room; never auto-dispatch by default.
      if (row.authorKey === "user" && row.kind === "task") {
        if (hqModeratorHostAutoDispatchEnabled()) {
          yield* handleHostAutoDispatch(registry, room, row, now);
        } else if (
          !(registry.tasks ?? []).some(
            (task) => task.roomId === room.id && task.status !== "cancelled",
          )
        ) {
          yield* emitHostRoomReminder(
            room,
            row.id,
            "received a task request but no task was created",
          );
        }
      }
      return;
    }
    const moderator = registry.agents.find((agent) => agent.key === moderatorKey);
    if (moderator === undefined || moderator.admission === "pending") return;
    if (row.authorKey === moderatorKey) return;
    const trigger = classifyGroupTrigger(registry, moderatorKey, row);
    if (trigger === null) return;
    yield* runTriggerRound(registry, room, moderator, moderatorKey, row, trigger, now);
  });

  /** Terminal run events wake one synthesis round for the owning task batch. */
  const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    yield* processWatchdogEvent(event);
    if (event.type !== "run.updated") return;
    const run = event.payload;
    if (run.status !== "completed" && run.status !== "failed") return;
    markTerminalRun(String(event.threadId));
    const registry = yield* readRegistry;
    if (registry === null) return;
    const hostRoom = registry.rooms.find(
      (candidate): candidate is HqGroupRoom =>
        candidate.kind === "group" &&
        candidate.threadId === event.threadId &&
        moderatorKeyForRoom(registry, candidate) === undefined,
    );
    if (hostRoom !== undefined) {
      // t35: the room thread ended or failed with a human moderator; no synthesis round.
      const hasTask = (registry.tasks ?? []).some(
        (task) => task.roomId === hostRoom.id && task.status !== "cancelled",
      );
      if (run.status === "failed" || !hasTask) {
        yield* emitHostRoomReminder(
          hostRoom,
          `run:${run.id}`,
          run.status === "failed" ? "failed" : "ended without creating a task",
        );
      }
      return;
    }
    const task = (registry.tasks ?? []).find(
      (candidate) => candidate.providerRef === String(event.threadId),
    );
    if (task === undefined) return;
    const { parent } = batchForTask(registry, task);
    const room = registry.rooms.find((candidate) => candidate.id === parent.roomId);
    if (room === undefined || room.kind !== "group") return;
    const moderatorKey = moderatorKeyForRoom(registry, room);
    if (moderatorKey === undefined) return;
    const moderator = registry.agents.find((agent) => agent.key === moderatorKey);
    if (moderator === undefined || moderator.admission === "pending") return;
    const triggerId = `run:${run.id}`;
    if (hasRoundObservation(registry, triggerId)) return;
    const now = yield* clock.currentTimeMillis;
    if (floodWindowFull(room.id, now)) {
      yield* Effect.logDebug(`hq synthesis dropped: room ${room.id} hit the flood window`);
      return;
    }
    if (yield* hourlyBudgetExhausted(registry, room, moderatorKey, now)) return;
    const projectId = yield* roomProjectId(room.threadId);
    if (projectId === undefined) {
      yield* Effect.logWarning(`hq synthesis skipped: room ${room.id} has no project`);
      return;
    }
    const seatOutcome = yield* Effect.result(resolveSeat(registry, room, moderator, projectId));
    if (seatOutcome._tag === "Failure") {
      yield* recordIncident(
        room,
        moderatorKey,
        triggerId,
        `Agentic moderator seat could not be provisioned: ${errorMessage(seatOutcome.failure)}`,
      );
      return;
    }
    const seatThreadId = seatOutcome.success;
    // Consumption-time re-evaluation (MAJOR-1): the bridge may have finished writes
    // after the snapshot above, so re-read the store right before dispatch and
    // recompute completeness, dedupe and the cap from the freshest registry.
    const fresh = yield* readRegistry;
    if (fresh === null) return;
    const freshTask = (fresh.tasks ?? []).find(
      (candidate) => candidate.providerRef === task.providerRef,
    );
    if (freshTask === undefined) return;
    const { parent: freshParent, batch: freshBatch } = batchForTask(fresh, freshTask);
    const complete = batchComplete(freshBatch);
    if (hasRoundObservation(fresh, triggerId)) return;
    if (countBatchRounds(fresh, freshParent.id) >= HQ_MAX_ROUNDS_PER_BATCH) {
      yield* Effect.logDebug(`hq synthesis dropped: batch ${freshParent.id} hit the round cap`);
      return;
    }
    // A busy seat queues the round (queue_after_active) instead of dropping it; the
    // engine parks the message until the active run settles, so no synthesis wake
    // is lost. Consuming the queued run is the engine's contract.
    const text = buildSynthesisPrompt(room, moderator, freshParent, freshBatch, complete);
    const context = rememberContext({
      roomId: room.id,
      triggerId,
      seatThreadId,
      moderatorKey,
      text,
      kind: "synthesis",
      batchKey: freshParent.id,
      attempts: 0,
      failedRunIds: new Set<string>(),
    });
    const roundOutcome = yield* Effect.result(
      dispatchRound(room.id, triggerId, seatThreadId, text, "queue_after_active", 0),
    );
    if (roundOutcome._tag === "Failure") {
      yield* onRoundFailed(
        context,
        `Agentic moderator synthesis round failed: ${errorMessage(roundOutcome.failure)}`,
        now,
      );
      return;
    }
    noteRoundTime(room.id, now);
    yield* writeRoundObservation(
      room,
      moderator.key,
      seatThreadId,
      triggerId,
      "synthesis",
      freshParent.id,
    );
    armWatchdog(fresh, room, moderatorKey, seatThreadId, triggerId, now);
  });

  const shape: HqModeratorReactorShape = {
    start: Effect.fn("HqModeratorReactor.start")(function* () {
      yield* forkParked(
        Stream.runForEach(events.subscribe, (event) =>
          handleRowEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq moderator reactor row failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("hq moderator reactor row stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleDomainEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq moderator reactor domain event failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("hq moderator reactor domain stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(watchdogLoop);
    }),
  };
  return shape satisfies HqModeratorReactorShape;
});

export const layer = Layer.effect(HqModeratorReactor, make);
