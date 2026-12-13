// @effect-diagnostics nodeBuiltinImport:off - the scripted-seat test reads its ndjson fixture from disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HQ_MESSAGE_CAP_PER_ROOM,
  HQ_MIRROR_ROW_PREFIX,
  HQ_MUTE_WINDOW_MS,
  HQ_UNPROVISIONED_SEAT_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  hqRegistrySetTaskStatus,
  hqRoomMutedAgentKeys,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqTaskSetting,
  type OrchestrationV2DomainEvent,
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
import * as HqMirrorBridge from "../mcp/toolkits/hq/HqMirrorBridge.ts";
import {
  HQ_BRAINSTORM_MAX_ROUNDS,
  BRAINSTORM_ROUND_OBS_ID_PREFIX,
} from "../mcp/toolkits/hq/brainstorm.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { HqModeratorReactor, layer as reactorLayer } from "./HqModeratorReactor.ts";

/**
 * HqFlagshipE2E: server-side end-to-end pass over the t18 HQ flagship (Steps 10-16),
 * driving the moderator reactor, real HQ handlers and the mirror bridge through
 * scripted seat rounds (AC-13). The scenario-to-acceptance map lives in the
 * it.effect titles below; GUI-side ACs (10/12/27) live in the capabilities/web suites.
 */

const seatThreadId = ThreadId.make("server:hq-moderator-seat:mod");
const seatCodexThreadId = ThreadId.make("server:hq-moderator-seat:codex");
const seatClaudeThreadId = ThreadId.make("server:hq-moderator-seat:claude");
const roomThreadId = ThreadId.make("mcp:room-g1");
const roomTwoThreadId = ThreadId.make("mcp:room-g2");
const directRoomThreadId = ThreadId.make("mcp:direct-d1");
const environmentId = EnvironmentId.make("environment:hq");

const drain: Effect.Effect<void> = Effect.repeat(Effect.yieldNow, { times: 30 }).pipe(
  Effect.asVoid,
);

const moderatorAgent: HqAgentSetting = {
  key: "mod",
  name: "Moderator",
  shortName: "Mod",
  seatThreadId: HQ_UNPROVISIONED_SEAT_THREAD_ID,
  model: "codex/gpt-5.1-codex-max",
  color: "#123456",
};

const codexAgent: HqAgentSetting = {
  key: "codex",
  name: "Codex",
  shortName: "CX",
  seatThreadId: seatCodexThreadId,
  model: "codex/gpt-5.1-codex-max",
  color: "#654321",
};

const claudeAgent: HqAgentSetting = {
  key: "claude",
  name: "Claude",
  shortName: "CL",
  seatThreadId: seatClaudeThreadId,
  model: "claude/claude-code",
  color: "#321123",
};

const baseRegistry: HqRegistry = {
  agents: [moderatorAgent, codexAgent, claudeAgent],
  rooms: [
    {
      id: "g1",
      kind: "group",
      name: "Group One",
      threadId: roomThreadId,
      memberKeys: ["mod", "codex", "claude"],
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

const twoRoomRegistry: HqRegistry = {
  ...baseRegistry,
  rooms: [
    ...baseRegistry.rooms,
    {
      id: "g2",
      kind: "group",
      name: "Group Two",
      threadId: roomTwoThreadId,
      memberKeys: ["mod", "codex", "claude"],
      ownerKey: "mod",
      observerKeys: [],
    },
  ],
};

const registryWith = (overrides: Partial<HqRegistry>): HqRegistry => ({
  ...baseRegistry,
  ...overrides,
});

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
  /** Caller seat: whose seat thread the tool calls run from (default "mod"). */
  readonly callerAgentKey?: "mod" | "codex" | "claude";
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
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-e2e-" }).pipe(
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
  const roomProjectIds = options.roomProjectIds ?? ["mcp:room-g1", "mcp:room-g2", "mcp:direct-d1"];
  for (const id of roomProjectIds) {
    projections.set(id, idleThreadProjection(liveThreadShell(ThreadId.make(id))));
  }
  const callerThread =
    options.callerAgentKey === "codex"
      ? seatCodexThreadId
      : options.callerAgentKey === "claude"
        ? seatClaudeThreadId
        : seatThreadId;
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
    getThreadShell: () => Effect.succeed(liveThreadShell(callerThread)),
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

  // Leaves first, server services merged in, then the reactor layered on top (mergeAll).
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
        threadId: callerThread,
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
  "hq-flagship-e2e-s1.ndjson",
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

type ScriptToolId =
  | "t3_hq_read"
  | "t3_hq_post"
  | "t3_hq_membership_request"
  | "t3_hq_task_update"
  | "t3_hq_threads"
  | "t3_hq_thread_memory"
  | "t3_hq_observe_write"
  | "t3_hq_task_create"
  | "t3_hq_dispatch"
  | "t3_hq_scoop";

const callTool = (toolkit: ToolkitInstance, tool: ScriptToolId, args: Record<string, unknown>) =>
  toolkit.handle(tool, { environmentId, ...args } as unknown as Schema.Json).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => (parts.at(-1)?.result ?? {}) as Record<string, unknown>),
  );

/**
 * Runs the fixture steps through the real handlers. Unlike the reactor suite's
 * runner, task ids are captured positionally too ($taskId1, $taskId2, ...) so a
 * multi-task fixture can reference the first create from later steps.
 */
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
      if (typeof result.taskId === "string") {
        const created = results.filter((entry) => typeof entry.taskId === "string").length;
        vars[`taskId${created}`] = result.taskId;
        vars.taskId = result.taskId;
      }
    }
    return results;
  });

const runScriptedToolbox = <A, E, R>(
  harness: Harness,
  body: (toolkit: ToolkitInstance) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* HqToolkit;
    return yield* body(toolkit);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(Layer.provideMerge(harness.layer)),
    ),
  );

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

const roomRows = (registry: HqRegistry, roomId: string): Array<HqMessageSetting> =>
  (registry.messages ?? []).filter((row) => row.roomId === roomId);

describe("HqFlagshipE2E", () => {
  it.effect("S1 flagship scripted flow (AC-01/02/05/13/16)", () =>
    Effect.gen(function* () {
      const steps = yield* loadScript;
      const trigger = triggerRow({ id: "row-e2e-1" });
      const harness = makeHarness({ registry: registryWith({ messages: [trigger] }) });
      const vars: Record<string, string> = {};
      let triggerResults: Array<Record<string, unknown>> = [];
      let synthesisResults: Array<Record<string, unknown>> = [];
      yield* Effect.gen(function* () {
        const reactor = yield* HqModeratorReactor;
        const toolkit = yield* HqToolkit;
        const events = yield* HqRegistryEvents;
        yield* reactor.start();
        yield* drain;
        yield* events.publish({ type: "message", row: trigger });
        yield* drain;
        triggerResults = yield* runScriptPhase(
          toolkit,
          steps.filter((step) => step.phase === "trigger"),
          vars,
        );
        yield* drain;
        // Dispatch persisted the running state before the child run completes.
        expect(harness.registry().tasks.find((task) => task.id === vars.taskId1)?.status).toBe(
          "running",
        );
        const child = harness.handlerChildren[0];
        if (child === undefined) {
          return yield* Effect.die("scripted dispatch produced no child thread");
        }
        yield* harness.publishDomainEvent(runEvent(child, "run-e2e-1", "completed"));
        yield* drain;
        synthesisResults = yield* runScriptPhase(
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

      // AC-01: the mention bootstraps the seat and runs one scoped round.
      expect(harness.creates).toHaveLength(1);
      expect(harness.creates[0]?.threadId).toBe("server:hq-moderator-seat:mod");
      expect(harness.seatRounds[0]?.text).toContain("Act on this trigger");
      expect(harness.seatRounds[0]?.text).toContain("@mod please look at this");

      // AC-13: the scripted seat drove real handlers; exactly one user row exists.
      const userRows = roomRows(harness.registry(), "g1").filter((row) => row.authorKey === "user");
      expect(userRows).toHaveLength(1);

      // AC-02: a dispatch for an unknown task id is refused and never touches the board.
      const unknownDispatch = triggerResults[1];
      expect(unknownDispatch?.accepted).toBe(false);
      expect(String(unknownDispatch?.reason)).toContain("task not found");
      const unblockedDispatch = triggerResults[2];
      expect(unblockedDispatch?.accepted).toBe(true);

      // AC-16: the child prompt is scoped to its own task, not the sibling's.
      expect(harness.dispatched).toHaveLength(1);
      expect(harness.dispatched[0]?.agent.key).toBe("codex");
      expect(harness.dispatched[0]?.prompt).not.toContain("settings skeleton");
      const taskOne = harness.registry().tasks.find((task) => task.id === vars.taskId1);
      expect(taskOne?.providerRef).toBe(harness.handlerChildren[0]);

      // AC-26 legal move persisted by task_update in the synthesis phase.
      expect(synthesisResults[0]?.accepted).toBe(true);
      expect(taskOne?.resultRef).toBe("file://results/login-spec.md");

      // AC-05: the synthesis card lands in the room log and closes the round.
      const synthesisCard = roomRows(harness.registry(), "g1").find((row) =>
        row.body.includes("Login revamp synthesis"),
      );
      expect(synthesisCard?.authorKey).toBe("mod");
      expect(synthesisCard?.body).toContain("Overall");
      expect(harness.seatRounds[1]?.text).toContain("Batch synthesis");
      expect(harness.seatRounds[1]?.text).toContain("Post the synthesis card");
      expect(
        roomRows(harness.registry(), "g1").filter((row) => row.id.startsWith("hq-mod-incident:")),
      ).toHaveLength(0);
    }),
  );

  it.effect("S2 refuses dispatch behind an unfinished dependency chain (AC-04)", () =>
    Effect.gen(function* () {
      const done = dispatchTask({ id: "task-a", status: "done", resultRef: "file://a.md" });
      const mid = dispatchTask({
        id: "task-b",
        title: "Mid chain task",
        providerRef: "server:hq-dispatch:task-b:mod",
        dependsOn: ["task-a"],
      });
      const last = dispatchTask({
        id: "task-c",
        title: "Chain end task",
        providerRef: "server:hq-dispatch:task-c:mod",
        dependsOn: ["task-b"],
      });
      const harness = makeHarness({
        registry: registryWith({ tasks: [done, mid, last] }),
        seatProvisioned: true,
      });
      const results = yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const refused = yield* callTool(toolkit, "t3_hq_dispatch", {
            roomId: "g1",
            taskId: "task-c",
          });
          const first = yield* callTool(toolkit, "t3_hq_dispatch", { taskId: "task-b" });
          const moved = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId: "task-b",
            status: "done",
            resultRef: "file://b.md",
          });
          expect(moved.accepted).toBe(true);
          const allowed = yield* callTool(toolkit, "t3_hq_dispatch", { taskId: "task-c" });
          return [refused, first, allowed];
        }),
      );
      expect(results[0]?.accepted).toBe(false);
      expect(String(results[0]?.reason)).toContain("task-b");
      expect(results[1]?.accepted).toBe(true);
      expect(results[2]?.accepted).toBe(true);
      // AC-02: every decision is auditable; the refusals never touched task state.
      const states = Object.fromEntries(
        harness.registry().tasks.map((task) => [task.id, task.status]),
      );
      expect(states["task-c"]).toBe("running");
      expect(harness.dispatched.map((entry) => entry.task.id)).toEqual(["task-b", "task-c"]);
    }),
  );

  it.effect("S3 state machine gates and reassign semantics (AC-06/23/26)", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ seatProvisioned: true });
      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const created = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "Gate the payments flow",
            agentKey: "claude",
          });
          expect(created.accepted).toBe(true);
          const taskId = String(created.taskId);

          // AC-26: proposed -> done skips the machine and is refused without writes.
          const skip = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "done",
            resultRef: "file://x.md",
          });
          expect(skip.accepted).toBe(false);
          expect(harness.registry().tasks[0]?.status).toBe("proposed");

          const approve = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "approved",
          });
          expect(approve.accepted).toBe(true);

          const running = yield* callTool(toolkit, "t3_hq_dispatch", { taskId });
          expect(running.accepted).toBe(true);

          // AC-23: running -> waiting_approval parks the task for human review.
          const parked = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "waiting_approval",
          });
          expect(parked.accepted).toBe(true);
          expect(harness.registry().tasks[0]?.status).toBe("waiting_approval");

          // AC-26: waiting_approval -> done is refused; the seat must resume first.
          const fromWait = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "done",
            resultRef: "file://y.md",
          });
          expect(fromWait.accepted).toBe(false);
          const resume = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "running",
            providerRef: String(harness.handlerChildren[0]),
          });
          expect(resume.accepted).toBe(true);
          const finish = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId,
            status: "done",
            resultRef: "file://payments.md",
          });
          expect(finish.accepted).toBe(true);
          expect(harness.registry().tasks[0]?.status).toBe("done");

          // AC-06: a proposed task reassigns silently (no dispatch), a running one
          // cancels the child and re-dispatches to the new assignee.
          const proposed = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "Draft the migration plan",
            agentKey: "codex",
          });
          const reassigned = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId: String(proposed.taskId),
            agentKey: "claude",
          });
          expect(reassigned.accepted).toBe(true);
          expect(reassigned.reassignedTo).toBe("claude");
          expect(harness.dispatched).toHaveLength(1);

          const second = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "Wire the telemetry export",
            agentKey: "codex",
          });
          yield* callTool(toolkit, "t3_hq_dispatch", { taskId: String(second.taskId) });
          const movesRunning = harness.dispatched.length;
          const runningReassign = yield* callTool(toolkit, "t3_hq_task_update", {
            taskId: String(second.taskId),
            agentKey: "claude",
          });
          expect(runningReassign.accepted).toBe(true);
          expect(harness.cancellations).toHaveLength(1);
          expect(harness.dispatched).toHaveLength(movesRunning + 1);
          const moved = harness.registry().tasks.find((task) => task.id === String(second.taskId));
          expect(moved?.agentKey).toBe("claude");
        }),
      );
    }),
  );

  it.effect("S4 direct room auto-dispatch vs group unmentioned rows (AC-24/25)", () =>
    Effect.gen(function* () {
      const directHarness = makeHarness({ registry: directRegistry });
      yield* runDomainEvents(directHarness, [
        triggerRow({
          id: "row-direct-e2e",
          roomId: "d1",
          kind: "text",
          body: "Please fix the flaky e2e",
          mentions: [],
        }),
      ]);
      // AC-24: a fresh user row in a direct room becomes a system task automatically.
      expect(directHarness.dispatched).toHaveLength(1);
      expect(directHarness.dispatched[0]?.task.id).toBe("task-hq-direct-d1-row-direct-e2e");
      expect(directHarness.dispatched[0]?.prompt).toContain("## User request");
      expect(directHarness.registry().tasks[0]?.createdBy).toBe("system");

      const replyHarness = makeHarness({ registry: directRegistry });
      yield* runDomainEvents(replyHarness, [
        triggerRow({
          id: "row-reply-e2e",
          roomId: "d1",
          kind: "text",
          mentions: [],
          replyToId: "mod-row-1",
        }),
      ]);
      expect(replyHarness.dispatched).toHaveLength(0);

      // AC-25: a plain group-room row without mentions triggers nothing.
      const groupHarness = makeHarness({ seatProvisioned: true });
      yield* runDomainEvents(groupHarness, [
        triggerRow({ id: "row-casual", kind: "text", mentions: [] }),
        systemRow({ id: "row-sys-e2e" }),
      ]);
      expect(groupHarness.seatRounds).toHaveLength(0);
      expect(groupHarness.registry().observations).toHaveLength(0);
    }),
  );

  it.effect("S5 watchdog escalates exactly once and never loops (AC-18/19)", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* runDomainEvents(harness, [triggerRow({ id: "row-stuck-e2e" })]);
      expect(harness.seatRounds).toHaveLength(1);
      const stuckCards = () =>
        roomRows(harness.registry(), "g1").filter((row) => row.id.startsWith("mod-stuck:"));
      // AC-18 boundary: 119s is silent, 120s fires one card.
      yield* TestClock.adjust("119 seconds");
      yield* drain;
      expect(stuckCards()).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      yield* drain;
      const cards = stuckCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]?.id).toBe("mod-stuck:row-stuck-e2e");
      expect(cards[0]?.attention).toBe(true);
      expect(cards[0]?.body).toContain("made no coordination progress for 120s.");
      // AC-19: escalation asks the user instead of retrying forever: a failed run
      // escalates immediately, and later events never mint a second card.
      yield* harness.publishDomainEvent(seatRunEvent("run.updated", "failed", "run-seat-9"));
      yield* drain;
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(stuckCards()).toHaveLength(1);
    }),
  );

  it.effect("S6 mute blocks post and dispatch, window BVA, retract restores (AC-20)", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ seatProvisioned: true });
      const nowMs = yield* Clock.currentTimeMillis;
      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const muted = yield* callTool(toolkit, "t3_hq_post", {
            roomId: "g1",
            body: "flooding the room",
            action: "mute",
            targetKey: "claude",
          });
          expect(muted.accepted).toBe(true);
          expect(muted.action).toBe("mute");

          // AC-20 dispatch gate: a task assigned to the muted contact is refused.
          const created = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "Muted assignee task",
            agentKey: "claude",
          });
          const refused = yield* callTool(toolkit, "t3_hq_dispatch", {
            taskId: String(created.taskId),
          });
          expect(refused.accepted).toBe(false);
          expect(String(refused.reason)).toContain("muted");

          // The moderator itself may still act while a contact is muted.
          const modStill = yield* callTool(toolkit, "t3_hq_post", {
            roomId: "g1",
            body: "moderator note during the mute",
          });
          expect(modStill.accepted).toBe(true);
        }),
      );

      // Window BVA on the pure predicate: inside the window muted, past it free.
      const messages = harness.registry().messages ?? [];
      expect(hqRoomMutedAgentKeys(messages, "g1", nowMs).has("claude")).toBe(true);
      expect(
        hqRoomMutedAgentKeys(messages, "g1", nowMs + HQ_MUTE_WINDOW_MS - 1).has("claude"),
      ).toBe(true);
      expect(
        hqRoomMutedAgentKeys(messages, "g1", nowMs + HQ_MUTE_WINDOW_MS + 1).has("claude"),
      ).toBe(false);

      // Retract lifts the mute: the same task dispatches afterwards.
      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const retracted = yield* callTool(toolkit, "t3_hq_post", {
            roomId: "g1",
            body: "lift the mute",
            action: "retract",
            targetKey: "claude",
          });
          expect(retracted.accepted).toBe(true);
          const created = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "Post-retract task",
            agentKey: "claude",
          });
          const allowed = yield* callTool(toolkit, "t3_hq_dispatch", {
            taskId: String(created.taskId),
          });
          expect(allowed.accepted).toBe(true);
        }),
      );
    }),
  );

  it.effect("S7 room log caps at the committed bound and archives the overflow (AC-21)", () =>
    Effect.gen(function* () {
      expect(HQ_MESSAGE_CAP_PER_ROOM).toBe(2000);
      const seeded: Array<HqMessageSetting> = Array.from(
        { length: HQ_MESSAGE_CAP_PER_ROOM },
        (_, index) => ({
          id: `seed-row-${index}`,
          roomId: "g1",
          authorKey: index % 2 === 0 ? "codex" : "claude",
          kind: "text",
          body: `historical note ${index}`,
          mentions: [],
          createdAt: index,
          delivery: "sent",
          attention: false,
        }),
      );
      const harness = makeHarness({
        registry: registryWith({ messages: seeded }),
        seatProvisioned: true,
      });
      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const posted = yield* callTool(toolkit, "t3_hq_post", {
            roomId: "g1",
            body: "the row that pushes the log past the cap",
          });
          expect(posted.accepted).toBe(true);
        }),
      );
      const rows = roomRows(harness.registry(), "g1");
      // AC-21: the log never exceeds the committed cap and the earliest row left
      // for the archive file (file oracle covered by the handlers/archive suite).
      expect(rows).toHaveLength(HQ_MESSAGE_CAP_PER_ROOM);
      expect(rows.some((row) => row.id === "seed-row-0")).toBe(false);
      expect(rows.some((row) => row.id === "seed-row-1")).toBe(true);
    }),
  );

  it.effect("S8 brainstorm scoop rounds honor selection, caps and sequence (AC-07/08/09)", () =>
    Effect.gen(function* () {
      const roundRows: Array<HqMessageSetting> = [
        triggerRow({
          id: "row-cl-1",
          authorKey: "claude",
          kind: "text",
          mentions: [],
          body: "claude idea one",
        }),
        triggerRow({
          id: "row-cx-1",
          authorKey: "codex",
          kind: "text",
          mentions: [],
          body: "codex idea one",
        }),
        triggerRow({
          id: "row-cl-2",
          authorKey: "claude",
          kind: "text",
          mentions: [],
          body: "claude idea two",
        }),
      ];
      const harness = makeHarness({
        registry: registryWith({ messages: roundRows }),
        seatProvisioned: true,
      });
      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          // AC-07: round 1 scoops nothing because there are no prior ideas yet.
          const first = yield* callTool(toolkit, "t3_hq_scoop", {
            roomId: "g1",
            round: 1,
            participantKeys: ["claude", "codex"],
          });
          expect(first).toMatchObject({ accepted: true, excerpts: [], nextRound: 2 });

          // AC-08/09: round 2 returns only the selected rows, each signed with its
          // author key and source row id.
          const second = yield* callTool(toolkit, "t3_hq_scoop", {
            roomId: "g1",
            round: 2,
            participantKeys: ["claude", "codex"],
            selectedRowIds: ["row-cl-1", "row-cx-1"],
          });
          expect(second.accepted).toBe(true);
          const excerpts = (second.excerpts ?? []) as Array<{
            agentKey: string;
            rowId: string;
            excerpt: string;
          }>;
          expect(excerpts).toHaveLength(2);
          expect(excerpts.map((entry) => entry.rowId).sort()).toEqual(["row-cl-1", "row-cx-1"]);
          expect(excerpts.every((entry) => entry.agentKey.length > 0)).toBe(true);
          expect(excerpts.every((entry) => entry.excerpt.length > 0)).toBe(true);

          // AC-08: rounds are sequential; skipping ahead is refused.
          const skip = yield* callTool(toolkit, "t3_hq_scoop", {
            roomId: "g1",
            round: 4,
            participantKeys: ["claude", "codex"],
            selectedRowIds: [],
          });
          expect(skip.accepted).toBeUndefined();
          expect(String(skip.message)).toContain("out of order");

          // AC-08: the ledger records each round as an observation.
          const ledger = harness
            .registry()
            .observations.filter((entry) => entry.id.startsWith(BRAINSTORM_ROUND_OBS_ID_PREFIX));
          expect(ledger.length).toBe(2);
        }),
      );
      expect(HQ_BRAINSTORM_MAX_ROUNDS).toBe(6);
    }),
  );

  it.effect("S9 two rooms run isolated threads with distinct dispatch targets (AC-03/16/17)", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: twoRoomRegistry, seatProvisioned: true });
      yield* runDomainEvents(
        harness,
        [
          triggerRow({ id: "row-g1", body: "@mod plan the g1 migration" }),
          triggerRow({ id: "row-g2", roomId: "g2", body: "@mod plan the g2 migration" }),
        ],
        [],
      );
      // AC-01: one seat, two scoped rounds.
      expect(harness.seatRounds).toHaveLength(2);
      // AC-03: each room's log only carries its own rows.
      expect(roomRows(harness.registry(), "g1").every((row) => row.id !== "row-g2")).toBe(true);
      expect(roomRows(harness.registry(), "g2").every((row) => row.id !== "row-g1")).toBe(true);
      expect(harness.seatRounds[0]?.text).not.toContain("plan the g2 migration");
      expect(harness.seatRounds[1]?.text).not.toContain("plan the g1 migration");

      yield* runScriptedToolbox(harness, (toolkit) =>
        Effect.gen(function* () {
          const one = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g1",
            title: "g1 migration spec",
            agentKey: "codex",
          });
          const two = yield* callTool(toolkit, "t3_hq_task_create", {
            roomId: "g2",
            title: "g2 migration spec",
            agentKey: "claude",
          });
          const dispatchOne = yield* callTool(toolkit, "t3_hq_dispatch", {
            taskId: String(one.taskId),
            prompt: "Spec the g1 migration only",
          });
          const dispatchTwo = yield* callTool(toolkit, "t3_hq_dispatch", {
            taskId: String(two.taskId),
            prompt: "Spec the g2 migration only",
          });
          expect(dispatchOne.accepted).toBe(true);
          expect(dispatchTwo.accepted).toBe(true);
        }),
      );
      // AC-17: the two subtasks run on distinct child threads (provider refs).
      const refs = harness.handlerChildren;
      expect(refs).toHaveLength(2);
      expect(new Set(refs).size).toBe(refs.length);
      // AC-16: neither child prompt leaks the other room's work.
      expect(harness.dispatched[0]?.prompt).not.toContain("g2");
      expect(harness.dispatched[1]?.prompt).not.toContain("g1");
    }),
  );

  it.effect("S13 the same fixture replays deterministically", () =>
    Effect.gen(function* () {
      const steps = yield* loadScript;
      const runOnce = () =>
        Effect.gen(function* () {
          const trigger = triggerRow({ id: "row-e2e-det" });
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
            if (child !== undefined) {
              yield* harness.publishDomainEvent(runEvent(child, "run-e2e-det", "completed"));
              yield* drain;
            }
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
          const registry = harness.registry();
          const normalizeTaskId = (text: string) =>
            text.replace(
              /task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
              "task-<uuid>",
            );
          return {
            seatRounds: harness.seatRounds.length,
            rows: roomRows(registry, "g1").map((row) => [row.authorKey, row.kind] as const),
            tasks: registry.tasks.map((task) => [task.agentKey ?? "", task.status] as const),
            observations: registry.observations.map((entry) => normalizeTaskId(entry.summary)),
          };
        });
      const first = yield* runOnce();
      const second = yield* runOnce();
      expect(second.seatRounds).toBe(first.seatRounds);
      expect(second.rows).toEqual(first.rows);
      expect(second.tasks).toEqual(first.tasks);
      expect(second.observations).toEqual(first.observations);
    }),
  );
});

describe("HqFlagshipE2E mirror bridge (AC-11/14/15)", () => {
  const bridgeThread = ThreadId.make("mcp:worker-bridge");
  const bridgeNowMs = Date.parse("2026-01-01T08:00:00.000Z");
  const bridgeNowIso = "2026-01-01T08:00:00.000Z";

  const bridgeRegistry: HqRegistry = {
    ...registryWith({}),
    tasks: [
      {
        ...dispatchTask({ id: "task-bridge-1", agentKey: "claude" }),
        parentContextId: "ctx-bridge",
        roomId: "g1",
        status: "running" as const,
      },
    ],
    contexts: [
      {
        id: "ctx-bridge",
        agentKey: "claude",
        roomId: "g1",
        threadId: bridgeThread,
        status: "running" as const,
      },
    ],
  };

  const bridgeEngineLayer = Layer.mock(Orchestrator.OrchestratorV2)({
    streamDomainEvents: Stream.empty,
    dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
  });

  const bridgeEvent = (type: string, payload: unknown): OrchestrationV2DomainEvent =>
    ({
      id: `ev-bridge-${type}`,
      threadId: bridgeThread,
      occurredAt: bridgeNowIso,
      type,
      payload,
    }) as unknown as OrchestrationV2DomainEvent;

  const assistantMessage = (id: string, text: string) => ({
    id,
    role: "assistant" as const,
    text,
    streaming: false,
    createdAt: bridgeNowIso,
    updatedAt: bridgeNowIso,
    runId: null,
    nodeId: null,
    attachments: [],
  });

  it.effect("S10 mirrors assistant messages as signed rows, one row per message", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: bridgeRegistry });
      yield* Effect.gen(function* () {
        const bridge = yield* HqMirrorBridge.HqMirrorBridge;
        yield* bridge.start();
        const message = assistantMessage("bridge-msg-1", "the skeleton build passed");
        yield* bridge.handle(bridgeEvent("message.updated", message));
        yield* bridge.handle(bridgeEvent("message.updated", message));
        yield* bridge.handle(
          bridgeEvent("run.updated", { id: "run-bridge-1", status: "completed" }),
        );
        yield* drain;
      }).pipe(
        Effect.provide(
          HqMirrorBridge.layer.pipe(
            Layer.provideMerge(bridgeEngineLayer),
            Layer.provideMerge(harness.layer),
          ),
        ),
      );
      const rows = roomRows(harness.registry(), "g1");
      // AC-11/14: the mirror row is signed by the worker and idempotent per message.
      const textRows = rows.filter((row) => row.id.startsWith(`${HQ_MIRROR_ROW_PREFIX}msg:`));
      expect(textRows).toHaveLength(1);
      expect(textRows[0]?.authorKey).toBe("claude");
      expect(textRows[0]?.authorThreadId).toBe(String(bridgeThread));
      expect(textRows[0]?.kind).toBe("text");
      expect(textRows[0]?.body).toBe("the skeleton build passed");
      // AC-15: the terminal run mirrors as its own card beside the text row.
      expect(rows.length).toBeGreaterThan(1);
    }),
  );

  it.effect("S10b stamps mirror rows with real timestamps under the test clock", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ registry: bridgeRegistry });
      yield* Effect.gen(function* () {
        const bridge = yield* HqMirrorBridge.HqMirrorBridge;
        yield* bridge.start();
        yield* bridge.handle(
          bridgeEvent("message.updated", assistantMessage("bridge-msg-2", "second mirror")),
        );
        yield* drain;
      }).pipe(
        Effect.provide(
          HqMirrorBridge.layer.pipe(
            Layer.provideMerge(bridgeEngineLayer),
            Layer.provideMerge(harness.layer),
          ),
        ),
      );
      const row = roomRows(harness.registry(), "g1").find((row) =>
        row.id.startsWith(`${HQ_MIRROR_ROW_PREFIX}msg:`),
      );
      expect(row?.createdAt).toBeGreaterThan(bridgeNowMs - 1);
    }),
  );
});
