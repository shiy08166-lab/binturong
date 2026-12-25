import type { OrchestrationV2DomainEvent, OrchestrationV2Run } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { persistRegistryChange } from "../mcp/toolkits/hq/registryWrite.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  formatHqWakeResult,
  hasHqWakeReceipt,
  hqWakeReceiptRow,
  hqWakeReceiptRowId,
  hqWakeResultRow,
  lastAssistantTextFromHistory,
  parseHqWakePrompt,
} from "./HqScheduledWake.ts";

/**
 * t26 scheduled wake reactor: reuses the existing scheduledTasks subsystem for scheduling
 * and dispatch, then delivers the finished run's answer back to the HQ room named in the
 * task's wake envelope. A deterministic receipt row in the room log makes delivery
 * idempotent across repeated `run.updated` events and restarts.
 */

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

interface WakeDispatch {
  readonly taskId: string;
  readonly roomId: string;
  readonly prompt: string;
  readonly title: string;
}

export interface HqScheduledWakeReactorShape {
  /** Forks the domain-event watcher into the current scope. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class HqScheduledWakeReactor extends Context.Service<
  HqScheduledWakeReactor,
  HqScheduledWakeReactorShape
>()("t3/orchestration-v2/HqScheduledWakeReactor") {}

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const scheduledTasks = yield* ScheduledTaskService;
  const engine = yield* Orchestrator.OrchestratorV2;

  /** In-memory index from scheduled user message ids to their HQ room delivery target. */
  const dispatches = new Map<string, WakeDispatch>();
  const remember = (messageId: string, wake: WakeDispatch) => {
    dispatches.set(messageId, wake);
    if (dispatches.size > 2000) {
      const oldest = dispatches.keys().next().value;
      if (oldest !== undefined) dispatches.delete(oldest);
    }
  };

  const wakeForTask = (taskId: string) =>
    scheduledTasks.list().pipe(
      Effect.map((result) => {
        const task = result.tasks.find((candidate) => candidate.id === taskId);
        if (task === undefined) return null;
        const target = parseHqWakePrompt(task.prompt);
        if (target === null) return null;
        return {
          taskId,
          roomId: target.roomId,
          prompt: target.prompt,
          title: task.title,
        } satisfies WakeDispatch;
      }),
      Effect.orElseSucceed(() => null),
    );

  const deliver = Effect.fn("HqScheduledWakeReactor.deliver")(function* (
    wake: WakeDispatch,
    run: OrchestrationV2Run,
  ) {
    const receiptId = hqWakeReceiptRowId(wake.taskId, run.id);
    const alreadyDelivered = yield* persistRegistryChange((fresh) =>
      Effect.succeed({
        persist: false,
        registry: fresh,
        roomId: wake.roomId,
        rows: [],
        finish: () => Effect.succeed(hasHqWakeReceipt(fresh, receiptId)),
      } as const),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );
    if (alreadyDelivered) return;

    const history = yield* engine
      .getThreadHistoryPage(run.threadId, "")
      .pipe(Effect.orElseSucceed(() => null));
    const assistantText =
      history === null ? null : lastAssistantTextFromHistory(history.items, run.id);
    const text =
      assistantText ??
      (run.status === "completed"
        ? "Scheduled wake completed without a text answer."
        : `Run ${run.status}.`);
    const body = formatHqWakeResult({
      title: wake.title,
      prompt: wake.prompt,
      text,
      status: run.status,
    });
    const now = yield* clock.currentTimeMillis;
    yield* persistRegistryChange((fresh) =>
      Effect.succeed({
        persist: true,
        registry: fresh,
        roomId: wake.roomId,
        rows: [
          hqWakeResultRow({
            roomId: wake.roomId,
            body,
            createdAt: now,
            taskId: wake.taskId,
            runId: run.id,
          }),
          hqWakeReceiptRow({
            roomId: wake.roomId,
            createdAt: now,
            taskId: wake.taskId,
            runId: run.id,
            status: run.status,
          }),
        ],
        finish: () => Effect.void,
      } as const),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );
  });

  const handleDomainEvent = Effect.fn("HqScheduledWakeReactor.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type === "message.updated") {
      const message = event.payload;
      if (message.role !== "user" || message.scheduledTaskId === undefined) return;
      const wake = yield* wakeForTask(message.scheduledTaskId);
      if (wake === null) return;
      remember(message.id, wake);
      return;
    }
    if (event.type !== "run.updated") return;
    const run = event.payload;
    if (!TERMINAL_RUN_STATUSES.has(run.status)) return;
    const wake = dispatches.get(run.userMessageId);
    if (wake === undefined) return;
    yield* deliver(wake, run).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`hq scheduled wake delivery failed for ${wake.taskId}`, {
          cause,
          runId: run.id,
        }),
      ),
    );
  });

  const seed = Effect.gen(function* () {
    const result = yield* scheduledTasks.list().pipe(Effect.orElseSucceed(() => null));
    if (result === null) return;
    for (const task of result.tasks) {
      const target = parseHqWakePrompt(task.prompt);
      if (target !== null) {
        remember(`scheduled-task-message:${task.id}`, {
          taskId: task.id,
          roomId: target.roomId,
          prompt: target.prompt,
          title: task.title,
        });
      }
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("hq scheduled wake seed failed", { cause })),
  );

  const shape: HqScheduledWakeReactorShape = {
    start: Effect.fn("HqScheduledWakeReactor.start")(function* () {
      yield* forkParked(seed);
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleDomainEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq scheduled wake reactor event failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("hq scheduled wake reactor stream failed", { cause }),
          ),
        ),
      );
    }),
  };
  return shape satisfies HqScheduledWakeReactorShape;
});

export const layer = Layer.effect(HqScheduledWakeReactor, make);
