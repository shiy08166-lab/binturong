import { describe, expect, it } from "@effect/vitest";
import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  ProviderDriverKind,
  ProviderInstanceId,
  type HqAgentSetting,
  type HqRegistry,
  type HqTaskSetting,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type { Scope } from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as HqDispatch from "../mcp/toolkits/hq/dispatch.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as HqCrossReviewReactor from "./HqCrossReviewReactor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type Dispatch = HqDispatch.HqDispatchInput;
type ThreadsService = InstanceType<typeof ThreadManagementService.ThreadManagementService>;
type Reactor = HqCrossReviewReactor.HqCrossReviewReactorShape;

const T0 = 1_700_000_000_000;

const agent = (key: string, model: string): HqAgentSetting =>
  ({
    key,
    name: key.toUpperCase(),
    shortName: key,
    seatThreadId: `seat:${key}`,
    model,
    color: "#000000",
  }) as unknown as HqAgentSetting;

const codex = agent("codex", "gpt-6-astra");
const kimi = agent("kimi", "kimi-k2.6");
const sonnet = agent("sonnet", "claude-sonnet-4-5");

const registryWith = (
  tasks: ReadonlyArray<HqTaskSetting>,
  agents: ReadonlyArray<HqAgentSetting> = [codex, kimi, sonnet],
): HqRegistry =>
  ({
    agents: [...agents],
    rooms: [
      {
        id: "g1",
        kind: "group",
        name: "Ops",
        threadId: "room:g1",
        memberKeys: agents.map((candidate) => candidate.key),
        ownerKey: "codex",
        observerKeys: [],
      },
    ],
    membershipRequests: [],
    tasks: [...tasks],
    contexts: [],
    internalMessages: [],
    events: [],
    observations: [],
    messages: [],
  }) as unknown as HqRegistry;

const implTask = (overrides: Partial<HqTaskSetting> = {}): HqTaskSetting =>
  ({
    id: "impl-1",
    title: "Fix login",
    roomId: "g1",
    agentKey: "codex",
    status: "done",
    model: "gpt-6-astra",
    branch: "hq/impl-1",
    statusAt: T0 - 1_000,
    ...overrides,
  }) as HqTaskSetting;

const proposedReview = (): HqTaskSetting =>
  ({
    id: "impl-1:review:1",
    title: "Cross-review round 1: Fix login",
    roomId: "g1",
    agentKey: "kimi",
    status: "proposed",
    createdBy: "system",
    dispatchOrigin: "system",
    kind: "review",
    reviewOf: "impl-1",
    reviewRound: 1,
    statusAt: T0,
  }) as HqTaskSetting;

const codexProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "codex/gpt-5.1-codex-max" }],
  slashCommands: [],
  skills: [],
} as unknown as ServerProvider;

const APPROVE = '```hq-review\n{"verdict":"approve","summary":"Looks good.","findings":[]}\n```';
const CHANGES = [
  "```hq-review",
  '{"verdict":"request_changes","summary":"One blocker.","findings":[{"severity":"blocker","title":"Off by one","detail":"skips 0","evidence":"src/a.ts:12"}]}',
  "```",
].join("\n");

interface HarnessOptions {
  readonly initial: HqRegistry;
  readonly dispatchFails?: boolean;
  /** Empty leaves every contact without a dispatch target. */
  readonly providers?: ReadonlyArray<ServerProvider>;
}

/**
 * A settings store holding the registry in memory, a dispatcher that marks whatever it is
 * given as running, and thread projections whose assistant reply is whatever the test planted.
 */
const makeHarness = (options: HarnessOptions) => {
  let current = options.initial;
  const replies = new Map<string, string>();
  const dispatched: Dispatch[] = [];
  let started = false;

  const settingsLayer = Layer.mock(Settings.ServerSettingsService)({
    getSettings: Effect.sync(() => ({ hqRegistry: current }) as unknown as ServerSettings),
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        if (patch.hqRegistry !== undefined) current = patch.hqRegistry;
        return { hqRegistry: current } as unknown as ServerSettings;
      }),
  });

  const dispatchLayer = Layer.mock(HqDispatch.HqDispatchService)({
    dispatchTask: (input: Dispatch) =>
      Effect.suspend(() => {
        if (options.dispatchFails) {
          return Effect.fail("provider offline" as never) as Effect.Effect<
            HqDispatch.HqDispatchResult,
            never
          >;
        }
        dispatched.push(input);
        const childThreadId = `server:hq-dispatch:${input.task.id}:${input.agent.key}`;
        // The real dispatcher approves the step and records the child and its branch.
        current = {
          ...current,
          tasks: current.tasks.map((task) =>
            task.id === input.task.id
              ? ({
                  ...task,
                  status: "running",
                  providerRef: childThreadId,
                  branch: `wt/${input.task.id}`,
                } as HqTaskSetting)
              : task,
          ),
        };
        return Effect.succeed({
          childThreadId,
          runId: "run:1",
          worktreePath: `E:/wt/${input.task.id}`,
          branch: `wt/${input.task.id}`,
        } as unknown as HqDispatch.HqDispatchResult);
      }),
    cancel: (_input: HqDispatch.HqCancelInput) =>
      Effect.void as unknown as Effect.Effect<HqDispatch.HqCancelResult, never>,
  });

  const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadProjection: ((threadId: { toString: () => string }) =>
      Effect.succeed({
        thread: { id: threadId.toString(), projectId: "proj-1" },
        messages:
          threadId.toString() === "room:g1"
            ? []
            : [
                {
                  role: "assistant",
                  text: replies.get(threadId.toString()) ?? "",
                  streaming: false,
                },
              ],
      })) as unknown as ThreadsService["getThreadProjection"],
  });

  const providersLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed((options.providers ?? [codexProvider]) as never),
  });

  const layer = HqCrossReviewReactor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        settingsLayer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-crossreview-" }),
        dispatchLayer,
        threadsLayer,
        providersLayer,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        NodeServices.layer,
        NodeSqliteClient.layer({ filename: ":memory:" }),
      ),
    ),
  );

  return {
    layer,
    dispatched,
    registry: () => current,
    /** Plant the reviewer's reply on a running step and mark the step done. */
    finishStep: (stepId: string, reply: string) =>
      Effect.sync(() => {
        const step = current.tasks.find((task) => task.id === stepId);
        if (step?.providerRef !== undefined) replies.set(step.providerRef, reply);
        current = {
          ...current,
          tasks: current.tasks.map((task) =>
            task.id === stepId ? ({ ...task, status: "done" } as HqTaskSetting) : task,
          ),
        };
      }),
    /** Let the loop finish its next sweep and park. The first call also starts the loop. */
    tick: (reactor: Reactor) => {
      const sweep = Effect.repeat(Effect.yieldNow, { times: 300 }).pipe(Effect.asVoid);
      return Effect.gen(function* () {
        if (started) {
          yield* TestClock.adjust(15_000);
        } else {
          started = true;
          yield* TestClock.setTime(T0);
          yield* reactor.start();
        }
        yield* sweep;
      });
    },
  };
};

const taskById = (registry: HqRegistry, id: string) =>
  registry.tasks.find((task) => task.id === id);
const rowIds = (registry: HqRegistry) => (registry.messages ?? []).map((row) => row.id);
const cardOf = (registry: HqRegistry) => taskById(registry, "impl-1")?.review;

describe("HqCrossReviewReactor", () => {
  /** Start the reactor inside the harness and run `body` against it. */
  const run = (
    options: HarnessOptions,
    body: (
      harness: ReturnType<typeof makeHarness>,
      reactor: Reactor,
    ) => Generator<Effect.Effect<void, never, Scope>, void, never>,
  ) => {
    const harness = makeHarness(options);
    return Effect.gen(function* () {
      // The reactor reads the clock when it is built, and a provided layer is built before the
      // effect it wraps runs: set "now" first, then build inside.
      yield* TestClock.setTime(T0);
      yield* Effect.gen(function* () {
        const reactor = yield* HqCrossReviewReactor.HqCrossReviewReactor;
        yield* Effect.gen(() => body(harness, reactor));
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    });
  };

  it.effect("schedules one review from another model family and dispatches it once", () =>
    run({ initial: registryWith([implTask()]) }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      expect(taskById(harness.registry(), "impl-1:review:1")).toMatchObject({
        status: "running",
        agentKey: "kimi",
        kind: "review",
        reviewOf: "impl-1",
        reviewRound: 1,
        createdBy: "system",
        dispatchOrigin: "system",
        branch: "wt/impl-1:review:1",
      });
      expect(harness.dispatched).toHaveLength(1);
      expect(harness.dispatched[0]).toMatchObject({ baseRef: "hq/impl-1", projectId: "proj-1" });
      expect(harness.dispatched[0]?.agent.key).toBe("kimi");
      expect(harness.dispatched[0]?.prompt).toContain('You are reviewing finished work in "Ops"');
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "pending",
        reviewerKey: "kimi",
        families: ["openai", "moonshot"],
      });
      expect(rowIds(harness.registry())).toEqual([
        `${HQ_CROSS_REVIEW_ROW_PREFIX}scheduled:impl-1:review:1`,
      ]);
      // A second sweep must not dispatch the same review twice.
      yield* harness.tick(reactor);
      expect(harness.dispatched).toHaveLength(1);
      expect(rowIds(harness.registry())).toHaveLength(1);
    }),
  );

  it.effect("approves the card when the reviewer approves", () =>
    run({ initial: registryWith([implTask()]) }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      yield* harness.finishStep("impl-1:review:1", APPROVE);
      yield* harness.tick(reactor);
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "approve",
        rounds: 1,
        reviewerKey: "kimi",
        families: ["openai", "moonshot"],
        summary: "Looks good.",
        taskIds: ["impl-1:review:1"],
      });
      expect(rowIds(harness.registry())).toEqual([
        `${HQ_CROSS_REVIEW_ROW_PREFIX}scheduled:impl-1:review:1`,
        `${HQ_CROSS_REVIEW_ROW_PREFIX}approved:impl-1`,
      ]);
      expect((harness.registry().messages ?? []).at(-1)?.attention).toBe(false);
      yield* harness.tick(reactor);
      expect(harness.dispatched).toHaveLength(1);
    }),
  );

  it.effect(
    "sends findings back to the implementer, reviews the fix with someone else, then escalates",
    () =>
      run({ initial: registryWith([implTask()]) }, function* (harness, reactor) {
        yield* harness.tick(reactor);
        yield* harness.finishStep("impl-1:review:1", CHANGES);
        yield* harness.tick(reactor);

        // Round 1 asked for changes: the implementer gets a fix task with the findings.
        expect(taskById(harness.registry(), "impl-1:fix:1")).toMatchObject({
          status: "running",
          agentKey: "codex",
          kind: "fix",
          fixFor: "impl-1",
          reviewRound: 1,
        });
        expect(harness.dispatched[1]).toMatchObject({ baseRef: "hq/impl-1" });
        expect(harness.dispatched[1]?.agent.key).toBe("codex");
        expect(harness.dispatched[1]?.prompt).toContain(
          "- [blocker] Off by one: skips 0 (src/a.ts:12)",
        );
        expect(cardOf(harness.registry())).toMatchObject({
          verdict: "request_changes",
          rounds: 1,
          taskIds: ["impl-1:review:1"],
        });

        // The fix lands: a second review goes out from the fix's branch, to a reviewer who has
        // not reviewed this task yet.
        yield* harness.finishStep("impl-1:fix:1", "Fixed.");
        yield* harness.tick(reactor);
        expect(taskById(harness.registry(), "impl-1:review:2")).toMatchObject({
          status: "running",
          agentKey: "sonnet",
          reviewRound: 2,
        });
        expect(harness.dispatched[2]?.baseRef).toBe("wt/impl-1:fix:1");
        expect(harness.dispatched[2]?.prompt).toContain("cross-review round 2");

        // Round 2 still asks for changes: that is the last round, so the card goes unresolved.
        yield* harness.finishStep("impl-1:review:2", CHANGES);
        yield* harness.tick(reactor);
        expect(cardOf(harness.registry())).toMatchObject({
          verdict: "unresolved",
          reason: "rounds_exhausted",
          rounds: 2,
        });
        expect((harness.registry().messages ?? []).at(-1)).toMatchObject({
          id: `${HQ_CROSS_REVIEW_ROW_PREFIX}unresolved:impl-1`,
          attention: true,
          action: "escalate",
        });
        expect(harness.dispatched).toHaveLength(3);
        yield* harness.tick(reactor);
        expect(harness.dispatched).toHaveLength(3);
      }),
  );

  it.effect("resumes a step that an earlier sweep created but never dispatched", () =>
    run({ initial: registryWith([implTask(), proposedReview()]) }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      expect(harness.dispatched).toHaveLength(1);
      expect(taskById(harness.registry(), "impl-1:review:1")).toMatchObject({
        status: "running",
        providerRef: "server:hq-dispatch:impl-1:review:1:kimi",
      });
      yield* harness.tick(reactor);
      expect(harness.dispatched).toHaveLength(1);
    }),
  );

  it.effect("skips without dispatching when nobody else is in the room", () =>
    run({ initial: registryWith([implTask()], [codex]) }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "skipped",
        reason: "no_other_member",
      });
      expect(harness.registry().tasks.some((task) => task.kind === "review")).toBe(false);
      expect(rowIds(harness.registry())).toEqual([`${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`]);
      expect((harness.registry().messages ?? []).at(-1)?.attention).toBe(false);
      expect(harness.dispatched).toHaveLength(0);
      yield* harness.tick(reactor);
      expect(rowIds(harness.registry())).toHaveLength(1);
    }),
  );

  it.effect("skips when the reviewer has no dispatchable provider, without creating a step", () =>
    run({ initial: registryWith([implTask()]), providers: [] }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "skipped",
        reason: "reviewer_unavailable",
      });
      expect(harness.registry().tasks).toHaveLength(1);
      expect(rowIds(harness.registry())).toEqual([`${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`]);
      expect(harness.dispatched).toHaveLength(0);
    }),
  );

  it.effect("takes the step back and skips the card when the dispatcher refuses", () =>
    run({ initial: registryWith([implTask()]), dispatchFails: true }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      expect(taskById(harness.registry(), "impl-1:review:1")?.status).toBe("cancelled");
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "skipped",
        reason: "review_refused",
      });
      expect(rowIds(harness.registry())).toEqual([
        `${HQ_CROSS_REVIEW_ROW_PREFIX}scheduled:impl-1:review:1`,
        `${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`,
      ]);
      yield* harness.tick(reactor);
      expect(harness.dispatched).toHaveLength(0);
    }),
  );

  it.effect("asks the user when the reply carries no verdict, and skips a failed review", () =>
    run({ initial: registryWith([implTask()]) }, function* (harness, reactor) {
      yield* harness.tick(reactor);
      yield* harness.finishStep("impl-1:review:1", "I looked at it and I am still thinking.");
      yield* harness.tick(reactor);
      expect(cardOf(harness.registry())).toMatchObject({
        verdict: "unresolved",
        reason: "verdict_unreadable",
      });
      expect((harness.registry().messages ?? []).at(-1)).toMatchObject({
        id: `${HQ_CROSS_REVIEW_ROW_PREFIX}unclear:impl-1`,
        attention: true,
      });
      expect(harness.dispatched).toHaveLength(1);
    }),
  );

  it.effect("skips the card when the review run fails", () =>
    run(
      {
        initial: registryWith([
          implTask(),
          {
            ...proposedReview(),
            status: "failed",
            providerRef: "server:hq-dispatch:impl-1:review:1:kimi",
          } as HqTaskSetting,
        ]),
      },
      function* (harness, reactor) {
        yield* harness.tick(reactor);
        expect(cardOf(harness.registry())).toMatchObject({
          verdict: "skipped",
          reason: "review_failed",
          taskIds: ["impl-1:review:1"],
        });
        expect(rowIds(harness.registry())).toEqual([`${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`]);
        expect((harness.registry().messages ?? []).at(-1)?.attention).toBe(false);
        expect(harness.dispatched).toHaveLength(0);
      },
    ),
  );

  it.effect("leaves work that finished before the reactor started alone", () =>
    run(
      { initial: registryWith([implTask({ statusAt: T0 - 120_000 })]) },
      function* (harness, reactor) {
        yield* harness.tick(reactor);
        expect(cardOf(harness.registry())).toBeUndefined();
        expect(rowIds(harness.registry())).toEqual([]);
        expect(harness.dispatched).toHaveLength(0);
      },
    ),
  );
});
