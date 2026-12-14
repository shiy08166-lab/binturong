import { describe, expect, it } from "@effect/vitest";
import {
  HQ_FOLLOW_UP_ROW_PREFIX,
  type HqRegistry,
  type HqTaskSetting,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as HqFollowUpReactor from "./HqFollowUpReactor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const MINUTE = 60_000;
const T0 = 1_700_000_000_000;

/** What a settings store that cannot be read fails with. */
class StoreUnavailable extends Schema.TaggedError<StoreUnavailable>()("StoreUnavailable", {}) {}

const waitingTask: HqTaskSetting = {
  id: "t1",
  title: "Fix login",
  roomId: "g1",
  status: "proposed",
  statusAt: T0,
} as HqTaskSetting;

const registryWith = (tasks: ReadonlyArray<HqTaskSetting>): HqRegistry =>
  ({
    agents: [{ key: "codex", name: "Codex" }],
    rooms: [
      {
        id: "g1",
        kind: "group",
        name: "Ops",
        memberKeys: ["codex"],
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

const SETTLED: HqRegistry = registryWith([{ ...waitingTask, status: "approved" } as HqTaskSetting]);

/**
 * A settings store that holds the registry in memory and can be swapped under the loop,
 * the way the real store changes when the user acts in another window.
 */
const makeHarness = (options: {
  initial?: HqRegistry;
  /** Answers given in order before `initial` is served; each is used once. */
  firstReads?: ReadonlyArray<HqRegistry | "unavailable">;
}) => {
  let current = options.initial ?? registryWith([waitingTask]);
  const firstReads = [...(options.firstReads ?? [])];
  const rows: Array<{ id: string; roomId: string }> = [];
  let writes = 0;

  const settingsLayer = Layer.mock(Settings.ServerSettingsService)({
    getSettings: Effect.suspend(() => {
      const next = firstReads.shift();
      if (next === "unavailable") {
        return Effect.fail(new StoreUnavailable()) as unknown as Effect.Effect<ServerSettings>;
      }
      return Effect.sync(() => ({ hqRegistry: next ?? current }) as unknown as ServerSettings);
    }),
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        if (patch.hqRegistry === undefined) {
          return { hqRegistry: current } as unknown as ServerSettings;
        }
        writes += 1;
        current = patch.hqRegistry;
        const latest = (patch.hqRegistry.messages ?? []).at(-1);
        if (latest !== undefined) rows.push({ id: latest.id, roomId: latest.roomId });
        return { hqRegistry: current } as unknown as ServerSettings;
      }),
  });

  // The loop's own services first, the reactor layered on top: a mocked store is a plain
  // value layer, so the reactor must not be built side by side with it in one merge.
  const dependencies = Layer.mergeAll(
    ThreadCommandExecutor.layer,
    settingsLayer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-followup-" }),
  );

  return {
    layer: HqFollowUpReactor.layer.pipe(
      Layer.provideMerge(dependencies),
      Layer.provideMerge(
        Layer.mergeAll(
          NodeCrypto.layer,
          NodeServices.layer,
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
      ),
    ),
    /** The reminder rows the loop wrote, in order. */
    reminders: () => rows,
    writes: () => writes,
    /** What the user did meanwhile; the loop reads it on its next tick. */
    settle: (registry: HqRegistry) => {
      current = registry;
    },
  };
};

type Harness = ReturnType<typeof makeHarness>;

/** Hands control to the forked loop long enough for it to finish a sweep and park. */
const drain: Effect.Effect<void> = Effect.repeat(Effect.yieldNow, { times: 30 }).pipe(
  Effect.asVoid,
);

/** Starts the loop at the first step's start and lets it finish its first sweep. */
const startAt = Effect.gen(function* () {
  yield* TestClock.setTime(T0);
  const reactor = yield* HqFollowUpReactor.HqFollowUpReactor;
  yield* reactor.start();
  // Let the forked loop run its first sweep and park on its first sleep.
  yield* drain;
});

/** Builds the harness, runs the scenario inside its layer, and tears the loop down. */
const scenario = (
  options: Parameters<typeof makeHarness>[0],
  run: (
    harness: Harness,
  ) => Effect.Effect<void, never, Scope.Scope | HqFollowUpReactor.HqFollowUpReactor>,
) => {
  const harness = makeHarness(options);
  return run(harness).pipe(Effect.provide(harness.layer), Effect.scoped);
};

describe("HqFollowUpReactor", () => {
  it.effect("records one reminder per step and stops once the task is settled", () =>
    scenario({}, (harness) =>
      Effect.gen(function* () {
        yield* startAt;

        yield* TestClock.adjust(4 * MINUTE);
        expect(harness.reminders()).toEqual([]);

        yield* TestClock.adjust(1 * MINUTE);
        expect(harness.reminders()).toEqual([{ id: "hq-followup:task:t1:0", roomId: "g1" }]);

        yield* TestClock.adjust(10 * MINUTE);
        expect(harness.reminders().map((row) => row.id)).toEqual([
          "hq-followup:task:t1:0",
          "hq-followup:task:t1:1",
        ]);

        harness.settle(SETTLED);
        yield* TestClock.adjust(120 * MINUTE);
        expect(harness.reminders().map((row) => row.id)).toEqual([
          "hq-followup:task:t1:0",
          "hq-followup:task:t1:1",
        ]);
        expect(harness.writes()).toBe(2);
      }),
    ),
  );

  it.effect(
    "sweeps as soon as it starts, so a wait that began while the server was down is reminded",
    () =>
      scenario({}, (harness) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(T0 + 16 * MINUTE);
          const reactor = yield* HqFollowUpReactor.HqFollowUpReactor;
          yield* reactor.start();
          yield* drain;

          expect(harness.reminders().map((row) => row.id)).toEqual(["hq-followup:task:t1:1"]);
        }),
      ),
  );

  it.effect(
    "keeps the loop when the settings store fails, and skips nothing that is still due",
    () =>
      scenario({ firstReads: ["unavailable"] }, (harness) =>
        Effect.gen(function* () {
          yield* startAt;

          expect(harness.reminders()).toEqual([]);

          yield* TestClock.adjust(5 * MINUTE);
          expect(harness.reminders().map((row) => row.id)).toEqual(["hq-followup:task:t1:0"]);
        }),
      ),
  );

  it.effect("records nothing when the task is settled between the sweep and the write", () =>
    scenario({ initial: SETTLED, firstReads: [registryWith([waitingTask])] }, (harness) =>
      Effect.gen(function* () {
        // The sweep reads a registry where the task still waits; by the time the locked
        // write reads again, the user has approved it.
        yield* TestClock.setTime(T0 + 5 * MINUTE);
        const reactor = yield* HqFollowUpReactor.HqFollowUpReactor;
        yield* reactor.start();
        yield* drain;

        expect(harness.reminders()).toEqual([]);
        expect(harness.writes()).toBe(0);
      }),
    ),
  );

  it("shares the row id prefix with the pure module that decides what is due", () => {
    expect(HQ_FOLLOW_UP_ROW_PREFIX + "task:t1:0").toBe("hq-followup:task:t1:0");
  });
});
