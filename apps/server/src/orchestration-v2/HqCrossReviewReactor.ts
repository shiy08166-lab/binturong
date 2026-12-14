import {
  hqRegistrySetTaskStatus,
  hqRegistryUpsertTask,
  OrchestratorMcpFailure,
  ThreadId,
  type HqAgentSetting,
  type HqRegistry,
  type HqTaskSetting,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { resolveDispatchTarget, type HqDispatchInstance } from "../mcp/toolkits/hq/capabilities.ts";
import {
  hqApplyCrossReviewVerdict,
  hqCloseCrossReviewStep,
  hqCrossReviewBaseBranch,
  hqCrossReviewDispatch,
  hqCrossReviewItems,
  hqParseCrossReviewVerdict,
  hqPlanCrossReviewStep,
  hqRefuseCrossReviewStep,
  type HqCrossReviewItem,
} from "../mcp/toolkits/hq/crossReview.ts";
import * as HqDispatch from "../mcp/toolkits/hq/dispatch.ts";
import {
  invalidRequest,
  persistRegistryChange,
  type HqRegistryChange,
} from "../mcp/toolkits/hq/registryWrite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * Cross-review reactor (t31): every tick it asks crossReview.ts what the registry owes each open
 * pipeline and does it. The reactor keeps no state of its own; every edit is decided on the registry
 * inside the locked write path, and a dispatch happens only after that write is durable.
 */

/** How often the registry is scanned; a step is never more than this much late. */
const HQ_CROSS_REVIEW_TICK = Duration.seconds(10);

/** A task that finished this long before the reactor started belongs to an earlier session. */
const HQ_CROSS_REVIEW_GRACE = Duration.seconds(60);

export interface HqCrossReviewReactorShape {
  /** Forks the loop into the current scope; it runs as soon as the server is activated. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class HqCrossReviewReactor extends Context.Service<
  HqCrossReviewReactor,
  HqCrossReviewReactorShape
>()("t3/orchestration-v2/HqCrossReviewReactor") {}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface ProjectionSlice {
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly streaming: boolean;
    readonly text: string;
  }>;
}

/** The reviewer's reply: the last complete assistant message of its child thread. */
const lastAssistantText = (projection: ProjectionSlice | undefined): string => {
  if (projection === undefined) return "";
  for (const message of projection.messages.toReversed()) {
    if (message.role === "assistant" && !message.streaming && message.text.trim() !== "") {
      return message.text;
    }
  }
  return "";
};

type ScheduleItem = Extract<HqCrossReviewItem, { type: "schedule" }>;
type VerdictItem = Extract<HqCrossReviewItem, { type: "verdict" }>;
type FailedItem = Extract<HqCrossReviewItem, { type: "failed" }>;
type ResumeItem = Extract<HqCrossReviewItem, { type: "resume" }>;

/** Whether `live` is the item a sweep planned, as the registry inside the lock now tells it. */
const isSameItem = <Item extends HqCrossReviewItem>(
  live: HqCrossReviewItem | undefined,
  planned: Item,
): live is Item => {
  if (live === undefined || live.type !== planned.type || live.task.id !== planned.task.id) {
    return false;
  }
  if (planned.type === "resume" || planned.type === "failed") {
    return (live.type === "resume" || live.type === "failed") && live.step.id === planned.step.id;
  }
  if (planned.type === "verdict") {
    return live.type === "verdict" && live.reviewTask.id === planned.reviewTask.id;
  }
  return true;
};

/** Mirrors the health pre-filter of dispatch.ts closely enough to predict a refusal. */
const isDispatchable = (provider: ServerProvider): boolean =>
  provider.installed &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  provider.auth.status !== "unauthenticated";

const toDispatchInstance = (provider: ServerProvider): HqDispatchInstance => ({
  instanceId: provider.instanceId,
  driver: provider.driver,
  enabled: provider.enabled,
  models: provider.models,
});

/** A step that a write made durable and that now has to be handed to a child run. */
interface StepToDispatch {
  readonly registry: HqRegistry;
  readonly step: HqTaskSetting;
}

/** What every locked write of this reactor hands back to the code that runs after the lock. */
type WriteResult = StepToDispatch | undefined;

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const hqDispatch = yield* HqDispatch.HqDispatchService;
  const since = (yield* clock.currentTimeMillis) - Duration.toMillis(HQ_CROSS_REVIEW_GRACE);

  /** Registry snapshot or null when the settings store fails; null skips the tick. */
  const readRegistry: Effect.Effect<HqRegistry | null, never, never> = settings.getSettings.pipe(
    // The store's own effects ask for their service tag; the loop runs outside that context.
    Effect.provideService(Settings.ServerSettingsService, settings),
    Effect.map((stored) => stored.hqRegistry as HqRegistry | null),
    Effect.orElseSucceed(() => null),
  );

  /** One locked read-modify-write; the plan is decided on the registry inside the lock. */
  const write = (
    plan: (fresh: HqRegistry, now: number) => HqRegistryChange<WriteResult>,
  ): Effect.Effect<WriteResult, OrchestratorMcpFailure> =>
    persistRegistryChange((fresh) =>
      clock.currentTimeMillis.pipe(Effect.map((now) => plan(fresh, now))),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );

  // registryWrite runs `finish` for every change, persisted or not, inside the lock: a finish
  // that never returns would hold the HQ registry lock forever.
  const untouched = (registry: HqRegistry): HqRegistryChange<WriteResult> => ({
    persist: false,
    registry,
    roomId: "",
    rows: [],
    finish: () => Effect.undefined,
  });

  /** The item a sweep planned, as the registry inside the lock now tells it; nothing when it is no longer due. */
  const rederive = <Item extends HqCrossReviewItem>(
    fresh: HqRegistry,
    planned: Item,
  ): Item | undefined =>
    hqCrossReviewItems(fresh, since).find((item): item is Item => isSameItem(item, planned));

  /** The project a room's thread belongs to; undefined when the room has no project. */
  const roomProjectId = (
    registry: HqRegistry,
    roomId: string,
  ): Effect.Effect<ProjectId | undefined, never, never> => {
    const room = registry.rooms.find((candidate) => candidate.id === roomId);
    if (room === undefined) return Effect.undefined;
    return threads.getThreadProjection(room.threadId).pipe(
      Effect.map((projection) => projection.thread.projectId as ProjectId | undefined),
      Effect.orElseSucceed(() => undefined),
    );
  };

  /** The implementation task a pipeline step belongs to. */
  const implementationOf = (registry: HqRegistry, step: HqTaskSetting): HqTaskSetting | undefined =>
    registry.tasks.find(
      (candidate) => candidate.id === (step.kind === "review" ? step.reviewOf : step.fixFor),
    );

  /** The dispatch target an assignee resolves to right now; the message says why not. */
  const resolutionFor = Effect.fn("HqCrossReviewReactor.resolutionFor")(function* (
    agent: HqAgentSetting,
    roomId: string,
  ) {
    const live = yield* providers.getProviders;
    const resolution = resolveDispatchTarget(
      agent,
      live.filter(isDispatchable).map(toDispatchInstance),
      { roomId },
    );
    return resolution.ok ? { ok: true } : { ok: false, message: resolution.message };
  });

  /**
   * Move a step the registry still lists as `proposed` to `running` on a child that already
   * exists: a replayed dispatch returns that child without touching the task.
   */
  const markRunning = (input: {
    readonly stepId: string;
    readonly dispatched: HqDispatch.HqDispatchResult;
  }) =>
    write((fresh, now) => {
      const step = fresh.tasks.find((candidate) => candidate.id === input.stepId);
      if (step === undefined || step.status !== "proposed") return untouched(fresh);
      const approved = hqRegistrySetTaskStatus(fresh, step.id, "approved", { at: now });
      let next = hqRegistrySetTaskStatus(approved, step.id, "running", {
        providerRef: String(input.dispatched.childThreadId),
        at: now,
      });
      const running = next.tasks.find((candidate) => candidate.id === step.id);
      if (running !== undefined) {
        next = hqRegistryUpsertTask(
          next,
          {
            ...running,
            ...(input.dispatched.branch !== null ? { branch: input.dispatched.branch } : {}),
            ...(input.dispatched.worktreePath !== null
              ? { worktreePath: input.dispatched.worktreePath }
              : {}),
          },
          now,
        );
      }
      return {
        persist: true,
        registry: next,
        roomId: step.roomId,
        rows: [],
        finish: () => Effect.undefined,
      };
    });

  /** Dispatch a pipeline step headless; a refusal closes the pipeline instead of stalling it. */
  const dispatchStep = Effect.fn("HqCrossReviewReactor.dispatchStep")(function* (
    input: StepToDispatch,
  ) {
    const plan = hqCrossReviewDispatch(input.registry, input.step);
    const implementation = implementationOf(input.registry, input.step);
    if (plan === null || implementation === undefined) {
      return yield* invalidRequest("the task or its assignee is gone.");
    }
    const projectId = yield* roomProjectId(input.registry, implementation.roomId);
    if (projectId === undefined) return yield* invalidRequest("the room has no project.");
    const baseRef = hqCrossReviewBaseBranch(input.registry, implementation);
    const dispatched = yield* hqDispatch.dispatchTask({
      registry: input.registry,
      task: input.step,
      agent: plan.agent,
      prompt: plan.prompt,
      projectId,
      // The step's worktree grows from the newest finished work of the pipeline, so a second
      // round reviews the fix and the fixer builds on what was reviewed.
      ...(baseRef !== undefined ? { baseRef } : {}),
    });
    yield* markRunning({ stepId: input.step.id, dispatched });
  });

  /**
   * Runs after the step's own write has released the lock: the refusal is a second write, and
   * a write from inside another write's finish would wait on itself.
   */
  const dispatchAfterWrite = (result: WriteResult) =>
    result === undefined
      ? Effect.void
      : dispatchStep(result).pipe(
          Effect.catchCause((cause) =>
            write((fresh, now) => {
              const implementation = implementationOf(fresh, result.step);
              const step = fresh.tasks.find((candidate) => candidate.id === result.step.id);
              if (implementation === undefined || step === undefined) return untouched(fresh);
              const edits = hqRefuseCrossReviewStep({
                registry: fresh,
                task: implementation,
                step,
                reason: step.kind === "review" ? "review_refused" : "fix_refused",
                detail: errorMessage(Cause.squash(cause)),
                now,
              });
              return {
                persist: true,
                registry: edits.registry,
                roomId: implementation.roomId,
                rows: [edits.plan.row],
                finish: () => Effect.undefined,
              };
            }),
          ),
        );

  /** Review round: resolve the reviewer first, then create the step, then dispatch it. */
  const schedule = Effect.fn("HqCrossReviewReactor.schedule")(function* (planned: ScheduleItem) {
    let unavailable: string | undefined;
    if (planned.pick?.ok) {
      const resolution = yield* resolutionFor(planned.pick.reviewer, planned.room.id);
      if (!resolution.ok) unavailable = resolution.message;
    }
    const result = yield* write((fresh, now) => {
      const live = rederive(fresh, planned);
      const task = fresh.tasks.find((candidate) => candidate.id === planned.task.id);
      if (live === undefined || task === undefined) return untouched(fresh);
      const edits = hqPlanCrossReviewStep({
        registry: fresh,
        task,
        item: live,
        ...(unavailable !== undefined ? { unavailable } : {}),
        now,
      });
      return {
        persist: true,
        registry: edits.registry,
        roomId: task.roomId,
        rows: [edits.plan.row],
        finish: () =>
          Effect.succeed(
            edits.plan.type === "dispatch"
              ? { registry: edits.registry, step: edits.plan.step }
              : undefined,
          ),
      };
    });
    yield* dispatchAfterWrite(result);
  });

  /** A step whose creation was durable but whose dispatch never ran. */
  const resume = Effect.fn("HqCrossReviewReactor.resume")(function* (planned: ResumeItem) {
    const result = yield* write((fresh) => {
      const live = rederive(fresh, planned);
      if (live === undefined) return untouched(fresh);
      return {
        persist: false,
        registry: fresh,
        roomId: live.task.roomId,
        rows: [],
        finish: () => Effect.succeed({ registry: fresh, step: live.step }),
      };
    });
    yield* dispatchAfterWrite(result);
  });

  /** Read the finished review's reply, fold its verdict in, and send fixes back when asked. */
  const applyVerdict = Effect.fn("HqCrossReviewReactor.applyVerdict")(function* (
    snapshot: HqRegistry,
    planned: VerdictItem,
  ) {
    const providerRef = planned.reviewTask.providerRef;
    const projection = yield* providerRef === undefined
      ? Effect.undefined
      : threads
          .getThreadProjection(ThreadId.make(providerRef))
          .pipe(Effect.orElseSucceed(() => undefined));
    const parsed = hqParseCrossReviewVerdict(lastAssistantText(projection));
    // The fix goes to the implementer; when the implementer has no target the card closes
    // instead of a fix step that could never run.
    let fixUnavailable: string | undefined;
    const implementer = snapshot.agents.find((agent) => agent.key === planned.task.agentKey);
    if (parsed.verdict === "request_changes" && implementer !== undefined) {
      const resolution = yield* resolutionFor(implementer, planned.room.id);
      if (!resolution.ok) fixUnavailable = resolution.message;
    }
    const result = yield* write((fresh, now) => {
      const live = rederive(fresh, planned);
      const task = fresh.tasks.find((candidate) => candidate.id === planned.task.id);
      if (live === undefined || task === undefined) return untouched(fresh);
      const edits = hqApplyCrossReviewVerdict({
        registry: fresh,
        task,
        reviewTask: live.reviewTask,
        parsed,
        ...(fixUnavailable !== undefined ? { fixUnavailable } : {}),
        now,
      });
      return {
        persist: true,
        registry: edits.registry,
        roomId: task.roomId,
        rows: [edits.plan.row],
        finish: () =>
          Effect.succeed(
            edits.plan.type === "dispatch"
              ? { registry: edits.registry, step: edits.plan.step }
              : undefined,
          ),
      };
    });
    yield* dispatchAfterWrite(result);
  });

  /** A step that failed or was cancelled ends the pipeline with the matching reason. */
  const closeFailed = (planned: FailedItem) =>
    write((fresh, now) => {
      const live = rederive(fresh, planned);
      const task = fresh.tasks.find((candidate) => candidate.id === planned.task.id);
      if (live === undefined || task === undefined) return untouched(fresh);
      const edits = hqCloseCrossReviewStep({ registry: fresh, task, item: live, now });
      return {
        persist: true,
        registry: edits.registry,
        roomId: task.roomId,
        rows: [edits.plan.row],
        finish: () => Effect.undefined,
      };
    });

  const runItem = (
    snapshot: HqRegistry,
    item: HqCrossReviewItem,
  ): Effect.Effect<void, OrchestratorMcpFailure> =>
    item.type === "schedule"
      ? schedule(item)
      : item.type === "resume"
        ? resume(item)
        : item.type === "verdict"
          ? applyVerdict(snapshot, item)
          : closeFailed(item);

  const sweep = Effect.gen(function* () {
    const registry = yield* readRegistry;
    if (registry === null) return;
    for (const item of hqCrossReviewItems(registry, since)) {
      yield* runItem(registry, item).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`hq cross-review ${item.type} for ${item.task.id} failed`, {
            cause,
          }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("hq cross-review sweep failed", { cause })),
  );

  // Sweep first: a pipeline that moved while the server was down advances as soon as it is
  // up, not one tick later.
  const loop = Effect.forever(
    Effect.gen(function* () {
      yield* sweep;
      yield* Effect.sleep(HQ_CROSS_REVIEW_TICK);
    }),
  );

  const shape: HqCrossReviewReactorShape = {
    start: Effect.fn("HqCrossReviewReactor.start")(function* () {
      yield* forkParked(loop);
    }),
  };
  return shape satisfies HqCrossReviewReactorShape;
});

export const layer = Layer.effect(HqCrossReviewReactor, make);
