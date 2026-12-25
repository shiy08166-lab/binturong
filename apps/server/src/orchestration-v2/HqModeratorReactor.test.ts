// @effect-diagnostics nodeBuiltinImport:off - the scripted-seat test reads its ndjson fixture from disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HQ_MIRROR_ROW_PREFIX,
  HQ_UNPROVISIONED_SEAT_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  hqRegistrySetTaskStatus,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqObservationSetting,
  type HqRegistry,
  type HqTaskSetting,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { bridgeOff, ClaudeMemClient } from "../mcp/toolkits/hq/ClaudeMemClient.ts";
import {
  HqDispatchService,
  type HqCancelInput,
  type HqDispatchInput,
} from "../mcp/toolkits/hq/dispatch.ts";
import * as HqHandlers from "../mcp/toolkits/hq/handlers.ts";
import {
  HqRegistryEvents,
  layer as registryEventsLayer,
  type HqRegistryWriteEvent,
} from "../mcp/toolkits/hq/registryEvents.ts";
import { HqToolkit } from "../mcp/toolkits/hq/tools.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV } from "./HqModeratorResilience.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  HQ_MAX_ROUNDS_PER_BATCH,
  HQ_MODERATOR_HOURLY_ROUND_BUDGET,
  HQ_MODERATOR_ROUNDS_PER_WINDOW,
  HQ_MODERATOR_WINDOW_MS,
  HqModeratorReactor,
  hqModeratorRoundsInWindow,
  layer as reactorLayer,
} from "./HqModeratorReactor.ts";

const seatThreadId = ThreadId.make("server:hq-moderator-seat:mod");
const deadSeatThreadId = ThreadId.make("server:hq-moderator-seat:mod:dead");
const roomThreadId = ThreadId.make("mcp:room-g1");
const directRoomThreadId = ThreadId.make("mcp:direct-d1");
const environmentId = EnvironmentId.make("environment:hq");

const drain: Effect.Effect<void> = Effect.repeat(Effect.yieldNow, { times: 30 }).pipe(
  Effect.asVoid,
);

// The Effect lint bans `process.env` inside Effect generators, so the t35 flag test
// reaches the environment through these plain helpers instead.
const currentHostAutoDispatchFlag = (): string | undefined =>
  process.env[HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV];
const setHostAutoDispatchFlag = (value: string | undefined): void => {
  if (value === undefined) delete process.env[HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV];
  else process.env[HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV] = value;
};

const moderatorAgent: HqAgentSetting = {
  key: "mod",
  name: "Moderator",
  shortName: "Mod",
  seatThreadId: HQ_UNPROVISIONED_SEAT_THREAD_ID,
  model: "codex/gpt-5.1-codex-max",
  color: "#123456",
};

const baseRegistry: HqRegistry = {
  agents: [moderatorAgent],
  rooms: [
    {
      id: "g1",
      kind: "group",
      name: "Group One",
      threadId: roomThreadId,
      memberKeys: ["mod"],
      ownerKey: "mod",
      observerKeys: [],
    },
  ],
  membershipRequests: [],
  tasks: [],
  contexts: [],
  internalMessages: [],
  events: [],
  observations: [],
};

const directRegistry: HqRegistry = {
  ...baseRegistry,
  rooms: [
    {
      id: "d1",
      kind: "direct",
      name: "Direct One",
      threadId: directRoomThreadId,
      agentKey: "mod",
    },
  ],
};

const registryWith = (overrides: Partial<HqRegistry>): HqRegistry => ({
  ...baseRegistry,
  ...overrides,
});

const agentWith = (overrides: Partial<HqAgentSetting>): HqRegistry =>
  registryWith({ agents: [{ ...moderatorAgent, ...overrides }] });

const triggerRow = (overrides: Partial<HqMessageSetting> = {}): HqMessageSetting => ({
  id: "row-1",
  roomId: "g1",
  authorKey: "user",
  kind: "mention",
  body: "@mod please look at this",
  mentions: ["mod"],
  createdAt: 0,
  delivery: "sent",
  attention: false,
  ...overrides,
});

const mirrorRow = (overrides: Partial<HqMessageSetting> = {}): HqMessageSetting =>
  triggerRow({ id: `${HQ_MIRROR_ROW_PREFIX}chat:x:1`, ...overrides });

const systemRow = (overrides: Partial<HqMessageSetting> = {}): HqMessageSetting =>
  triggerRow({ id: "row-sys", authorKey: "system", mentions: [], ...overrides });

const runEvent = (threadId: string, runId: string, status: "completed" | "failed") => ({
  type: "run.updated",
  threadId: ThreadId.make(threadId),
  payload: {
    id: runId,
    threadId: ThreadId.make(threadId),
    status,
    providerSessionId: "session-1",
    createdAt: 0,
    updatedAt: 0,
  },
});

const dispatchTask = (overrides: Partial<HqTaskSetting> = {}): HqTaskSetting => ({
  id: "task-1",
  title: "Ship the release notes",
  roomId: "g1",
  agentKey: "mod",
  status: "running",
  providerRef: "server:hq-dispatch:task-1:mod",
  ...overrides,
});

const roundObservation = (id: string, summary: string, ts: number): HqObservationSetting => ({
  id,
  threadId: "x",
  authorKey: "mod",
  summary,
  ts,
});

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

interface HarnessOptions {
  readonly registry?: HqRegistry;
  readonly providers?: ReadonlyArray<ServerProvider>;
  /** Seed a healthy seat projection for the moderator seat (skips bootstrap). */
  readonly seatProvisioned?: boolean;
  /** Seed an archived projection for this thread id (forces a revive round). */
  readonly deadSeatThreadId?: string;
  /** Runs attached to the healthy seat projection (drives the busy drop). */
  readonly seatRuns?: ReadonlyArray<unknown>;
  /** Room thread ids that resolve to a project; empty means no room has one. */
  readonly roomProjectIds?: ReadonlyArray<string>;
  /** Command ids the projection store already holds (receipt replays). */
  readonly receipts?: ReadonlyArray<string>;
  /** Make the threads mock refuse message.dispatch (round-failure incident). */
  readonly failRoundDispatch?: boolean;
}

// Server-side services the reactor and handlers resolve: projection store fallback tables,
// crypto for ids, state dir for the archive. Mirrors the handlers harness exactly.
const presenceTables = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      driver TEXT,
      provider_instance_id TEXT
    )`;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_session_bindings (
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (provider_session_id, thread_id)
    )`;
  }),
);

const hqServerLayer = Layer.mergeAll(
  NodeCrypto.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  presenceTables,
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

const makeHarness = (options: HarnessOptions = {}) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = options.registry ?? baseRegistry;
  const dispatched: Array<HqDispatchInput> = [];
  const cancellations: Array<HqCancelInput> = [];
  const handlerChildren: string[] = [];
  const creates: Array<{ threadId: string; commandId: string; projectId: string }> = [];
  const seatRounds: Array<{ threadId: string; text: string; dispatchMode: string }> = [];
  const receipts = new Set(options.receipts ?? []);
  const projections = new Map<string, ReturnType<typeof idleThreadProjection>>();
  const roomProjectIds = options.roomProjectIds ?? ["mcp:room-g1", "mcp:direct-d1"];
  for (const id of roomProjectIds) {
    projections.set(id, idleThreadProjection(liveThreadShell(ThreadId.make(id))));
  }
  if (options.seatProvisioned === true) {
    // A provisioned seat is a live projection AND a registry rebind: the reactor
    // only skips bootstrap when the agent already carries the seat thread id.
    current = {
      ...current,
      agents: current.agents.map((agent) =>
        agent.key === "mod" ? { ...agent, seatThreadId } : agent,
      ),
    };
    projections.set(String(seatThreadId), idleThreadProjection(liveThreadShell(seatThreadId)));
  }
  if (options.deadSeatThreadId !== undefined) {
    const deadShell = liveThreadShell(ThreadId.make(options.deadSeatThreadId));
    projections.set(
      options.deadSeatThreadId,
      idleThreadProjection({ ...deadShell, archivedAt: DateTime.makeUnsafe(1) }),
    );
  }
  if (options.seatRuns !== undefined) {
    projections.set(String(seatThreadId), {
      ...idleThreadProjection(liveThreadShell(seatThreadId)),
      runs: options.seatRuns as never,
    });
  }

  const threadsMock = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(liveThreadShell(seatThreadId)),
    getThreadProjection: (threadId: ThreadId) =>
      Effect.suspend(() => {
        const found = projections.get(String(threadId));
        return found !== undefined ? Effect.succeed(found) : Effect.fail("no projection" as never);
      }),
    hasReceipt: (commandId: unknown) => Effect.sync(() => receipts.has(String(commandId))),
    dispatch: (command: unknown) =>
      Effect.suspend(() => {
        const envelope = command as {
          type: string;
          threadId: ThreadId;
          projectId?: unknown;
          commandId?: unknown;
          text?: unknown;
          dispatchMode?: { type?: unknown };
        };
        if (envelope.type === "thread.create") {
          creates.push({
            threadId: String(envelope.threadId),
            commandId: String(envelope.commandId),
            projectId: String(envelope.projectId),
          });
          // The real projection store holds threads it created; mirror that so later
          // rounds resolve the seat instead of trying to revive it.
          projections.set(
            String(envelope.threadId),
            idleThreadProjection(liveThreadShell(envelope.threadId)),
          );
        }
        if (envelope.type === "message.dispatch") {
          seatRounds.push({
            threadId: String(envelope.threadId),
            text: String(envelope.text ?? ""),
            dispatchMode: String(envelope.dispatchMode?.type ?? ""),
          });
        }
        if (envelope.type === "message.dispatch" && options.failRoundDispatch === true) {
          return Effect.fail("simulated message.dispatch failure" as never);
        }
        return Effect.succeed({ sequence: 1, storedEvents: [] } as never);
      }),
  });

  const dispatchStub = Layer.succeed(HqDispatchService, {
    dispatchTask: (input: HqDispatchInput) =>
      Effect.sync(() => {
        const childThreadId = ThreadId.make(
          `server:hq-dispatch:${input.task.id}:${input.agent.key}`,
        );
        const repeat = dispatched.some(
          (prior) => prior.task.id === input.task.id && prior.agent.key === input.agent.key,
        );
        if (!repeat) dispatched.push(input);
        let base = current;
        if (input.task.status === "proposed") {
          base = hqRegistrySetTaskStatus(base, input.task.id, "approved", { at: 0 });
        }
        const moved = hqRegistrySetTaskStatus(base, input.task.id, "running", {
          providerRef: String(childThreadId),
          at: 0,
        });
        written.push({ hqRegistry: moved } as unknown as ServerSettingsPatch);
        current = moved;
        handlerChildren.push(String(childThreadId));
        return {
          childThreadId,
          runId: RunId.make(`run-${input.task.id}`),
          worktreePath: null,
          branch: null,
        };
      }),
    cancel: (input: HqCancelInput) =>
      Effect.sync(() => {
        cancellations.push(input);
        return {
          childThreadId: ThreadId.make(`server:hq-dispatch:${input.task.id}:${input.agent.key}`),
          terminated: true,
        };
      }),
  });

  // The queue is created when the orchestrator layer is materialized; publish
  // resolves the live queue then (no manual Effect runtime in tests).
  let publish: (event: unknown) => Effect.Effect<void> = () => Effect.void;
  const orchestratorLayer = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<unknown>();
      publish = (event: unknown) => Effect.asVoid(Queue.offer(queue, event));
      return { streamDomainEvents: Stream.fromQueue(queue) } as never;
    }),
  );

  // Leaves first, server services merged in, then the reactor layered on top — mergeAll
  // cannot carry the reactor and its dependencies side by side without exposing its
  // requirements in the layer type.
  const providedLayer = Layer.mergeAll(
    orchestratorLayer,
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed((options.providers ?? [codexProvider]) as never),
    } as never),
    dispatchStub,
    threadsMock,
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.sync(() => ({ hqRegistry: current }) as unknown as ServerSettings),
      updateSettings: (patch: ServerSettingsPatch) =>
        Effect.sync(() => {
          written.push(patch);
          if (patch.hqRegistry !== undefined) current = patch.hqRegistry;
          return { hqRegistry: current } as unknown as ServerSettings;
        }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:hq",
      projectId: ProjectId.make("project:hq"),
      thread: {
        threadId: seatThreadId,
        providerSessionId: "provider:hq",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.succeed(ClaudeMemClient, bridgeOff),
    registryEventsLayer,
    ThreadCommandExecutor.layer,
  ).pipe(Layer.provideMerge(hqServerLayer));

  const layer = reactorLayer.pipe(Layer.provideMerge(providedLayer));

  return {
    written,
    dispatched,
    cancellations,
    handlerChildren,
    creates,
    seatRounds,
    registry: () => current,
    publishDomainEvent: (event: unknown) => publish(event),
    layer,
  };
};

type Harness = ReturnType<typeof makeHarness>;

const runDomainEvents = (
  harness: Harness,
  rowEvents: ReadonlyArray<unknown>,
  domainEvents: ReadonlyArray<unknown> = [],
) =>
  Effect.gen(function* () {
    const reactor = yield* HqModeratorReactor;
    const events = yield* HqRegistryEvents;
    yield* reactor.start();
    yield* drain;
    for (const rowEvent of rowEvents) {
      yield* events.publish({ type: "message", row: rowEvent } as HqRegistryWriteEvent);
    }
    for (const domainEvent of domainEvents) {
      yield* harness.publishDomainEvent(domainEvent);
    }
    yield* drain;
  }).pipe(Effect.provide(harness.layer));

interface ScriptStep {
  readonly phase: string;
  readonly tool: ScriptToolId;
  readonly args: Record<string, unknown>;
}

const scriptFixturePath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "testkit",
  "fixtures",
  "hq-moderator-scripted-s1.ndjson",
);

const loadScript = Effect.tryPromise({
  try: () => NodeFSP.readFile(scriptFixturePath, "utf8"),
  catch: (error: unknown) => `scripted fixture unreadable: ${String(error)}`,
}).pipe(
  Effect.map((text) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => JSON.parse(line) as ScriptStep),
  ),
);

const substitute = (value: unknown, vars: Record<string, string>): unknown => {
  if (typeof value === "string") {
    const match = /^\$([A-Za-z0-9_]+)$/.exec(value);
    return match !== null && match[1] !== undefined && match[1] in vars ? vars[match[1]] : value;
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, vars));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        substitute(item, vars),
      ]),
    );
  }
  return value;
};

type ToolkitInstance =
  typeof HqToolkit extends Effect.Effect<infer Success, infer _Failure, infer _Requirements>
    ? Success
    : never;

type ScriptToolId = "t3_hq_task_create" | "t3_hq_dispatch" | "t3_hq_post";

const callTool = (toolkit: ToolkitInstance, tool: ScriptToolId, args: Record<string, unknown>) =>
  toolkit.handle(tool, { environmentId, ...args } as unknown as Schema.Json).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => (parts.at(-1)?.result ?? {}) as Record<string, unknown>),
  );

const runScriptPhase = (
  toolkit: ToolkitInstance,
  steps: ReadonlyArray<ScriptStep>,
  vars: Record<string, string>,
) =>
  Effect.gen(function* () {
    const results: Array<Record<string, unknown>> = [];
    for (const step of steps) {
      if ("authorKey" in step.args) {
        return yield* Effect.die(`scripted seats may not author user rows: ${step.tool}`);
      }
      const result = yield* callTool(
        toolkit,
        step.tool,
        substitute(step.args, vars) as Record<string, unknown>,
      );
      results.push(result);
      if (typeof result.taskId === "string") vars.taskId = result.taskId;
    }
    return results;
  });

describe("HqModeratorReactor", () => {
  it.effect("bootstraps the per-agent seat and runs one scoped round on a mention", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.creates).toHaveLength(1);
      expect(harness.creates[0]?.threadId).toBe("server:hq-moderator-seat:mod");
      expect(harness.creates[0]?.commandId).toBe("server:hq-moderator-seat:mod");
      expect(harness.creates[0]?.projectId).toBe("project:mcp-test");
      expect(harness.seatRounds).toHaveLength(1);
      expect(harness.seatRounds[0]?.threadId).toBe("server:hq-moderator-seat:mod");
      expect(harness.seatRounds[0]?.text).toContain("@mod please look at this");
      expect(harness.seatRounds[0]?.text).toContain("Act on this trigger");
      expect(harness.seatRounds[0]?.text).toContain("t3_hq_post");
      // Every round prompt ends with the standing rules, whatever else it says.
      expect(harness.seatRounds[0]?.text).toContain("## Standing rules");
      expect(harness.seatRounds[0]?.text).toMatch(/\n## Standing rules\n1\. [\s\S]*$/);
      const rebind = harness.written[0]?.hqRegistry;
      expect(rebind?.agents.find((agent) => agent.key === "mod")?.seatThreadId).toBe(
        "server:hq-moderator-seat:mod",
      );
      const seatRow = (harness.registry().messages ?? []).find((row) =>
        row.id.startsWith("hq-mod-seat:"),
      );
      expect(seatRow?.authorKey).toBe("mod");
      expect(seatRow?.body).toContain("Moderator seat provisioned");
      const observations = harness.registry().observations;
      expect(observations).toHaveLength(1);
      expect(observations[0]?.id).toBe("hq-mod-round-obs:row-1");
      expect(observations[0]?.summary).toBe("hq-mod-round:g1:mention:row-1");
    }),
  );

  it.effect("does not re-bootstrap an existing healthy seat", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ seatProvisioned: true });
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.creates).toHaveLength(0);
      expect(harness.seatRounds).toHaveLength(1);
      expect(harness.registry().observations).toHaveLength(1);
      expect(harness.written).toHaveLength(1);
    }),
  );

  it.effect("drops the round while the seat already has a run in flight", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        seatProvisioned: true,
        seatRuns: [{ id: "run-live", threadId: String(seatThreadId), status: "running" }],
      });
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.seatRounds).toHaveLength(0);
      expect(harness.creates).toHaveLength(0);
      expect(harness.registry().observations).toHaveLength(0);
      expect(harness.written).toHaveLength(0);
    }),
  );

  it.effect(
    "revives an archived seat on a deterministic per-agent revive thread, receipt-gated",
    () =>
      Effect.gen(function* () {
        const deadRegistry = agentWith({ seatThreadId: deadSeatThreadId });
        const first = makeHarness({
          registry: deadRegistry,
          deadSeatThreadId: String(deadSeatThreadId),
        });
        yield* runDomainEvents(first, [triggerRow()]);
        expect(first.creates).toHaveLength(1);
        expect(first.creates[0]?.threadId).toMatch(/^server:hq-moderator-seat:mod:revive-/);
        expect(first.seatRounds).toHaveLength(1);
        expect(first.seatRounds[0]?.threadId).toBe(first.creates[0]?.threadId);
        const rebind = first.written[0]?.hqRegistry;
        expect(rebind?.agents.find((agent) => agent.key === "mod")?.seatThreadId).toBe(
          first.creates[0]?.threadId,
        );
        const second = makeHarness({
          registry: deadRegistry,
          deadSeatThreadId: String(deadSeatThreadId),
          receipts: [String(first.creates[0]?.commandId)],
        });
        yield* runDomainEvents(second, [triggerRow()]);
        expect(second.creates).toHaveLength(0);
        expect(second.seatRounds).toHaveLength(1);
        expect(second.seatRounds[0]?.threadId).toBe(first.creates[0]?.threadId);
      }),
  );

  it.effect("records an attention incident when the seat cannot be provisioned", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ providers: [] });
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.seatRounds).toHaveLength(0);
      const incidents = (harness.registry().messages ?? []).filter((row) =>
        row.id.startsWith("hq-mod-incident:"),
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.id).toBe("hq-mod-incident:g1:row-1");
      expect(incidents[0]?.authorKey).toBe("mod");
      expect(incidents[0]?.attention).toBe(true);
      expect(incidents[0]?.body).toContain("Agentic moderator seat could not be provisioned");
      expect(harness.registry().observations).toHaveLength(0);
    }),
  );

  it.effect(
    "retries a failed round dispatch with bounded backoff and then raises one attention row",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({ seatProvisioned: true, failRoundDispatch: true });
        yield* runDomainEvents(harness, [triggerRow()]);
        expect(harness.seatRounds).toHaveLength(1);
        yield* TestClock.adjust("10 seconds");
        yield* drain;
        expect(harness.seatRounds).toHaveLength(3);
        const failures = (harness.registry().messages ?? []).filter((row) =>
          row.id.startsWith("hq-mod-failure:"),
        );
        expect(failures).toHaveLength(1);
        expect(failures[0]?.id).toBe("hq-mod-failure:g1:row-1");
        expect(failures[0]?.attention).toBe(true);
        expect(failures[0]?.body).toContain("simulated message.dispatch failure");
        expect(harness.seatRounds.slice(1).map((round) => round.dispatchMode)).toEqual([
          "queue_after_active",
          "queue_after_active",
        ]);
        expect(harness.registry().observations).toHaveLength(0);
      }),
  );

  it.effect("ignores system, mirror, unmentioned and self rows in group rooms", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, HqRegistry, HqMessageSetting]> = [
        ["system row", baseRegistry, systemRow()],
        ["mirror row", baseRegistry, mirrorRow()],
        ["unmentioned row", baseRegistry, triggerRow({ mentions: [] })],
        ["self row", baseRegistry, triggerRow({ authorKey: "mod" })],
        [
          "pending contact",
          agentWith({ seatThreadId: seatThreadId, admission: "pending" }),
          triggerRow(),
        ],
      ];
      for (const [label, registry, row] of cases) {
        const harness = makeHarness({ registry, seatProvisioned: true });
        yield* runDomainEvents(harness, [row]);
        expect(harness.seatRounds, label).toHaveLength(0);
        expect(harness.registry().observations, label).toHaveLength(0);
        expect(harness.written, label).toHaveLength(0);
      }
    }),
  );

  it.effect("treats a user task row and steering as triggers", () =>
    Effect.gen(function* () {
      const taskHarness = makeHarness({ seatProvisioned: true });
      yield* runDomainEvents(taskHarness, [
        triggerRow({ id: "row-task", kind: "task", mentions: [] }),
      ]);
      expect(taskHarness.seatRounds).toHaveLength(1);
      expect(taskHarness.registry().observations[0]?.id).toBe("hq-mod-round-obs:row-task");
      const steeringTarget = triggerRow({
        id: "mod-row-1",
        authorKey: "mod",
        kind: "result",
        mentions: [],
      });
      const steeringHarness = makeHarness({
        seatProvisioned: true,
        registry: registryWith({ messages: [steeringTarget] }),
      });
      yield* runDomainEvents(steeringHarness, [
        triggerRow({ id: "row-steer", kind: "text", mentions: [], replyToId: "mod-row-1" }),
      ]);
      expect(steeringHarness.seatRounds).toHaveLength(1);
      expect(steeringHarness.seatRounds[0]?.text).toContain("Steering target");
    }),
  );

  it.effect("skips rooms whose thread carries no project", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ roomProjectIds: [] });
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.seatRounds).toHaveLength(0);
      expect(harness.creates).toHaveLength(0);
      expect(harness.registry().observations).toHaveLength(0);
    }),
  );

  it.effect("handles each trigger row once (bus replay is dropped)", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow(), triggerRow()]);
      expect(harness.seatRounds).toHaveLength(1);
      expect(harness.registry().observations).toHaveLength(1);
    }),
  );

  it.effect("AC-24 dispatches a fresh user row in a direct room as a system task", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: directRegistry });
      const row = triggerRow({
        id: "row-direct",
        roomId: "d1",
        kind: "text",
        body: "Please fix the flaky test",
        mentions: [],
      });
      yield* runDomainEvents(harness, [row]);
      expect(harness.dispatched).toHaveLength(1);
      expect(harness.dispatched[0]?.task.id).toBe("task-hq-direct-d1-row-direct");
      expect(harness.dispatched[0]?.task.status).toBe("proposed");
      expect(harness.dispatched[0]?.agent.key).toBe("mod");
      expect(harness.dispatched[0]?.projectId).toBe("project:mcp-test");
      expect(harness.dispatched[0]?.prompt).toContain("## User request");
      expect(harness.dispatched[0]?.prompt).toContain("Please fix the flaky test");
      expect(harness.dispatched[0]?.prompt).toContain("## Standing rules");
      const task = harness.registry().tasks[0];
      expect(task?.status).toBe("running");
      expect(task?.providerRef).toBe(harness.handlerChildren[0]);
      expect(task?.createdBy).toBe("system");
      const observations = harness.registry().observations;
      expect(observations).toHaveLength(1);
      expect(observations[0]?.id).toBe("hq-mod-round-obs:row-direct");
      expect(observations[0]?.summary).toBe("hq-mod-round:d1:direct:row-direct");
      expect(harness.creates).toHaveLength(0);
    }),
  );

  it.effect("AC-24 ignores replies and non-user rows in direct rooms", () =>
    Effect.gen(function* () {
      const replyHarness = makeHarness({ registry: directRegistry });
      yield* runDomainEvents(replyHarness, [
        triggerRow({
          id: "row-reply",
          roomId: "d1",
          kind: "text",
          mentions: [],
          replyToId: "mod-row-1",
        }),
      ]);
      expect(replyHarness.dispatched).toHaveLength(0);
      expect(replyHarness.registry().tasks).toHaveLength(0);
      expect(replyHarness.registry().observations).toHaveLength(0);
      const systemHarness = makeHarness({ registry: directRegistry });
      yield* runDomainEvents(systemHarness, [systemRow({ id: "row-sys-direct", roomId: "d1" })]);
      expect(systemHarness.dispatched).toHaveLength(0);
      expect(systemHarness.registry().tasks).toHaveLength(0);
    }),
  );

  it.effect("AC-24 replays idempotently: running tasks return, proposed tasks retry", () =>
    Effect.gen(function* () {
      const runningHarness = makeHarness({
        registry: {
          ...directRegistry,
          tasks: [dispatchTask({ id: "task-hq-direct-d1-row-direct", roomId: "d1" })],
        },
      });
      yield* runDomainEvents(runningHarness, [
        triggerRow({
          id: "row-direct",
          roomId: "d1",
          kind: "text",
          body: "Please fix the flaky test",
          mentions: [],
        }),
      ]);
      expect(runningHarness.dispatched).toHaveLength(0);
      expect(runningHarness.written).toHaveLength(0);
      const proposedHarness = makeHarness({
        registry: {
          ...directRegistry,
          tasks: [
            dispatchTask({ id: "task-hq-direct-d1-row-direct", roomId: "d1", status: "proposed" }),
          ],
        },
      });
      yield* runDomainEvents(proposedHarness, [
        triggerRow({
          id: "row-direct",
          roomId: "d1",
          kind: "text",
          body: "Please fix the flaky test",
          mentions: [],
        }),
      ]);
      expect(proposedHarness.dispatched).toHaveLength(1);
      // The retry dispatch persists its approved→running transition.
      expect(
        proposedHarness.written.some((patch) =>
          patch.hqRegistry?.tasks.some((task) => task.status === "running"),
        ),
      ).toBe(true);
      expect(proposedHarness.registry().tasks[0]?.status).toBe("running");
    }),
  );

  it.effect("wakes synthesis rounds per terminal run — progress note then synthesis card", () =>
    Effect.gen(function* () {
      const parent = dispatchTask({});
      const childTwo = dispatchTask({
        id: "task-2",
        providerRef: "server:hq-dispatch:task-2:mod",
        dependsOn: ["task-1"],
      });
      const childThree = dispatchTask({
        id: "task-3",
        providerRef: "server:hq-dispatch:task-3:mod",
        dependsOn: ["task-1"],
      });
      const stageA = makeHarness({
        registry: registryWith({ tasks: [parent, childTwo, childThree] }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        stageA,
        [],
        [runEvent("server:hq-dispatch:task-2:mod", "run-a", "completed")],
      );
      expect(stageA.seatRounds).toHaveLength(1);
      expect(stageA.seatRounds[0]?.text).toContain("Batch progress");
      expect(stageA.seatRounds[0]?.text).toContain("Post a short progress note");
      expect(stageA.registry().observations[0]?.summary).toBe(
        "hq-mod-round:g1:synthesis:run:run-a batch=task-1",
      );
      const stageB = makeHarness({
        registry: registryWith({
          tasks: [parent, { ...childTwo, status: "done" }, childThree],
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        stageB,
        [],
        [runEvent("server:hq-dispatch:task-3:mod", "run-b", "completed")],
      );
      expect(stageB.seatRounds).toHaveLength(1);
      expect(stageB.seatRounds[0]?.text).toContain("Batch progress");
      const stageC = makeHarness({
        registry: registryWith({
          tasks: [parent, { ...childTwo, status: "done" }, { ...childThree, status: "done" }],
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        stageC,
        [],
        [runEvent("server:hq-dispatch:task-1:mod", "run-c", "completed")],
      );
      expect(stageC.seatRounds).toHaveLength(1);
      expect(stageC.seatRounds[0]?.text).toContain("Batch synthesis");
      expect(stageC.seatRounds[0]?.text).toContain("Post the synthesis card");
      expect(stageC.seatRounds[0]?.text).toContain("## Standing rules");
      expect(stageC.registry().observations[0]?.summary).toBe(
        "hq-mod-round:g1:synthesis:run:run-c batch=task-1",
      );
    }),
  );

  it.effect(
    "queues a synthesis wake on a busy seat and re-evaluates completion at consumption",
    () =>
      Effect.gen(function* () {
        // The seat runs an active round; the bridge has not yet written the child
        // task statuses, so the registry snapshot alone would read incomplete.
        const registry = registryWith({
          tasks: [
            dispatchTask({}),
            dispatchTask({
              id: "task-2",
              providerRef: "server:hq-dispatch:task-2:mod",
              dependsOn: ["task-1"],
            }),
          ],
        });
        const harness = makeHarness({
          registry,
          seatProvisioned: true,
          seatRuns: [{ id: "run-live", threadId: String(seatThreadId), status: "running" }],
        });
        yield* runDomainEvents(
          harness,
          [],
          [
            runEvent("server:hq-dispatch:task-2:mod", "run-q1", "completed"),
            runEvent("server:hq-dispatch:task-1:mod", "run-q2", "completed"),
          ],
        );
        expect(harness.seatRounds).toHaveLength(2);
        expect(harness.seatRounds[0]?.dispatchMode).toBe("queue_after_active");
        expect(harness.seatRounds[0]?.text).toContain("Batch progress");
        expect(harness.seatRounds[1]?.dispatchMode).toBe("queue_after_active");
        expect(harness.seatRounds[1]?.text).toContain("Batch synthesis");
        expect(harness.seatRounds[1]?.text).toContain("Post the synthesis card");
        const observations = harness.registry().observations;
        expect(observations).toHaveLength(2);
        expect(observations[1]?.summary).toBe("hq-mod-round:g1:synthesis:run:run-q2 batch=task-1");
      }),
  );

  it.effect("replays a terminal run only once per run id (domain dedupe)", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        registry: registryWith({
          tasks: [dispatchTask({})],
          observations: [
            roundObservation(
              "hq-mod-round-obs:run:run-9",
              "hq-mod-round:g1:synthesis:run:run-9 batch=task-1",
              0,
            ),
          ],
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        harness,
        [],
        [runEvent("server:hq-dispatch:task-1:mod", "run-9", "completed")],
      );
      expect(harness.seatRounds).toHaveLength(0);
      expect(harness.registry().observations).toHaveLength(1);
    }),
  );

  it.effect("caps synthesis rounds per batch at six", () =>
    Effect.gen(function* () {
      expect(HQ_MAX_ROUNDS_PER_BATCH).toBe(6);
      const batchObservations = (count: number) =>
        Array.from({ length: count }, (_, index) =>
          roundObservation(
            `seed-${index}`,
            `hq-mod-round:g1:synthesis:seed-${index} batch=task-1`,
            0,
          ),
        );
      const capped = makeHarness({
        registry: registryWith({
          tasks: [dispatchTask({})],
          observations: batchObservations(HQ_MAX_ROUNDS_PER_BATCH),
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        capped,
        [],
        [runEvent("server:hq-dispatch:task-1:mod", "run-x", "completed")],
      );
      expect(capped.seatRounds).toHaveLength(0);
      const underCap = makeHarness({
        registry: registryWith({
          tasks: [dispatchTask({})],
          observations: batchObservations(HQ_MAX_ROUNDS_PER_BATCH - 1),
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(
        underCap,
        [],
        [runEvent("server:hq-dispatch:task-1:mod", "run-x", "completed")],
      );
      expect(underCap.seatRounds).toHaveLength(1);
      expect(underCap.seatRounds[0]?.text).toContain("Batch synthesis");
    }),
  );

  it.effect("drops the sixth trigger inside the flood window", () =>
    Effect.gen(function* () {
      expect(HQ_MODERATOR_ROUNDS_PER_WINDOW).toBe(5);
      expect(HQ_MODERATOR_WINDOW_MS).toBe(60_000);
      const probeNow = yield* Clock.currentTimeMillis;
      expect(hqModeratorRoundsInWindow([probeNow - 1], probeNow, HQ_MODERATOR_WINDOW_MS)).toBe(1);
      expect(
        hqModeratorRoundsInWindow(
          [probeNow - HQ_MODERATOR_WINDOW_MS - 1],
          probeNow,
          HQ_MODERATOR_WINDOW_MS,
        ),
      ).toBe(0);
      const harness = makeHarness();
      yield* runDomainEvents(
        harness,
        Array.from({ length: 6 }, (_, index) => triggerRow({ id: `row-${index + 1}` })),
      );
      expect(harness.seatRounds).toHaveLength(5);
      expect(harness.creates).toHaveLength(1);
      expect(harness.registry().observations).toHaveLength(5);
    }),
  );

  it.effect("pauses a room after its hourly round budget and raises one incident", () =>
    Effect.gen(function* () {
      expect(HQ_MODERATOR_HOURLY_ROUND_BUDGET).toBe(40);
      const seedTs = (yield* Clock.currentTimeMillis) - 10_000;
      const budget = Array.from({ length: HQ_MODERATOR_HOURLY_ROUND_BUDGET }, (_, index) =>
        roundObservation(`seed-${index}`, `hq-mod-round:g1:mention:seed-${index}`, seedTs),
      );
      const harness = makeHarness({
        registry: registryWith({
          agents: [{ ...moderatorAgent, seatThreadId }],
          observations: budget,
        }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(harness, [triggerRow({ id: "row-a" }), triggerRow({ id: "row-b" })]);
      expect(harness.seatRounds).toHaveLength(0);
      const incidents = (harness.registry().messages ?? []).filter((row) =>
        row.id.startsWith("hq-mod-incident:g1:budget:"),
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.body).toContain("HQ moderator hourly round budget (40) exhausted");
    }),
  );

  it.effect("AC-13 scripted S1: the seat executes real HQ handlers, never a live model", () =>
    Effect.gen(function* () {
      const steps = yield* loadScript;
      const trigger = triggerRow({ id: "row-scripted-1" });
      const harness = makeHarness({ registry: registryWith({ messages: [trigger] }) });
      const vars: Record<string, string> = {};
      yield* Effect.gen(function* () {
        const reactor = yield* HqModeratorReactor;
        const toolkit = yield* HqToolkit;
        const events = yield* HqRegistryEvents;
        yield* reactor.start();
        yield* drain;
        yield* events.publish({ type: "message", row: trigger });
        yield* drain;
        yield* runScriptPhase(
          toolkit,
          steps.filter((step) => step.phase === "trigger"),
          vars,
        );
        yield* drain;
        const child = harness.handlerChildren[0];
        if (child === undefined) {
          return yield* Effect.die("scripted dispatch produced no child thread");
        }
        yield* harness.publishDomainEvent(runEvent(child, "run-scripted-1", "completed"));
        yield* drain;
        yield* runScriptPhase(
          toolkit,
          steps.filter((step) => step.phase === "synthesis"),
          vars,
        );
        yield* drain;
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
            Layer.provideMerge(harness.layer),
          ),
        ),
      );
      expect(harness.creates).toHaveLength(1);
      expect(harness.creates[0]?.threadId).toBe("server:hq-moderator-seat:mod");
      expect(harness.seatRounds).toHaveLength(2);
      expect(harness.seatRounds[0]?.text).toContain("Act on this trigger");
      expect(harness.seatRounds[0]?.text).toContain("@mod please look at this");
      expect(harness.seatRounds[1]?.text).toContain("Batch synthesis");
      expect(harness.seatRounds[1]?.text).toContain("Post the synthesis card");
      expect(harness.dispatched).toHaveLength(1);
      // The real task_create handler mints task-<uuid>; the fixture captures it as $taskId.
      expect(harness.dispatched[0]?.task.id).toBe(vars.taskId);
      expect(harness.dispatched[0]?.agent.key).toBe("mod");
      const task = harness.registry().tasks[0];
      expect(task?.status).toBe("running");
      expect(task?.providerRef).toBe(harness.handlerChildren[0]);
      const userRows = (harness.registry().messages ?? []).filter(
        (row) => row.authorKey === "user",
      );
      expect(userRows).toHaveLength(1);
      const synthesisCard = (harness.registry().messages ?? []).find(
        (row) => row.authorKey === "mod" && row.body.includes("Release notes synthesis"),
      );
      expect(synthesisCard).toBeDefined();
      expect(synthesisCard?.body).toContain("Overall");
      const roundObservations = harness
        .registry()
        .observations.filter((observation) => observation.id.startsWith("hq-mod-round-obs:"));
      expect(roundObservations).toHaveLength(2);
      expect(
        (harness.registry().messages ?? []).filter((row) => row.id.startsWith("hq-mod-incident:")),
      ).toHaveLength(0);
    }),
  );

  it.effect("the scripted interpreter refuses steps that would author user rows", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const toolkit = yield* HqToolkit;
          yield* runScriptPhase(
            toolkit,
            [
              {
                phase: "trigger",
                tool: "t3_hq_post",
                args: { roomId: "g1", body: "impersonated user note", authorKey: "user" },
              },
            ],
            {},
          );
        }).pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
              Layer.provideMerge(harness.layer),
            ),
          ),
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect((harness.registry().messages ?? []).every((row) => row.authorKey !== "user")).toBe(
        true,
      );
    }),
  );
});

describe("HqModeratorReactor watchdog (KD8)", () => {
  const seatRunEvent = (
    type: "run.created" | "run.updated",
    status?: "running" | "completed" | "failed",
    runId = "run-seat-1",
  ) => ({
    type,
    threadId: seatThreadId,
    payload: {
      id: runId,
      threadId: seatThreadId,
      ...(status === undefined ? {} : { status }),
      providerSessionId: "session-seat",
      createdAt: 0,
      updatedAt: 0,
    },
  });

  const stuckCards = (harness: ReturnType<typeof makeHarness>) =>
    (harness.registry().messages ?? []).filter((row) => row.id.startsWith("mod-stuck:"));

  it.effect("fires exactly one fallback card at the watchdog deadline", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow()]);
      expect(harness.seatRounds).toHaveLength(1);
      expect(stuckCards(harness)).toHaveLength(0);
      // One tick before the 120s deadline nothing may fire (boundary).
      yield* TestClock.adjust("119 seconds");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      yield* drain;
      const cards = stuckCards(harness);
      expect(cards).toHaveLength(1);
      expect(cards[0]?.id).toBe("mod-stuck:row-1");
      expect(cards[0]?.authorKey).toBe("mod");
      expect(cards[0]?.attention).toBe(true);
      expect(cards[0]?.body).toContain("made no coordination progress for 120s.");
      expect(cards[0]?.body).toContain("retry the moderator round");
      // The arm is consumed: later ticks never duplicate the card.
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(1);
    }),
  );

  it.effect("slides the deadline when the seat run reports progress", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* TestClock.adjust("119 seconds");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      // Progress at t=119s re-arms the deadline 120s into the future.
      yield* harness.publishDomainEvent(seatRunEvent("run.created", "running"));
      yield* drain;
      yield* TestClock.adjust("119 seconds");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      yield* TestClock.adjust("2 seconds");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(1);
    }),
  );

  it.effect("a completed seat run settles its watchdog arms", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* harness.publishDomainEvent(seatRunEvent("run.updated", "completed"));
      yield* drain;
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      expect(harness.seatRounds).toHaveLength(1);
    }),
  );

  it.effect("a failed seat run retries with bounded backoff before escalating", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* harness.publishDomainEvent(seatRunEvent("run.updated", "failed"));
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      yield* TestClock.adjust("2 seconds");
      yield* drain;
      expect(harness.seatRounds).toHaveLength(2);
      yield* harness.publishDomainEvent(
        seatRunEvent("run.updated", "failed", "run-seat-1-retry-1"),
      );
      yield* drain;
      yield* TestClock.adjust("4 seconds");
      yield* drain;
      expect(harness.seatRounds).toHaveLength(3);
      yield* harness.publishDomainEvent(
        seatRunEvent("run.updated", "failed", "run-seat-1-retry-2"),
      );
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      const failures = (harness.registry().messages ?? []).filter((row) =>
        row.id.startsWith("hq-mod-failure:"),
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]?.attention).toBe(true);
      expect(failures[0]?.body).toContain("the moderator model turn failed");
    }),
  );

  it.effect("honors a moderator watchdogMs override", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        registry: registryWith({ moderator: { agentKey: "mod", watchdogMs: 5_000 } }),
      });
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* TestClock.adjust("4 seconds");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(1);
    }),
  );

  it.effect("does not arm a watchdog when the trigger round fails to dispatch", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ seatProvisioned: true, failRoundDispatch: true });
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(stuckCards(harness)).toHaveLength(0);
      const incidents = (harness.registry().messages ?? []).filter((row) =>
        row.id.startsWith("hq-mod-failure:"),
      );
      expect(incidents).toHaveLength(1);
    }),
  );
});

describe("HqModeratorReactor resilience (t34/t35)", () => {
  const seatRunEvent = (
    type: "run.created" | "run.updated",
    status?: "running" | "completed" | "failed",
    runId = "run-seat-1",
  ) => ({
    type,
    threadId: seatThreadId,
    payload: {
      id: runId,
      threadId: seatThreadId,
      ...(status === undefined ? {} : { status }),
      providerSessionId: "session-seat",
      createdAt: 0,
      updatedAt: 0,
    },
  });

  const failureRows = (harness: ReturnType<typeof makeHarness>) =>
    (harness.registry().messages ?? []).filter((row) => row.id.startsWith("hq-mod-failure:"));

  const proposedTask: HqTaskSetting = {
    id: "task-proposed-1",
    title: "Draft release notes",
    roomId: "g1",
    agentKey: "mod",
    status: "proposed",
  };

  it.effect(
    "t34: a failed moderator turn signals the inbox and makes the proposed task retryable",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          registry: registryWith({ tasks: [proposedTask] }),
          seatProvisioned: true,
        });
        yield* runDomainEvents(harness, [triggerRow()]);
        yield* harness.publishDomainEvent(seatRunEvent("run.updated", "failed"));
        yield* drain;
        // First retry after 1.5s backoff, with a serialized queue_after_active dispatch.
        yield* TestClock.adjust("2 seconds");
        yield* drain;
        expect(harness.seatRounds).toHaveLength(2);
        yield* harness.publishDomainEvent(
          seatRunEvent("run.updated", "failed", "run-seat-1-retry-1"),
        );
        yield* drain;
        // Second retry after 3s backoff.
        yield* TestClock.adjust("4 seconds");
        yield* drain;
        expect(harness.seatRounds).toHaveLength(3);
        yield* harness.publishDomainEvent(
          seatRunEvent("run.updated", "failed", "run-seat-1-retry-2"),
        );
        yield* drain;

        const failures = failureRows(harness);
        expect(failures).toHaveLength(1);
        expect(failures[0]?.id).toBe("hq-mod-failure:g1:row-1:task-proposed-1");
        expect(failures[0]?.attention).toBe(true);
        expect(failures[0]?.body).toContain("failed");
        expect(harness.registry().tasks.find((t) => t.id === "task-proposed-1")?.status).toBe(
          "failed",
        );
        expect(harness.seatRounds).toHaveLength(3);
        expect(harness.seatRounds.slice(1).map((round) => round.dispatchMode)).toEqual([
          "queue_after_active",
          "queue_after_active",
        ]);
      }),
  );

  it.effect("t34: a successful retry settles the watchdog and writes no failure row", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        registry: registryWith({ tasks: [proposedTask] }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(harness, [triggerRow()]);
      yield* harness.publishDomainEvent(seatRunEvent("run.updated", "failed"));
      yield* drain;
      yield* TestClock.adjust("2 seconds");
      yield* drain;
      yield* harness.publishDomainEvent(
        seatRunEvent("run.updated", "completed", "run-seat-1-retry-1"),
      );
      yield* drain;
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(harness.seatRounds).toHaveLength(2);
      expect(failureRows(harness)).toHaveLength(0);
      expect(
        (harness.registry().messages ?? []).some((row) => row.id.startsWith("mod-stuck:")),
      ).toBe(false);
      expect(harness.registry().tasks.find((t) => t.id === proposedTask.id)?.status).toBe(
        "proposed",
      );
    }),
  );

  it.effect("t34: a web-retried failed task dispatches once through the existing path", () =>
    Effect.gen(function* () {
      const retryTask: HqTaskSetting = {
        ...proposedTask,
        id: "task-retry-1",
        retryOf: proposedTask.id,
        status: "proposed",
      };
      const harness = makeHarness({
        registry: registryWith({ tasks: [proposedTask, retryTask] }),
        seatProvisioned: true,
      });
      yield* runDomainEvents(harness, []);
      yield* TestClock.adjust("2 seconds");
      yield* drain;
      expect(harness.dispatched).toHaveLength(1);
      expect(harness.dispatched[0]?.task.id).toBe("task-retry-1");
      expect(harness.registry().tasks.find((t) => t.id === "task-retry-1")?.status).toBe("running");
      yield* TestClock.adjust("10 seconds");
      yield* drain;
      expect(harness.dispatched).toHaveLength(1);
      expect(failureRows(harness)).toHaveLength(0);
    }),
  );

  const hostRegistry: HqRegistry = {
    ...baseRegistry,
    rooms: [
      {
        id: "g1",
        kind: "group",
        name: "Host Room",
        threadId: roomThreadId,
        memberKeys: ["mod"],
        observerKeys: [],
      },
    ],
  };

  const roomThreadEvent = (status: "completed" | "failed", runId = "run-room-1") => ({
    type: "run.updated",
    threadId: roomThreadId,
    payload: {
      id: runId,
      threadId: roomThreadId,
      status,
      providerSessionId: "session-room",
      createdAt: 0,
      updatedAt: 0,
    },
  });

  const reminderRows = (harness: ReturnType<typeof makeHarness>) =>
    (harness.registry().messages ?? []).filter((row) => row.id.startsWith("hq-mod-host-reminder:"));

  it.effect("t35: a host-moderated room thread ending without a task emits one reminder", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: hostRegistry, seatProvisioned: true });
      yield* runDomainEvents(harness, [], [roomThreadEvent("completed")]);
      yield* harness.publishDomainEvent(roomThreadEvent("completed", "run-room-1"));
      yield* drain;
      const reminders = reminderRows(harness);
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.id).toBe("hq-mod-host-reminder:g1:run:run-room-1");
      expect(reminders[0]?.attention).toBe(true);
      expect(reminders[0]?.body).toContain("ended without creating a task");
      expect(harness.seatRounds).toHaveLength(0);
      expect(harness.dispatched).toHaveLength(0);
    }),
  );

  it.effect("t35: a failed host-moderated room thread emits a reminder", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: hostRegistry, seatProvisioned: true });
      yield* runDomainEvents(harness, [], [roomThreadEvent("failed")]);
      const reminders = reminderRows(harness);
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.body).toContain("failed");
      expect(harness.seatRounds).toHaveLength(0);
      expect(harness.dispatched).toHaveLength(0);
    }),
  );

  it.effect("t35: a host-moderated room with a task does not emit an end reminder", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        registry: { ...hostRegistry, tasks: [dispatchTask({ status: "running" })] },
        seatProvisioned: true,
      });
      yield* runDomainEvents(harness, [], [roomThreadEvent("completed")]);
      expect(reminderRows(harness)).toHaveLength(0);
      expect(harness.seatRounds).toHaveLength(0);
    }),
  );

  it.effect("t35: host task rows only auto-dispatch behind the default-off opt-in flag", () =>
    Effect.gen(function* () {
      const previous = currentHostAutoDispatchFlag();
      yield* Effect.sync(() => setHostAutoDispatchFlag(undefined));
      yield* Effect.gen(function* () {
        const off = makeHarness({ registry: hostRegistry, seatProvisioned: true });
        yield* runDomainEvents(off, [triggerRow({ id: "row-task", kind: "task" })]);
        expect(reminderRows(off)).toHaveLength(1);
        expect(off.dispatched).toHaveLength(0);
        expect(off.registry().tasks ?? []).toHaveLength(0);

        yield* Effect.sync(() => setHostAutoDispatchFlag("1"));
        const on = makeHarness({ registry: hostRegistry, seatProvisioned: true });
        yield* runDomainEvents(on, [triggerRow({ id: "row-task", kind: "task" })]);
        expect(reminderRows(on)).toHaveLength(0);
        expect(on.dispatched).toHaveLength(1);
        expect(on.registry().tasks ?? []).toHaveLength(1);
      }).pipe(Effect.ensuring(Effect.sync(() => setHostAutoDispatchFlag(previous))));
    }),
  );
});
