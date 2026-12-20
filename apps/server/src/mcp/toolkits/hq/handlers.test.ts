// @effect-diagnostics nodeBuiltinImport:off - fault-injection tests sabotage and read the real archive files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  hqRoomDispatchTargets,
  hqRoomModeratorKey,
  hqRegistrySetTaskStatus,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ServerSettingsError,
  ThreadId,
  type HqMessageSetting,
  type HqRegistry,
  type HqTaskSetting,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as HqHandlers from "./handlers.ts";
import { HqDispatchService, type HqCancelInput, type HqDispatchInput } from "./dispatch.ts";
import { runModerator } from "./moderator.ts";
import { HqToolkit } from "./tools.ts";
import {
  hqTaskAttemptCount,
  normalizeRegistryAttempts,
  persistRegistryChange,
} from "./registryWrite.ts";
import { archiveFilePath } from "./messageArchive.ts";
import {
  bridgeOff,
  ClaudeMemClient,
  type ClaudeMemClientShape,
  type MemoryObservation,
} from "./ClaudeMemClient.ts";

const environmentId = EnvironmentId.make("environment:hq");
const DSH_SEAT = ThreadId.make("mcp:seat-dsh");
const CLAUDE_SEAT = ThreadId.make("mcp:seat-claude");
const CODEX_SEAT = ThreadId.make("mcp:seat-codex");

const baseRegistry: HqRegistry = {
  agents: [
    {
      key: "dsh",
      name: "DeepSeek Harness",
      shortName: "DSH",
      seatThreadId: DSH_SEAT,
      model: "deepseek-v4",
      color: "#4356ff",
    },
    {
      key: "claude",
      name: "Claude Code",
      shortName: "Claude",
      seatThreadId: CLAUDE_SEAT,
      model: "claude-opus",
      color: "#d97706",
    },
  ],
  rooms: [
    {
      id: "g1",
      kind: "group",
      name: "Group One",
      threadId: ThreadId.make("mcp:room-g1"),
      memberKeys: ["dsh"],
      ownerKey: "dsh",
      observerKeys: ["claude"],
    },
  ],
  membershipRequests: [],
  tasks: [],
  contexts: [],
  internalMessages: [],
  events: [],
  observations: [],
};

const makeLayer = (
  registry: HqRegistry,
  callerThread: ThreadId,
  memory: ClaudeMemClientShape = bridgeOff,
  options: {
    /** null: the transport carries no project, which is what every production session looks like. */
    readonly transportProject?: ProjectId | null;
    /** Overrides the shell a seat thread resolves to; null models a seat that was never launched. */
    readonly seatShell?: (threadId: ThreadId) => ReturnType<typeof liveThreadShell> | null;
  } = {},
) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = registry;
  const dispatched: Array<HqDispatchInput> = [];
  const cancellations: Array<HqCancelInput> = [];
  const transportProject =
    options.transportProject === undefined
      ? ProjectId.make("project:hq")
      : options.transportProject;
  // A HqDispatchService stub: records each dispatch/cancel and simulates the NC1
  // approve→running transition and the cancellation record. Child ids are assignee-scoped
  // (server:hq-dispatch:<task>:<agent>) to match the real derivation. Never spawns a real thread.
  const dispatchStub = Layer.succeed(HqDispatchService, {
    dispatchTask: (input: HqDispatchInput) =>
      Effect.sync(() => {
        const childThreadId = ThreadId.make(
          `server:hq-dispatch:${input.task.id}:${input.agent.key}`,
        );
        // Model the real service's hasReceipt idempotency: a repeat dispatch of the same
        // (task, assignee) derives the same child and does not spawn a second thread.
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
  return {
    written,
    dispatched,
    cancellations,
    layer: Layer.mergeAll(
      Layer.succeed(ClaudeMemClient, memory),
      ThreadCommandExecutor.layer,
      dispatchStub,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:hq",
        ...(transportProject === null ? {} : { projectId: transportProject }),
        thread: {
          threadId: callerThread,
          providerSessionId: "provider:hq",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId: ThreadId) =>
          Effect.succeed(
            options.seatShell ? options.seatShell(threadId) : liveThreadShell(callerThread),
          ),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.sync(() => ({ hqRegistry: current }) as unknown as ServerSettings),
        updateSettings: (patch: ServerSettingsPatch) =>
          Effect.sync(() => {
            written.push(patch);
            if (patch.hqRegistry !== undefined) current = patch.hqRegistry;
            return { hqRegistry: current } as unknown as ServerSettings;
          }),
      }),
    ),
  };
};

// Server-side services the HQ handlers resolve: projection store (read fallback, panorama,
// presence), crypto for ids, state dir for the archive. The provider-session tables mirror
// migrations 055_OrchestrationV2 + OrchestrationV2/ProviderSessionBindings (+ Foundation
// driver/instance columns), so onlineSeatKeys joins the schema production writes.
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

const provideHq = <R, E, RX>(layer: Layer.Layer<R, E, RX>) =>
  Effect.provide(
    McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(hqServerLayer),
    ),
  );

it.effect("read reports the caller seat and every identity, room and pending request", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_read">>[1]) =>
        toolkit.handle("t3_hq_read", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId })).toMatchObject({
        environmentId,
        callerSeat: { key: "dsh", isCaller: true },
        agents: [
          { key: "dsh", isCaller: true },
          { key: "claude", isCaller: false },
        ],
        rooms: [{ id: "g1", kind: "group", memberKeys: ["dsh"], callerRole: "owner" }],
        membershipRequests: [],
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("read reports each seat's self-edit answer, defaulting to its harness", () =>
  Effect.gen(function* () {
    const none: HqRegistry["agents"][number] = {
      ...baseRegistry.agents[1]!,
      capabilities: {
        nativeSession: true,
        resume: true,
        importSession: true,
        streaming: true,
        approvals: true,
        selfEdit: "none",
      },
    };
    const { layer } = makeLayer(
      { ...baseRegistry, agents: [baseRegistry.agents[0]!, none] },
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_read">>[1]) =>
        toolkit.handle("t3_hq_read", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({ environmentId });
      if (result === undefined || !("agents" in result)) throw new Error("expected a read result");
      expect(result.agents.map((agent) => [agent.key, agent.selfEdit])).toEqual([
        ["dsh", "harness-native"],
        ["claude", "none"],
      ]);
      expect(result.callerSeat?.selfEdit).toBe("harness-native");
    }).pipe(provideHq(layer));
  }),
);

it.effect("read reports an observer caller its read-only role", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_read">>[1]) =>
        toolkit.handle("t3_hq_read", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId })).toMatchObject({
        callerSeat: { key: "claude", isCaller: true },
        rooms: [{ id: "g1", callerRole: "observer" }],
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("read without a seat thread is refused", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, ThreadId.make("mcp:plain-thread"));
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_read">>[1]) =>
        toolkit.handle("t3_hq_read", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      // R6: a caller that is not a registered seat has no HQ credentials to read with.
      const result = yield* call({ environmentId });
      expect(result).toMatchObject({
        code: "invalid_request",
        message: "caller thread is not an HQ seat",
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("a seat joins a group it is not in, recording exactly one pending request", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_membership_request">>[1]) =>
        toolkit.handle("t3_hq_membership_request", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({ environmentId, roomId: "g1", note: "bringing build updates" });
      expect(result).toMatchObject({ accepted: true, agentKey: "claude", roomId: "g1" });
      expect(written).toHaveLength(1);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      expect(stored.membershipRequests).toHaveLength(1);
      expect(stored.membershipRequests[0]).toMatchObject({
        roomId: "g1",
        agentKey: "claude",
        requestedBy: "claude",
        state: "pending",
      });
      expect(stored.rooms[0]).toMatchObject({ id: "g1", memberKeys: ["dsh"] });
    }).pipe(provideHq(layer));
  }),
);

it.effect("members and duplicate pendings are refused without writes", () =>
  Effect.gen(function* () {
    const withPending: HqRegistry = {
      ...baseRegistry,
      membershipRequests: [
        {
          id: "r1",
          roomId: "g1",
          agentKey: "claude",
          requestedBy: "user",
          state: "pending",
          ts: 1,
        },
      ],
    };
    const { layer, written } = makeLayer(withPending, CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_membership_request">>[1]) =>
        toolkit.handle("t3_hq_membership_request", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, roomId: "g1" })).toMatchObject({
        accepted: false,
        reason: "a pending request for this room already exists",
        pendingCount: 1,
      });
      expect(written).toHaveLength(0);
    }).pipe(provideHq(layer));
    const asMember = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_membership_request">>[1]) =>
        toolkit.handle("t3_hq_membership_request", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, roomId: "g1" })).toMatchObject({
        accepted: false,
        agentKey: "dsh",
        roomId: "g1",
        reason: "already a member of this room",
      });
    }).pipe(provideHq(asMember.layer));
    expect(asMember.written).toHaveLength(0);
  }),
);

it.effect("a caller thread that is not a seat is refused before touching settings", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, ThreadId.make("mcp:plain-thread"));
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_membership_request">>[1]) =>
        toolkit.handle("t3_hq_membership_request", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, roomId: "g1" })).toMatchObject({
        accepted: false,
        reason: "caller thread is not an HQ seat",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

const taskFixture = (overrides: Partial<HqRegistry["tasks"][number]>): HqRegistry => ({
  ...baseRegistry,
  tasks: [
    {
      id: "tk-1",
      roomId: "g1",
      agentKey: "dsh",
      title: "probe branch",
      branch: "feat/task-1",
      status: "approved",
      ...overrides,
    },
  ],
});

// A third seat, "codex", who is a member of g1 but neither its moderator (dsh) nor the owner of
// the task under test — used to prove a non-moderator non-owner may not move a foreign task.
const codexMemberFixture = (): HqRegistry => ({
  ...baseRegistry,
  agents: [
    baseRegistry.agents[0]!,
    baseRegistry.agents[1]!,
    {
      key: "codex",
      name: "Codex",
      shortName: "Codex",
      seatThreadId: CODEX_SEAT,
      model: "codex",
      color: "#10a37f",
    },
  ],
  rooms: [
    {
      ...baseRegistry.rooms[0]!,
      memberKeys: ["dsh", "codex"],
    } as (typeof baseRegistry.rooms)[number],
  ],
  tasks: [
    {
      id: "tk-1",
      roomId: "g1",
      agentKey: "claude",
      title: "probe branch",
      branch: "feat/task-1",
      status: "approved",
    },
  ],
});

// g2 is moderated by claude; dsh (g1's moderator) must not reach into it.
const crossRoomFixture = (): HqRegistry => ({
  ...baseRegistry,
  rooms: [
    baseRegistry.rooms[0]!,
    {
      id: "g2",
      kind: "group",
      name: "Group Two",
      threadId: ThreadId.make("mcp:room-g2"),
      memberKeys: ["claude"],
      ownerKey: "claude",
      observerKeys: [],
    },
  ],
  tasks: [
    {
      id: "tk-1",
      roomId: "g2",
      agentKey: "claude",
      title: "g2 task",
      branch: "feat/g2-1",
      status: "approved",
    },
  ],
});

it.effect("a seat dispatches its own task into running and the ledger records it", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(taskFixture({}), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "mcp:d-1" }),
      ).toMatchObject({ accepted: true, agentKey: "dsh", taskId: "tk-1", status: "running" });
      expect(written).toHaveLength(1);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      expect(stored.tasks[0]).toMatchObject({
        id: "tk-1",
        status: "running",
        providerRef: "mcp:d-1",
      });
      expect(stored.events).toHaveLength(1);
      expect(stored.events[0]).toMatchObject({
        roomId: "g1",
        kind: "dispatch",
        actorId: "user",
        payloadRef: "task:tk-1",
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("foreign tasks, observer rooms and illegal moves are refused without writes", () =>
  Effect.gen(function* () {
    const foreign = makeLayer(codexMemberFixture(), CODEX_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "x" }),
      ).toMatchObject({
        accepted: false,
        reason: "only the owning seat or the room moderator may move this task",
      });
    }).pipe(provideHq(foreign.layer));
    expect(foreign.written).toHaveLength(0);

    const observer = makeLayer(taskFixture({ agentKey: "claude" }), CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "x" }),
      ).toMatchObject({
        accepted: false,
        reason: "observer seats cannot dispatch into this room",
      });
    }).pipe(provideHq(observer.layer));
    expect(observer.written).toHaveLength(0);

    const done = makeLayer(taskFixture({ status: "done", resultRef: "pr:1" }), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1", status: "running" })).toMatchObject({
        accepted: false,
        reason: "cannot move task from done to running",
      });
    }).pipe(provideHq(done.layer));
    expect(done.written).toHaveLength(0);
  }),
);

it.effect("a moderator moves another member's task into running (AC-19)", () =>
  Effect.gen(function* () {
    // DSH moderates g1; the task is owned by claude. The moderator may still move it.
    const { layer, written } = makeLayer(taskFixture({ agentKey: "claude" }), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "mcp:d-2" }),
      ).toMatchObject({
        accepted: true,
        agentKey: "dsh",
        taskId: "tk-1",
        status: "running",
      });
      expect(written).toHaveLength(1);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      expect(stored.tasks[0]).toMatchObject({
        id: "tk-1",
        status: "running",
        providerRef: "mcp:d-2",
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("a moderator may not move a task in a room it does not moderate (AC-19)", () =>
  Effect.gen(function* () {
    // dsh moderates g1, but tk-1 lives in g2 (moderated by claude) — refused, no write.
    const { layer, written } = makeLayer(crossRoomFixture(), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "x" }),
      ).toMatchObject({
        accepted: false,
        reason: "only the owning seat or the room moderator may move this task",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

const cycleTask = (id: string, dependsOn?: ReadonlyArray<string>): HqTaskSetting => ({
  id,
  title: id,
  roomId: "g1",
  status: "proposed",
  ...(dependsOn === undefined ? {} : { dependsOn }),
});

it("wouldCreateCycle catches self, two- and three-task cycles and lets a DAG through (AC-22)", () => {
  // A -> A (self dependency).
  expect(HqHandlers.wouldCreateCycle([], { id: "A", dependsOn: ["A"] })).toBe(true);
  // A -> B -> A (two-task cycle).
  expect(HqHandlers.wouldCreateCycle([cycleTask("B", ["A"])], { id: "A", dependsOn: ["B"] })).toBe(
    true,
  );
  // A -> B -> C -> A (three-task cycle).
  expect(
    HqHandlers.wouldCreateCycle([cycleTask("B", ["C"]), cycleTask("C", ["A"])], {
      id: "A",
      dependsOn: ["B"],
    }),
  ).toBe(true);
  // A -> B -> C with no back edge: a DAG, not a cycle.
  expect(
    HqHandlers.wouldCreateCycle([cycleTask("B", ["C"]), cycleTask("C")], {
      id: "A",
      dependsOn: ["B"],
    }),
  ).toBe(false);
});

it.effect("the moderator creates a decomposed task card and subtasks hang off the main task", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_create">>[1]) =>
        toolkit.handle("t3_hq_task_create", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({
        environmentId,
        roomId: "g1",
        title: "Ship the report",
        body: "assemble it",
        subtasks: [
          { title: "draft", agentKey: "dsh", reason: "writes well" },
          { title: "review", agentKey: "claude", reason: "sharp eye" },
        ],
      });
      expect(result).toMatchObject({
        accepted: true,
        agentKey: "dsh",
        roomId: "g1",
        status: "proposed",
      });
      expect(written).toHaveLength(1);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      // The main task plus its two subtasks.
      expect(stored.tasks).toHaveLength(3);
      const mainId = stored.tasks.find((task) => task.title === "Ship the report")?.id;
      expect(stored.tasks.find((task) => task.title === "Ship the report")).toMatchObject({
        status: "proposed",
        dispatchOrigin: "moderator",
        createdBy: "dsh",
      });
      const subs = stored.tasks.filter((task) => task.title !== "Ship the report");
      expect(subs.map((task) => task.dependsOn)).toEqual([[mainId], [mainId]]);
      // The decomposition card is posted by the moderator and names each assignee + reason.
      const card = (stored.messages ?? []).find((message) => message.id === `card-${mainId}`);
      expect(card).toMatchObject({ kind: "task" });
      expect(card?.body).toContain("Decomposition: Ship the report");
      expect(card?.body).toContain("- draft -> dsh (writes well)");
      expect(card?.mentions).toEqual(expect.arrayContaining(["dsh", "claude"]));
    }).pipe(provideHq(layer));
  }),
);

it.effect("a decomposition card with fewer than two subtasks is refused", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_create">>[1]) =>
        toolkit.handle("t3_hq_task_create", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({
          environmentId,
          roomId: "g1",
          title: "Lonely",
          subtasks: [{ title: "only", agentKey: "dsh" }],
        }),
      ).toMatchObject({
        accepted: false,
        reason: "a decomposition card needs at least 2 subtasks",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("only the room moderator may create tasks", () =>
  Effect.gen(function* () {
    // claude is a seat but not g1's moderator (dsh is).
    const { layer, written } = makeLayer(baseRegistry, CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_create">>[1]) =>
        toolkit.handle("t3_hq_task_create", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(
        yield* call({
          environmentId,
          roomId: "g1",
          title: "Sneaky",
          subtasks: [{ title: "a" }, { title: "b" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("is not the moderator of Group One"),
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("task_create without an HQ seat is refused (AC-18)", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, ThreadId.make("mcp:plain-thread"));
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_create">>[1]) =>
        toolkit.handle("t3_hq_task_create", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, roomId: "g1", title: "Ghost" })).toMatchObject({
        accepted: false,
        reason: "caller thread is not an HQ seat",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

// A room no contact moderates: the host moderates it from the room's own session thread.
const HOST_ROOM_THREAD = ThreadId.make("mcp:room-hosted");
const hostedRegistry = (ownerKey?: string): HqRegistry => ({
  ...baseRegistry,
  rooms: [
    ...baseRegistry.rooms,
    {
      id: "g2",
      kind: "group",
      name: "Hosted Room",
      threadId: HOST_ROOM_THREAD,
      memberKeys: ["dsh", "claude"],
      ...(ownerKey === undefined ? {} : { ownerKey }),
    },
  ],
  // One row already in the log, so a single-room read never falls back to projecting the thread.
  messages: [
    {
      id: "m-g2-open",
      roomId: "g2",
      authorKey: "host",
      kind: "system",
      body: "Hosted Room created.",
      mentions: [],
      createdAt: 1_000,
      delivery: "sent",
      attention: false,
    },
  ],
});

/** The toolkit with its handlers attached: what `yield* HqToolkit` resolves to. */
type HqToolkitService =
  typeof HqToolkit extends Effect.Effect<infer S, infer _E, infer _R> ? S : never;

const callHq = <
  N extends
    | "t3_hq_read"
    | "t3_hq_post"
    | "t3_hq_ask"
    | "t3_hq_task_create"
    | "t3_hq_task_update"
    | "t3_hq_dispatch",
>(
  toolkit: HqToolkitService,
  name: N,
  params: Parameters<typeof toolkit.handle<N>>[1],
) =>
  toolkit.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)?.result),
  );

it.effect(
  "the host thread creates, dispatches and moves tasks as the moderator of its own room",
  () =>
    Effect.gen(function* () {
      const { layer, written, dispatched } = makeLayer(hostedRegistry(), HOST_ROOM_THREAD);
      yield* Effect.gen(function* () {
        const toolkit = yield* HqToolkit;
        expect(
          yield* callHq(toolkit, "t3_hq_task_create", {
            environmentId,
            roomId: "g2",
            title: "Smoke",
            agentKey: "claude",
          }),
        ).toMatchObject({ accepted: true, agentKey: "host", status: "proposed" });
        const task = written[0]?.hqRegistry?.tasks?.[0];
        expect(task).toMatchObject({
          roomId: "g2",
          agentKey: "claude",
          createdBy: "host",
          dispatchOrigin: "moderator",
        });
        if (task === undefined) return yield* Effect.die("the host's task was not written");
        // The task goes to a contact: the host moderates, it never runs the work itself.
        expect(
          yield* callHq(toolkit, "t3_hq_dispatch", { environmentId, taskId: task.id }),
        ).toMatchObject({
          accepted: true,
          agentKey: "host",
          status: "running",
        });
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]?.agent.key).toBe("claude");
        expect(
          yield* callHq(toolkit, "t3_hq_task_create", {
            environmentId,
            roomId: "g2",
            title: "Second",
            agentKey: "dsh",
          }),
        ).toMatchObject({ accepted: true, agentKey: "host" });
        const second = written.at(-1)?.hqRegistry?.tasks?.at(-1);
        if (second === undefined)
          return yield* Effect.die("the host's second task was not written");
        expect(
          yield* callHq(toolkit, "t3_hq_task_update", {
            environmentId,
            taskId: second.id,
            status: "approved",
          }),
        ).toMatchObject({ accepted: true, agentKey: "host", status: "approved" });
      }).pipe(provideHq(layer));
    }),
);

it.effect("the host thread is refused outside the room it hosts", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(hostedRegistry(), HOST_ROOM_THREAD);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      // g1 is moderated by a contact: the thread hosting g2 is a plain caller there.
      expect(
        yield* callHq(toolkit, "t3_hq_task_create", {
          environmentId,
          roomId: "g1",
          title: "Elsewhere",
        }),
      ).toMatchObject({ accepted: false, reason: "caller thread is not an HQ seat" });
      expect(yield* callHq(toolkit, "t3_hq_read", { environmentId, roomId: "g1" })).toMatchObject({
        code: "invalid_request",
        message: "caller thread is not an HQ seat",
      });
      expect(
        yield* callHq(toolkit, "t3_hq_post", { environmentId, roomId: "g1", body: "elsewhere" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "caller thread is not an HQ seat",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("the host thread reads and posts in the rooms it hosts", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(hostedRegistry(), HOST_ROOM_THREAD);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      // Without a roomId the host reads every room it hosts, and nothing else.
      expect(yield* callHq(toolkit, "t3_hq_read", { environmentId })).toMatchObject({
        callerSeat: { key: "host", isCaller: true },
        roomState: [{ roomId: "g2", moderatorKey: "host", mutedKeys: [] }],
      });
      expect(yield* callHq(toolkit, "t3_hq_read", { environmentId, roomId: "g2" })).toMatchObject({
        callerSeat: { key: "host", isCaller: true },
      });
      expect(
        yield* callHq(toolkit, "t3_hq_post", {
          environmentId,
          roomId: "g2",
          body: "Assigned to claude.",
        }),
      ).toMatchObject({ accepted: true, agentKey: "host", roomId: "g2" });
    }).pipe(provideHq(layer));
    expect(written[0]?.hqRegistry?.messages?.at(-1)).toMatchObject({
      roomId: "g2",
      authorKey: "host",
      kind: "text",
      body: "Assigned to claude.",
    });
  }),
);

it.effect("a room with a contact moderator does not take its own thread for the host", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(hostedRegistry("dsh"), HOST_ROOM_THREAD);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_task_create", {
          environmentId,
          roomId: "g2",
          title: "Still the owner's call",
        }),
      ).toMatchObject({ accepted: false, reason: "caller thread is not an HQ seat" });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("the host never becomes a dispatch target when its room has no contact", () =>
  Effect.gen(function* () {
    const bare: HqRegistry = {
      ...hostedRegistry(),
      agents: [],
      tasks: [{ id: "tk-nobody", roomId: "g2", title: "nobody", status: "proposed" }],
    };
    const { layer, dispatched } = makeLayer(bare, HOST_ROOM_THREAD);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_dispatch", { environmentId, taskId: "tk-nobody" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "cannot dispatch nobody: Hosted Room has no contact to dispatch to",
      });
    }).pipe(provideHq(layer));
    expect(dispatched).toHaveLength(0);
  }),
);

it.effect("dispatch refuses a task whose dependency is not done (AC-04)", () =>
  Effect.gen(function* () {
    const blocked: HqRegistry = {
      ...baseRegistry,
      tasks: [
        { id: "tk-dep", roomId: "g1", agentKey: "dsh", title: "blocker", status: "running" },
        {
          id: "tk-1",
          roomId: "g1",
          agentKey: "dsh",
          title: "dependent",
          status: "proposed",
          dependsOn: ["tk-dep"],
        },
      ],
    };
    const { layer, written, dispatched } = makeLayer(blocked, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_dispatch">>[1]) =>
        toolkit.handle("t3_hq_dispatch", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1" })).toMatchObject({
        accepted: false,
        reason: "cannot dispatch dependent: dependency tk-dep is not done",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  }),
);

it.effect("a muted assignee is refused dispatch until its mute is retracted (AC-20)", () =>
  Effect.gen(function* () {
    const { layer, dispatched } = makeLayer(
      taskFixture({ agentKey: "claude", status: "proposed" }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const post = (params: Parameters<typeof toolkit.handle<"t3_hq_post">>[1]) =>
        toolkit.handle("t3_hq_post", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const dispatch = (params: Parameters<typeof toolkit.handle<"t3_hq_dispatch">>[1]) =>
        toolkit.handle("t3_hq_dispatch", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      // The moderator mutes claude; dispatching claude's task is refused.
      expect(
        yield* post({
          environmentId,
          roomId: "g1",
          body: "cooling off",
          action: "mute",
          targetKey: "claude",
        }),
      ).toMatchObject({ accepted: true, action: "mute", targetKey: "claude" });
      expect(yield* dispatch({ environmentId, taskId: "tk-1" })).toMatchObject({
        accepted: false,
        reason: "cannot dispatch probe branch: claude is muted in Group One",
      });
      expect(dispatched).toHaveLength(0);
      // Retracting the mute reopens the dispatch path.
      expect(
        yield* post({
          environmentId,
          roomId: "g1",
          body: "back in",
          action: "retract",
          targetKey: "claude",
        }),
      ).toMatchObject({ accepted: true, action: "retract", targetKey: "claude" });
      expect(yield* dispatch({ environmentId, taskId: "tk-1" })).toMatchObject({
        accepted: true,
        status: "running",
      });
      expect(dispatched).toHaveLength(1);
    }).pipe(provideHq(layer));
  }),
);

it.effect("only the room moderator or the owner may dispatch (access)", () =>
  Effect.gen(function* () {
    // codex is a g1 member but neither its moderator (dsh) nor the task owner (claude).
    const { layer, written, dispatched } = makeLayer(codexMemberFixture(), CODEX_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_dispatch">>[1]) =>
        toolkit.handle("t3_hq_dispatch", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("may not dispatch"),
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  }),
);

it.effect("a proposed task dispatches into running (NC1)", () =>
  Effect.gen(function* () {
    const { layer, written, dispatched } = makeLayer(
      taskFixture({ agentKey: "claude", status: "proposed" }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_dispatch">>[1]) =>
        toolkit.handle("t3_hq_dispatch", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1" })).toMatchObject({
        accepted: true,
        taskId: "tk-1",
        status: "running",
        providerRef: "server:hq-dispatch:tk-1:claude",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(1);
    expect(dispatched).toHaveLength(1);
    const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
    expect(stored.tasks[0]).toMatchObject({ id: "tk-1", status: "running" });
  }),
);

it.effect(
  "dispatch takes the room's project from a seat thread when the transport carries none",
  () =>
    Effect.gen(function* () {
      // Every production session is minted with only a thread id (McpSessionRegistry.issue never
      // sets a project), so the project must come from the caller's own thread.
      const { layer, dispatched } = makeLayer(
        taskFixture({ agentKey: "claude", status: "proposed" }),
        DSH_SEAT,
        bridgeOff,
        { transportProject: null },
      );
      yield* Effect.gen(function* () {
        const toolkit = yield* HqToolkit;
        expect(
          yield* callHq(toolkit, "t3_hq_dispatch", { environmentId, taskId: "tk-1" }),
        ).toMatchObject({
          accepted: true,
          taskId: "tk-1",
          status: "running",
          providerRef: "server:hq-dispatch:tk-1:claude",
        });
      }).pipe(provideHq(layer));
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.projectId).toBe(ProjectId.make("project:mcp-test"));
    }),
);

it.effect("a linked caller's own project wins over the seat thread's", () =>
  Effect.gen(function* () {
    const linked = ProjectId.make("project:linked");
    const { layer, dispatched } = makeLayer(
      taskFixture({ agentKey: "claude", status: "proposed" }),
      DSH_SEAT,
      bridgeOff,
      { transportProject: linked },
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_dispatch", { environmentId, taskId: "tk-1" }),
      ).toMatchObject({
        accepted: true,
        taskId: "tk-1",
        status: "running",
      });
    }).pipe(provideHq(layer));
    expect(dispatched[0]?.projectId).toBe(linked);
  }),
);

it.effect("a caller whose thread has no shell is refused before anything is dispatched", () =>
  Effect.gen(function* () {
    // A thread's shell always names its project, so a caller that resolves to a seat resolves
    // to a project too; the only caller left without one is one that is not a seat at all.
    const { layer, written, dispatched } = makeLayer(
      taskFixture({ agentKey: "claude", status: "proposed" }),
      DSH_SEAT,
      bridgeOff,
      { transportProject: null, seatShell: () => null },
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_dispatch", { environmentId, taskId: "tk-1" }),
      ).toMatchObject({ code: "thread_not_found" });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  }),
);

it.effect(
  "reassigning a running task cancels the old thread and re-dispatches to the new assignee (AC-06)",
  () =>
    Effect.gen(function* () {
      const { layer, written, dispatched, cancellations } = makeLayer(
        taskFixture({
          agentKey: "claude",
          status: "running",
          providerRef: "server:hq-dispatch:tk-1:claude",
        }),
        DSH_SEAT,
      );
      yield* Effect.gen(function* () {
        const toolkit = yield* HqToolkit;
        const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
          toolkit.handle("t3_hq_task_update", params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        expect(yield* call({ environmentId, taskId: "tk-1", agentKey: "dsh" })).toMatchObject({
          accepted: true,
          taskId: "tk-1",
          status: "running",
          reassignedTo: "dsh",
          providerRef: "server:hq-dispatch:tk-1:dsh",
        });
      }).pipe(provideHq(layer));
      // The prior assignee's thread is cancelled (termination record, no orphan) and exactly one new
      // dispatch goes out to the new assignee with a fresh assignee-scoped child id.
      expect(cancellations).toHaveLength(1);
      expect(cancellations[0]?.agent.key).toBe("claude");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.agent.key).toBe("dsh");
      // The registry task carries the new owner + status. The fresh assignee-scoped child id is asserted
      // on the result above (providerRef: "...:dsh") — matching the NC1 test, which also checks the child id
      // on the result rather than the stub-updated registry field.
      const last = written[written.length - 1] as { hqRegistry: HqRegistry };
      expect(last.hqRegistry.tasks[0]).toMatchObject({
        id: "tk-1",
        agentKey: "dsh",
        status: "running",
      });
    }),
);

it.effect("reassigning a non-running task swaps the owner and never dispatches (AC-06)", () =>
  Effect.gen(function* () {
    const { layer, written, dispatched, cancellations } = makeLayer(
      taskFixture({ agentKey: "claude", status: "proposed" }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1", agentKey: "dsh" })).toMatchObject({
        accepted: true,
        taskId: "tk-1",
        status: "proposed",
        reassignedTo: "dsh",
      });
    }).pipe(provideHq(layer));
    expect(dispatched).toHaveLength(0);
    expect(cancellations).toHaveLength(0);
    const last = written[written.length - 1] as { hqRegistry: HqRegistry };
    expect(last.hqRegistry.tasks[0]).toMatchObject({
      id: "tk-1",
      agentKey: "dsh",
      status: "proposed",
    });
  }),
);

it.effect(
  "a repeat dispatch of the same task and assignee never spawns a second thread (AC-03)",
  () =>
    Effect.gen(function* () {
      const { layer, dispatched } = makeLayer(
        taskFixture({ agentKey: "claude", status: "proposed" }),
        DSH_SEAT,
      );
      yield* Effect.gen(function* () {
        const toolkit = yield* HqToolkit;
        const call = (params: Parameters<typeof toolkit.handle<"t3_hq_dispatch">>[1]) =>
          toolkit.handle("t3_hq_dispatch", params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        yield* call({ environmentId, taskId: "tk-1" });
        yield* call({ environmentId, taskId: "tk-1" });
      }).pipe(provideHq(layer));
      // Deterministic, assignee-scoped derivation (no random nonce): the same (task, assignee) maps to
      // one child id, so the repeat is replayed rather than spawned into a second thread.
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.agent.key).toBe("claude");
    }),
);

it.effect("a status move with an unchanged agentKey never dispatches (AC-06 boundary)", () =>
  Effect.gen(function* () {
    const { layer, dispatched, cancellations } = makeLayer(
      taskFixture({ agentKey: "claude", status: "running" }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      // agentKey is unchanged → not a reassign, so this is an ordinary status move with no dispatch.
      expect(
        yield* call({
          environmentId,
          taskId: "tk-1",
          agentKey: "claude",
          status: "done",
          resultRef: "pr:9",
        }),
      ).toMatchObject({ accepted: true, taskId: "tk-1", status: "done" });
    }).pipe(provideHq(layer));
    expect(dispatched).toHaveLength(0);
    expect(cancellations).toHaveLength(0);
  }),
);

it.effect("a non-moderator non-owner may not reassign a foreign task (AC-19)", () =>
  Effect.gen(function* () {
    const { layer, dispatched, cancellations } = makeLayer(codexMemberFixture(), CODEX_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_task_update">>[1]) =>
        toolkit.handle("t3_hq_task_update", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, taskId: "tk-1", agentKey: "dsh" })).toMatchObject({
        accepted: false,
        reason: "only the owning seat or the room moderator may move this task",
      });
    }).pipe(provideHq(layer));
    expect(dispatched).toHaveLength(0);
    expect(cancellations).toHaveLength(0);
  }),
);

const projectionFixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT,
    created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT
  )`;
  yield* sql`CREATE TABLE orchestration_v2_projection_provider_threads (
    provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT, status TEXT, updated_at TEXT
  )`;
  yield* sql`CREATE TABLE orchestration_v2_projection_context_transfers (
    context_transfer_id TEXT PRIMARY KEY, source_thread_id TEXT, target_thread_id TEXT
  )`;
  const insertThread = (
    threadId: string,
    title: string,
    updatedAt: string,
    payload?: string,
    archived?: string,
    deleted?: string,
  ) =>
    sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, title, payload_json, created_at, updated_at, archived_at, deleted_at)
      VALUES (${threadId}, ${title}, ${payload ?? null}, ${"2026-01-01T00:00:00.000Z"}, ${updatedAt}, ${archived ?? null}, ${deleted ?? null})`;
  const insertSession = (
    threadId: string,
    provider: string,
    status: string,
    updatedAt: string,
    providerThreadId: string = `pt:${threadId}:${provider}`,
  ) =>
    sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at)
      VALUES (${providerThreadId}, ${threadId}, ${provider}, ${status}, ${updatedAt})`;
  const insertTransfer = (id: string, source: string, target: string) =>
    sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id) VALUES (${id}, ${source}, ${target})`;
  return { sql, insertThread, insertSession, insertTransfer } as const;
});

it.effect("threads panorama maps seats, rooms, latest sessions and links", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const { insertThread, insertSession, insertTransfer } = yield* projectionFixture;
      yield* insertThread("mcp:seat-dsh", "DSH seat", "2026-01-02T00:00:00.000Z");
      yield* insertThread("mcp:room-g1", "Group One", "2026-01-02T01:00:00.000Z");
      yield* insertThread("t-plain", "Plain work", "2026-01-02T02:00:00.000Z");
      yield* insertThread(
        "t-fork",
        "Forked work",
        "2026-01-02T03:00:00.000Z",
        JSON.stringify({ forkedFrom: { threadId: "t-plain", type: "run" } }),
      );
      yield* insertSession("t-plain", "dsh", "idle", "2026-01-01T00:00:00.000Z");
      yield* insertSession("t-plain", "claudeAgent", "idle", "2026-01-02T02:30:00.000Z");
      yield* insertSession("mcp:seat-dsh", "dsh", "idle", "2026-01-02T00:00:00.000Z");
      yield* insertTransfer("tx-1", "t-plain", "t-other");
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_threads">>[1]) =>
        toolkit.handle("t3_hq_threads", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({ environmentId });
      if (result === undefined || !("threads" in result))
        throw new Error(`unexpected refusal: ${JSON.stringify(result)}`);
      expect(result.threads).toHaveLength(4);
      expect(result.threads.find((thread) => thread.threadId === "mcp:seat-dsh")).toMatchObject({
        seatAgentKey: "dsh",
        provider: "dsh",
        sessionStatus: "idle",
        archived: false,
      });
      expect(result.threads.find((thread) => thread.threadId === "mcp:room-g1")).toMatchObject({
        roomId: "g1",
        title: "Group One",
      });
      expect(result.threads.find((thread) => thread.threadId === "t-plain")).toMatchObject({
        provider: "claudeAgent",
      });
      expect(result.links).toContainEqual({
        kind: "transfer",
        source: "t-plain",
        target: "t-other",
      });
      expect(result.links).toContainEqual({ kind: "fork", source: "t-plain", target: "t-fork" });
      // With no claude-mem origin configured the panorama says so and badges nothing.
      expect(result.memoryBridge).toBe("off");
      expect(result.threads.some((thread) => thread.memory !== undefined)).toBe(false);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
          Layer.provideMerge(layer),
          Layer.provideMerge(hqServerLayer),
        ),
      ),
    );
  }),
);

it.effect(
  "threads panorama hides deleted threads, same-thread transfers and honors the limit",
  () =>
    Effect.gen(function* () {
      const { layer } = makeLayer(baseRegistry, DSH_SEAT);
      yield* Effect.gen(function* () {
        const { insertThread, insertTransfer } = yield* projectionFixture;
        yield* insertThread("t-keep", "Kept", "2026-01-02T00:00:00.000Z");
        yield* insertThread(
          "t-arch",
          "Archived",
          "2026-01-02T01:00:00.000Z",
          undefined,
          "2026-01-03T00:00:00.000Z",
        );
        yield* insertThread(
          "t-del",
          "Deleted",
          "2026-01-02T02:00:00.000Z",
          undefined,
          undefined,
          "2026-01-03T00:00:00.000Z",
        );
        yield* insertTransfer("tx-same", "t-keep", "t-keep");
        yield* insertTransfer("tx-cross", "t-keep", "t-gone");
        const toolkit = yield* HqToolkit;
        const call = (params: Parameters<typeof toolkit.handle<"t3_hq_threads">>[1]) =>
          toolkit.handle("t3_hq_threads", params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        const result = yield* call({ environmentId, limit: 2 });
        if (result === undefined || !("threads" in result))
          throw new Error(`unexpected refusal: ${JSON.stringify(result)}`);
        expect(result.threads).toHaveLength(2);
        expect(result.threads.find((thread) => thread.threadId === "t-arch")).toMatchObject({
          archived: true,
        });
        expect(result.threads.find((thread) => thread.threadId === "t-del")).toBeUndefined();
        expect(result.links).toEqual([{ kind: "transfer", source: "t-keep", target: "t-gone" }]);
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
            Layer.provideMerge(layer),
            Layer.provideMerge(hqServerLayer),
          ),
        ),
      );
    }),
);

it.effect("seat writes an attributed observation of a thread", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_observe_write">>[1]) =>
        toolkit.handle("t3_hq_observe_write", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({
        environmentId,
        threadId: "mcp:thread-under-observation",
        summary: "Decided to split the parser; follow-up on error codes.",
      });
      if (result === undefined || !("accepted" in result))
        throw new Error(`unexpected refusal: ${JSON.stringify(result)}`);
      expect(result).toMatchObject({ accepted: true, agentKey: "dsh" });
      const observation = written[0]?.hqRegistry?.observations[0];
      expect(observation).toMatchObject({
        threadId: "mcp:thread-under-observation",
        authorKey: "dsh",
        summary: "Decided to split the parser; follow-up on error codes.",
      });
    }).pipe(provideHq(layer));
  }),
);

it.effect("caller that is not an HQ seat cannot write observations", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, ThreadId.make("mcp:not-a-seat"));
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_observe_write">>[1]) =>
        toolkit.handle("t3_hq_observe_write", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({ environmentId, threadId: "t-x", summary: "nope" });
      expect(result).toMatchObject({
        accepted: false,
        reason: "caller thread is not an HQ seat",
      });
    }).pipe(provideHq(layer));
  }),
);

const provideHqSql = <R, E, RX>(layer: Layer.Layer<R, E, RX>) =>
  Effect.provide(
    McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(hqServerLayer),
    ),
  );

const memoryObservation = (id: string, at: string): MemoryObservation => ({
  id,
  at,
  source: "dsh",
  type: "decision",
  title: `Observation ${id}`,
  subtitle: "",
  narrative: "",
  facts: [],
});

const DSH_NATIVE = "11111111-2222-4333-8444-555555555555";
const CLAUDE_NATIVE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

it.effect(
  "threads panorama badges each thread with the claude-mem session holding the most memory",
  () =>
    Effect.gen(function* () {
      const opened: Array<[string, number]> = [];
      let listings = 0;
      const client: ClaudeMemClientShape = {
        status: { status: "ok" },
        sessions: () =>
          Effect.sync(() => {
            listings += 1;
            return {
              status: "ok" as const,
              sessions: [
                {
                  contentSessionId: `session-${DSH_NATIVE}`,
                  source: "dsh",
                  project: "baic-agent",
                  title: "DSH work",
                  count: 3,
                },
                {
                  contentSessionId: CLAUDE_NATIVE,
                  source: "claude-code",
                  project: "baic-agent",
                  title: "Claude work",
                  count: 9,
                },
              ],
            };
          }),
        session: (contentSessionId, limit) =>
          Effect.sync(() => {
            opened.push([contentSessionId, limit]);
            return { status: "ok" as const, observations: [] };
          }),
      };
      const { layer } = makeLayer(baseRegistry, DSH_SEAT, client);
      yield* Effect.gen(function* () {
        const { insertThread, insertSession } = yield* projectionFixture;
        yield* insertThread("t-two", "Two harnesses", "2026-01-02T02:00:00.000Z");
        yield* insertThread("t-pending", "Never started", "2026-01-02T01:00:00.000Z");
        yield* insertThread("t-nomem", "Memoryless", "2026-01-02T00:00:00.000Z");
        yield* insertSession(
          "t-two",
          "dsh",
          "idle",
          "2026-01-01T00:00:00.000Z",
          `provider-thread:provider:dsh:native-thread:${DSH_NATIVE}`,
        );
        yield* insertSession(
          "t-two",
          "claudeAgent",
          "idle",
          "2026-01-02T02:30:00.000Z",
          `provider-thread:provider:claudeAgent:provider-instance:pi:native-thread:${CLAUDE_NATIVE}`,
        );
        yield* insertSession(
          "t-pending",
          "dsh",
          "idle",
          "2026-01-02T01:00:00.000Z",
          "provider-thread:provider:dsh:native-thread:pending%3Arun%3Athread%3At-pending%3Aordinal%3A1",
        );
        yield* insertSession("t-nomem", "dsh", "idle", "2026-01-02T00:00:00.000Z");
        const toolkit = yield* HqToolkit;
        const result = yield* toolkit.handle("t3_hq_threads", { environmentId }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
        if (result === undefined || !("threads" in result))
          throw new Error(`unexpected refusal: ${JSON.stringify(result)}`);
        expect(result.memoryBridge).toBe("ok");
        expect(result.threads.map((thread) => [thread.threadId, thread.memory])).toEqual([
          [
            "t-two",
            {
              contentSessionId: CLAUDE_NATIVE,
              source: "claude-code",
              title: "Claude work",
              count: 9,
            },
          ],
          ["t-pending", undefined],
          ["t-nomem", undefined],
        ]);
        // The panorama reads counts only; it never opens a session's observations.
        expect(listings).toBe(1);
        expect(opened).toEqual([]);
      }).pipe(provideHqSql(layer));
    }),
);

it.effect("thread memory merges the sessions behind one thread newest first", () =>
  Effect.gen(function* () {
    const asked: Array<[string, number]> = [];
    const client: ClaudeMemClientShape = {
      status: { status: "ok" },
      sessions: () => Effect.succeed({ status: "ok", sessions: [] }),
      session: (contentSessionId, limit) =>
        Effect.sync(() => {
          asked.push([contentSessionId, limit]);
          const table: Readonly<Record<string, ReadonlyArray<MemoryObservation>>> = {
            ses_1: [
              memoryObservation("5", "2026-12-02T10:00:00.000Z"),
              memoryObservation("3", "2026-12-02T09:00:00.000Z"),
            ],
            "session-ses_1": [memoryObservation("9", "2026-12-02T11:00:00.000Z")],
          };
          return { status: "ok" as const, observations: table[contentSessionId] ?? [] };
        }),
    };
    const { layer } = makeLayer(baseRegistry, DSH_SEAT, client);
    yield* Effect.gen(function* () {
      const { insertSession } = yield* projectionFixture;
      yield* insertSession(
        "t-one",
        "opencode",
        "idle",
        "2026-01-02T00:00:00.000Z",
        "provider-thread:provider:opencode:native-thread:ses_1",
      );
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_thread_memory">>[1]) =>
        toolkit.handle("t3_hq_thread_memory", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call({ environmentId, threadId: "t-one" });
      if (result === undefined || !("observations" in result))
        throw new Error(`unexpected refusal: ${JSON.stringify(result)}`);
      // A thread is asked about under the id its harness used and the watcher's prefixed form.
      expect(result.memoryBridge).toBe("ok");
      expect(result.sessions).toEqual(["ses_1", "session-ses_1"]);
      expect(result.observations.map((observation) => observation.id)).toEqual(["9", "5", "3"]);
      expect(asked).toEqual([
        ["ses_1", 20],
        ["session-ses_1", 20],
      ]);
      const ids = (read: unknown): ReadonlyArray<string> => {
        if (typeof read !== "object" || read === null || !("observations" in read)) return [];
        const observations: unknown = read.observations;
        if (!Array.isArray(observations)) return [];
        return observations.flatMap((observation: unknown) =>
          typeof observation === "object" &&
          observation !== null &&
          "id" in observation &&
          typeof observation.id === "string"
            ? [observation.id]
            : [],
        );
      };
      expect(ids(yield* call({ environmentId, threadId: "t-one", limit: 2 }))).toEqual(["9", "5"]);
    }).pipe(provideHqSql(layer));
  }),
);

it.effect("thread memory reports a worker that answers nothing as unreachable", () =>
  Effect.gen(function* () {
    const client: ClaudeMemClientShape = {
      status: { status: "ok" },
      sessions: () => Effect.succeed({ status: "ok", sessions: [] }),
      session: () => Effect.succeed({ status: "unreachable", reason: "timed out" }),
    };
    const { layer } = makeLayer(baseRegistry, DSH_SEAT, client);
    yield* Effect.gen(function* () {
      const { insertSession } = yield* projectionFixture;
      yield* insertSession(
        "t-one",
        "opencode",
        "idle",
        "2026-01-02T00:00:00.000Z",
        "provider-thread:provider:opencode:native-thread:ses_1",
      );
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_thread_memory">>[1]) =>
        toolkit.handle("t3_hq_thread_memory", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* call({ environmentId, threadId: "t-one" })).toMatchObject({
        memoryBridge: "unreachable",
        memoryReason: "timed out",
        observations: [],
      });
      // A thread that never ran has nothing to ask the worker, so the bridge itself stands.
      expect(yield* call({ environmentId, threadId: "t-never-ran" })).toMatchObject({
        memoryBridge: "ok",
        sessions: [],
        observations: [],
      });
    }).pipe(provideHqSql(layer));
  }),
);

it.effect("thread memory is off until the server names a claude-mem origin", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const { insertSession } = yield* projectionFixture;
      yield* insertSession(
        "t-one",
        "opencode",
        "idle",
        "2026-01-02T00:00:00.000Z",
        "provider-thread:provider:opencode:native-thread:ses_1",
      );
      const toolkit = yield* HqToolkit;
      const result = yield* toolkit
        .handle("t3_hq_thread_memory", { environmentId, threadId: "t-one" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(result).toMatchObject({ memoryBridge: "off", observations: [] });
    }).pipe(provideHqSql(layer));
  }),
);

const mkTask = (id: string, overrides: Partial<HqTaskSetting> = {}): HqTaskSetting => ({
  id,
  title: `task ${id}`,
  roomId: "g1",
  status: "running",
  ...overrides,
});

const registryWith = (tasks: ReadonlyArray<HqTaskSetting>): HqRegistry => ({
  ...baseRegistry,
  tasks: [...tasks],
});

it("hqTaskAttemptCount counts the retryOf lineage: chain length 1, 2, 3", () => {
  const first = mkTask("t1", { status: "failed" });
  const second = mkTask("t2", { status: "failed", retryOf: "t1" });
  const third = mkTask("t3", { retryOf: "t2" });
  const registry = registryWith([first, second, third]);
  expect(hqTaskAttemptCount(registry, first)).toBe(1);
  expect(hqTaskAttemptCount(registry, second)).toBe(2);
  expect(hqTaskAttemptCount(registry, third)).toBe(3);
});

it("hqTaskAttemptCount keeps a persisted attempt above the lineage count", () => {
  const second = mkTask("t2", { retryOf: "t1", attempt: 7 });
  const registry = registryWith([mkTask("t1", { status: "failed" }), second]);
  expect(hqTaskAttemptCount(registry, second)).toBe(7);
});

it("a stale persisted attempt cannot lower the lineage count and bypass the retry cap", () => {
  const first = mkTask("t1", { status: "failed" });
  const second = mkTask("t2", { status: "failed", retryOf: "t1" });
  const third = mkTask("t3", { retryOf: "t2", attempt: 1 });
  expect(hqTaskAttemptCount(registryWith([first, second, third]), third)).toBe(3);
});

it("hqTaskAttemptCount falls back to the lineage when the persisted attempt is not a positive integer", () => {
  const second = mkTask("t2", { retryOf: "t1", attempt: 0 });
  const registry = registryWith([mkTask("t1", { status: "failed" }), second]);
  expect(hqTaskAttemptCount(registry, second)).toBe(2);
});

it("hqTaskAttemptCount stops at a dangling retryOf link", () => {
  const orphan = mkTask("t2", { retryOf: "missing" });
  expect(hqTaskAttemptCount(registryWith([orphan]), orphan)).toBe(1);
});

it("hqTaskAttemptCount stops at a cycle instead of looping forever", () => {
  const a = mkTask("a", { retryOf: "b" });
  const b = mkTask("b", { retryOf: "a" });
  expect(hqTaskAttemptCount(registryWith([a, b]), a)).toBe(2);
});

it("normalizeRegistryAttempts clamps every present attempt to a positive integer", () => {
  const registry = registryWith([
    mkTask("zero", { attempt: 0 }),
    mkTask("neg", { attempt: -3 }),
    mkTask("frac", { attempt: 1.9 }),
    mkTask("nan", { attempt: Number.NaN }),
    mkTask("inf", { attempt: Number.POSITIVE_INFINITY }),
    mkTask("ok", { attempt: 3 }),
    mkTask("omitted"),
  ]);
  const attempts = Object.fromEntries(
    normalizeRegistryAttempts(registry).tasks.map((task) => [task.id, task.attempt]),
  );
  expect(attempts.zero).toBe(1);
  expect(attempts.neg).toBe(1);
  expect(attempts.frac).toBe(1);
  expect(attempts.nan).toBe(1);
  expect(attempts.inf).toBe(1);
  expect(attempts.ok).toBe(3);
  expect(attempts.omitted).toBeUndefined();
});

// A registry whose getSettings reflects every committed patch, so a read INSIDE the lock sees the
// rows an earlier writer persisted. updateSettings yields before committing: a real async gap
// between read and write, so without the shared lock two fibers read the same base and lose a row.
const lazyRegistryLayer = (initial: HqRegistry, options: { failFirstUpdate?: boolean } = {}) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = initial;
  let updates = 0;
  const layer = Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.sync(() => ({ hqRegistry: current }) as unknown as ServerSettings),
      updateSettings: (patch: ServerSettingsPatch) =>
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          updates += 1;
          if (options.failFirstUpdate === true && updates === 1) {
            return yield* new ServerSettingsError({
              settingsPath: "hq-test-settings",
              operation: "write-file",
            });
          }
          written.push(patch);
          if (patch.hqRegistry !== undefined) current = patch.hqRegistry;
          return { hqRegistry: current } as unknown as ServerSettings;
        }),
    }),
  );
  return { written, layer };
};

const roomRow = (id: string): HqMessageSetting => ({
  id,
  roomId: "g1",
  authorKey: "dsh",
  authorThreadId: String(DSH_SEAT),
  kind: "text",
  body: id,
  mentions: [],
  createdAt: 1_000,
  delivery: "sent",
  attention: false,
});

it.effect("a fresh task failure reports attempt 1 to the moderator", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(taskFixture({ status: "running" }), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const result = yield* toolkit
        .handle("t3_hq_task_update", { environmentId, taskId: "tk-1", status: "failed" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(result).toMatchObject({ accepted: true, taskId: "tk-1", status: "failed" });
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      const retry = stored.messages?.find((message) => message.action === "retry");
      expect(retry?.body).toBe(
        "Task tk-1 failed (attempt 1). Retry 1 of 2: try another member or model.",
      );
      expect(retry?.attention).toBe(false);
    }).pipe(provideHq(layer));
  }),
);

it.effect("a second failure in a retry chain reports attempt 2 to the moderator", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(
      registryWith([
        mkTask("tk-1", { status: "failed", agentKey: "dsh" }),
        mkTask("tk-2", { agentKey: "dsh", retryOf: "tk-1" }),
      ]),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const result = yield* toolkit
        .handle("t3_hq_task_update", { environmentId, taskId: "tk-2", status: "failed" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(result).toMatchObject({ accepted: true, taskId: "tk-2", status: "failed" });
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      const retry = stored.messages?.find((message) => message.action === "retry");
      expect(retry?.body).toBe(
        "Task tk-2 failed (attempt 2). Retry 2 of 2: try another member or model.",
      );
    }).pipe(provideHq(layer));
  }),
);

it.effect("a third failure in a retry chain escalates to the user with attempt 3", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(
      registryWith([
        mkTask("tk-1", { status: "failed", agentKey: "dsh" }),
        mkTask("tk-2", { status: "failed", agentKey: "dsh", retryOf: "tk-1" }),
        mkTask("tk-3", { agentKey: "dsh", retryOf: "tk-2" }),
      ]),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const result = yield* toolkit
        .handle("t3_hq_task_update", { environmentId, taskId: "tk-3", status: "failed" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(result).toMatchObject({ accepted: true, taskId: "tk-3", status: "failed" });
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      const escalate = stored.messages?.find((message) => message.action === "escalate");
      expect(escalate?.body).toBe(
        "Task tk-3 failed 3 times; the user is asked to decide how to continue.",
      );
      expect(escalate?.attention).toBe(true);
    }).pipe(provideHq(layer));
  }),
);

it.effect("a persisted attempt is handed to the moderator verbatim", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(taskFixture({ status: "running", attempt: 2 }), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      yield* toolkit
        .handle("t3_hq_task_update", { environmentId, taskId: "tk-1", status: "failed" })
        .pipe(Stream.unwrap, Stream.runCollect);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      const retry = stored.messages?.find((message) => message.action === "retry");
      expect(retry?.body).toBe(
        "Task tk-1 failed (attempt 2). Retry 2 of 2: try another member or model.",
      );
    }).pipe(provideHq(layer));
  }),
);

it.effect("a stale attempt=1 on a third retry still escalates instead of bypassing the cap", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(
      registryWith([
        mkTask("tk-1", { status: "failed", agentKey: "dsh" }),
        mkTask("tk-2", { status: "failed", agentKey: "dsh", retryOf: "tk-1" }),
        mkTask("tk-3", { agentKey: "dsh", retryOf: "tk-2", attempt: 1 }),
      ]),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      yield* toolkit
        .handle("t3_hq_task_update", { environmentId, taskId: "tk-3", status: "failed" })
        .pipe(Stream.unwrap, Stream.runCollect);
      const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
      const escalate = stored.messages?.find((message) => message.action === "escalate");
      expect(escalate?.body).toBe(
        "Task tk-3 failed 3 times; the user is asked to decide how to continue.",
      );
      expect(stored.messages?.some((message) => message.action === "retry")).toBe(false);
    }).pipe(provideHq(layer));
  }),
);

it.effect("the write path clamps a non-positive task attempt before persisting", () =>
  Effect.gen(function* () {
    const { written, layer } = lazyRegistryLayer(registryWith([mkTask("bad", { attempt: 0 })]));
    yield* persistRegistryChange((registry) =>
      Effect.succeed({
        persist: true,
        registry,
        roomId: "",
        rows: [],
        finish: (persisted: HqRegistry) => Effect.succeed(persisted.tasks[0]?.attempt),
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layer, hqServerLayer)));
    const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
    expect(stored.tasks[0]?.attempt).toBe(1);
  }),
);

it.effect("two concurrent registry writes serialize under the shared lock and lose no rows", () =>
  Effect.gen(function* () {
    const { written, layer } = lazyRegistryLayer(baseRegistry);
    const write = (id: string) =>
      persistRegistryChange((registry) =>
        Effect.succeed({
          persist: true,
          registry,
          roomId: "g1",
          rows: [roomRow(id)],
          finish: (persisted: HqRegistry) => Effect.succeed(persisted.messages?.length ?? 0),
        }),
      );
    // No McpInvocationContext is provided: a reactor with no calling thread persists unchanged.
    yield* Effect.all([write("msg-concurrent-a"), write("msg-concurrent-b")], {
      concurrency: "unbounded",
    }).pipe(Effect.provide(Layer.mergeAll(layer, hqServerLayer)));
    expect(written).toHaveLength(2);
    const stored = (written.at(-1) as { hqRegistry: HqRegistry }).hqRegistry;
    const ids = (stored.messages ?? []).map((message) => message.id);
    expect(ids).toContain("msg-concurrent-a");
    expect(ids).toContain("msg-concurrent-b");
    expect(stored.messages).toHaveLength(2);
  }),
);

const cappedMessages = (count: number): ReadonlyArray<HqMessageSetting> =>
  Array.from({ length: count }, (_, index) => roomRow(`arch-${index}`));

it.effect("an archive failure aborts the write, releases the lock and persists nothing", () =>
  Effect.gen(function* () {
    const { written, layer } = lazyRegistryLayer({
      ...baseRegistry,
      messages: [...cappedMessages(2005)],
    });
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      // Sabotage the archive boundary: hq-archive exists as a FILE, so mkdir/append throws.
      yield* Effect.promise(() => NodeFSP.mkdir(config.stateDir, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(config.stateDir, "hq-archive"), "blocker", "utf8"),
      );
      const failure = yield* persistRegistryChange((registry) =>
        Effect.succeed({
          persist: true,
          registry,
          roomId: "g1",
          rows: [],
          finish: () => Effect.succeed("unreachable"),
        }),
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({
        code: "invalid_request",
        message: "archiving HQ room messages failed; nothing was recorded",
      });
      expect(written).toHaveLength(0);
      // The lock was released: a second write (no room to archive) completes, not deadlocks.
      const count = yield* persistRegistryChange((registry) =>
        Effect.succeed({
          persist: true,
          registry,
          roomId: "",
          rows: [],
          finish: (persisted: HqRegistry) => Effect.succeed(persisted.messages?.length ?? 0),
        }),
      );
      expect(count).toBe(2005);
      expect(written).toHaveLength(1);
    }).pipe(Effect.provide(Layer.mergeAll(layer, hqServerLayer)));
  }),
);

it.effect(
  "a settings failure after archiving leaves no partial write and no duplicate archive lines",
  () =>
    Effect.gen(function* () {
      const { written, layer } = lazyRegistryLayer(
        { ...baseRegistry, messages: [...cappedMessages(2005)] },
        { failFirstUpdate: true },
      );
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const file = archiveFilePath(config.stateDir, "g1", "1970-01");
        const failure = yield* persistRegistryChange((registry) =>
          Effect.succeed({
            persist: true,
            registry,
            roomId: "g1",
            rows: [],
            finish: () => Effect.succeed("unreachable"),
          }),
        ).pipe(Effect.flip);
        expect(failure).toMatchObject({ code: "orchestration_error" });
        // No partial registry write: the settings patch never committed.
        expect(written).toHaveLength(0);
        const firstArchive = yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"));
        expect(firstArchive.trim().split("\n")).toHaveLength(5);
        // Retry: the registry still holds the archived rows, so they are offered again. Dedup by id
        // must keep the archive at one line per row; the lock must have been released.
        const count = yield* persistRegistryChange((registry) =>
          Effect.succeed({
            persist: true,
            registry,
            roomId: "g1",
            rows: [roomRow("after-failure")],
            finish: (persisted: HqRegistry) => Effect.succeed(persisted.messages?.length ?? 0),
          }),
        );
        expect(count).toBe(2000);
        expect(written).toHaveLength(1);
        const secondArchive = yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"));
        const ids = secondArchive
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as HqMessageSetting).id);
        expect(ids).toHaveLength(6);
        expect(new Set(ids).size).toBe(6);
        const stored = (written[0] as { hqRegistry: HqRegistry }).hqRegistry;
        expect(stored.messages?.some((message) => message.id === "after-failure")).toBe(true);
        expect(stored.messages?.some((message) => message.id === "arch-0")).toBe(false);
      }).pipe(Effect.provide(Layer.mergeAll(layer, hqServerLayer)));
    }),
);

// Provider-session projection fixtures mirroring ProjectionStoreV2's SQL writer: `attached`
// upserts the session and binds it to the seat thread; `updated` re-upserts status only and
// keeps the binding; `detached` deletes the binding (the session row may linger, as in
// production). Presence is the binding, never the session status.
const attachSession = (sessionId: string, seat: ThreadId, status = "running") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
      (provider_session_id, thread_id, provider, status, updated_at, payload_json)
      VALUES (${sessionId}, ${String(seat)}, 'codex', ${status}, '2026-12-08T00:00:00.000Z', '{}')
      ON CONFLICT(provider_session_id) DO UPDATE SET
        thread_id = excluded.thread_id, status = excluded.status`;
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings
      (provider_session_id, thread_id) VALUES (${sessionId}, ${String(seat)})`;
  });

const updateSessionStatus = (sessionId: string, seat: ThreadId, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
      (provider_session_id, thread_id, provider, status, updated_at, payload_json)
      VALUES (${sessionId}, ${String(seat)}, 'codex', ${status}, '2026-12-08T00:00:01.000Z', '{}')
      ON CONFLICT(provider_session_id) DO UPDATE SET status = excluded.status`;
  });

const detachSession = (sessionId: string, seat: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_provider_session_bindings
      WHERE provider_session_id = ${sessionId} AND thread_id = ${String(seat)}`;
  });

it.effect("presence BVA: attached online, updated stays online, detached offline", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      // Read every room (no roomId) so the log fallback is not triggered; pick g1's state.
      const readOffline = () =>
        toolkit.handle("t3_hq_read", { environmentId }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => {
            const result = parts.at(-1)?.result as {
              roomState: ReadonlyArray<{ roomId: string; offlineMembers: ReadonlyArray<string> }>;
            };
            return result.roomState.find((state) => state.roomId === "g1")?.offlineMembers;
          }),
        );
      // Fresh projection: no session bound, so the seat is offline and listed in offlineMembers.
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual([]);
      expect(yield* readOffline()).toEqual(["dsh"]);
      // attached -> online, dropped from offlineMembers.
      yield* attachSession("sess-dsh-1", DSH_SEAT);
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
      expect(yield* readOffline()).toEqual([]);
      // updated (status jitter) keeps the binding -> still online.
      yield* updateSessionStatus("sess-dsh-1", DSH_SEAT, "error");
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
      expect(yield* readOffline()).toEqual([]);
      // detached -> offline again.
      yield* detachSession("sess-dsh-1", DSH_SEAT);
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual([]);
      expect(yield* readOffline()).toEqual(["dsh"]);
    }).pipe(provideHq(layer));
  }),
);

it.effect("presence: a seat stays online while one of its sessions remains bound", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      yield* attachSession("sess-dsh-1", DSH_SEAT);
      yield* attachSession("sess-dsh-2", DSH_SEAT);
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
      // Detaching one of two sessions leaves the seat online.
      yield* detachSession("sess-dsh-1", DSH_SEAT);
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
      // Only the last detach takes it offline.
      yield* detachSession("sess-dsh-2", DSH_SEAT);
      expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual([]);
    }).pipe(provideHq(layer));
  }),
);

it.effect("moderator-offline rule input fires on a real detach, never on presence jitter", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const room = baseRegistry.rooms[0]!;
      const moderatorKey = hqRoomModeratorKey(baseRegistry, room);
      expect(moderatorKey).toBe("dsh");
      // The downstream trigger (Steps 10/11) derives moderator-offline from presence: it fires
      // only when the moderator's seat is no longer online. Step 6 owns the presence read that
      // gates it, so this composes onlineSeatKeys with the rule the way the reactor will.
      const moderatorOfflineRecords = (onlineKeys: ReadonlySet<string>) =>
        onlineKeys.has(moderatorKey)
          ? []
          : runModerator(
              baseRegistry,
              { roomId: room.id, event: "moderator-offline", moderatorKey },
              5_000,
            ).records;
      yield* attachSession("sess-dsh-1", DSH_SEAT);
      expect(moderatorOfflineRecords(yield* HqHandlers.onlineSeatKeys(baseRegistry))).toEqual([]);
      // Status jitter (.updated) keeps the binding -> no fallback record.
      yield* updateSessionStatus("sess-dsh-1", DSH_SEAT, "error");
      yield* updateSessionStatus("sess-dsh-1", DSH_SEAT, "running");
      expect(moderatorOfflineRecords(yield* HqHandlers.onlineSeatKeys(baseRegistry))).toEqual([]);
      // A real detach hands the room to the host: one fallback record.
      yield* detachSession("sess-dsh-1", DSH_SEAT);
      const records = moderatorOfflineRecords(yield* HqHandlers.onlineSeatKeys(baseRegistry));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ action: "fallback", targetKey: "dsh", kind: "system" });
      expect(records[0]?.body).toContain("the host moderates Group One");
    }).pipe(provideHq(layer));
  }),
);

it.effect("dispatch targets reach an online seat and wait in the log once it detaches", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const room = baseRegistry.rooms[0]!;
      yield* attachSession("sess-dsh-1", DSH_SEAT);
      const online = yield* HqHandlers.onlineSeatKeys(baseRegistry);
      expect(hqRoomDispatchTargets(room, baseRegistry.agents, online)).toEqual(["dsh"]);
      yield* detachSession("sess-dsh-1", DSH_SEAT);
      const offline = yield* HqHandlers.onlineSeatKeys(baseRegistry);
      expect(hqRoomDispatchTargets(room, baseRegistry.agents, offline)).toEqual([]);
      const outcome = runModerator(
        baseRegistry,
        { roomId: room.id, event: "dispatch", mentioned: [], onlineKeys: offline },
        6_000,
      );
      expect(outcome.records).toHaveLength(1);
      expect(outcome.records[0]?.body).toContain("waits in the log");
    }).pipe(provideHq(layer));
  }),
);

it.effect(
  "KD8: presence keys off session bindings, not run events; jitter leaves runs untouched",
  () =>
    Effect.gen(function* () {
      const { layer } = makeLayer(baseRegistry, DSH_SEAT);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        provider TEXT NOT NULL,
        provider_thread_id TEXT,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        completed_at TEXT,
        payload_json TEXT NOT NULL
      )`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-dsh', ${String(DSH_SEAT)}, 1, 'codex', 'completed', '2026-12-08T00:00:00.000Z', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-claude', ${String(CLAUDE_SEAT)}, 1, 'codex', 'running', '2026-12-08T00:00:00.000Z', '{}')`;
        const runsBefore =
          yield* sql`SELECT run_id, status FROM orchestration_v2_projection_runs ORDER BY run_id`;
        // A completed run does not offline an attached seat; a running run does not online a
        // detached one (claude has a running run but no binding, so it stays offline).
        yield* attachSession("sess-dsh-1", DSH_SEAT);
        expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
        // Presence jitter (.updated) changes no run row: the watchdog's run-event input is untouched.
        yield* updateSessionStatus("sess-dsh-1", DSH_SEAT, "error");
        yield* updateSessionStatus("sess-dsh-1", DSH_SEAT, "running");
        expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual(["dsh"]);
        yield* detachSession("sess-dsh-1", DSH_SEAT);
        expect([...(yield* HqHandlers.onlineSeatKeys(baseRegistry))]).toEqual([]);
        const runsAfter =
          yield* sql`SELECT run_id, status FROM orchestration_v2_projection_runs ORDER BY run_id`;
        expect(runsAfter).toEqual(runsBefore);
      }).pipe(provideHq(layer));
    }),
);

it.effect("t3_hq_read copy describes real presence, not a missing signal", () =>
  Effect.sync(() => {
    const description = HqToolkit.tools.t3_hq_read.description ?? "";
    expect(description).toContain("offlineMembers");
    expect(description).toContain("detached");
    expect(description).not.toContain("no presence signal");
  }),
);

it.effect("t3_hq_ask posts a question card whose options are validated and replayable", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "Which branch should the fix land on?",
          options: ["main", "release"],
          deadlineMinutes: 60,
          clientRef: "ask-1",
        }),
      ).toMatchObject({
        accepted: true,
        agentKey: "dsh",
        roomId: "g1",
        kind: "question",
      });
      const row = written[0]?.hqRegistry?.messages?.at(-1);
      expect(row).toMatchObject({
        roomId: "g1",
        authorKey: "dsh",
        authorThreadId: DSH_SEAT,
        kind: "question",
        body: "Which branch should the fix land on?",
        question: {
          options: [
            { id: "option-1", label: "main" },
            { id: "option-2", label: "release" },
          ],
          multiSelect: false,
        },
        delivery: "sent",
      });
      // The deadline is 60 minutes after the row was posted, on the handler's clock.
      expect(row?.question?.deadline).toBe((row?.createdAt ?? 0) + 60 * 60_000);
      // The same clientRef replays without writing a second card.
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "Which branch should the fix land on?",
          options: ["main", "release"],
          deadlineMinutes: 60,
          clientRef: "ask-1",
        }),
      ).toMatchObject({ accepted: true, duplicate: true });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(1);
  }),
);

it.effect("t3_hq_ask refuses options that cannot be told apart and deadlines past the cap", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const ask = (params: {
        readonly body?: string;
        readonly options?: readonly string[];
        readonly deadlineMinutes?: number;
      }) =>
        callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "Pick",
          options: ["a", "b"],
          ...params,
        });
      expect(yield* ask({ options: ["only one"] })).toMatchObject({
        code: "invalid_request",
        message: "options must list between 2 and 8 choices",
      });
      expect(yield* ask({ options: ["same", "same"] })).toMatchObject({
        code: "invalid_request",
        message: "options must be distinct labels",
      });
      expect(yield* ask({ options: ["a", "   "] })).toMatchObject({
        code: "invalid_request",
        message: "every option must be a non-empty label",
      });
      expect(yield* ask({ deadlineMinutes: 20_000 })).toMatchObject({
        code: "invalid_request",
        message: "deadlineMinutes must be between 1 and 10080",
      });
      expect(yield* ask({ body: "   " })).toMatchObject({
        code: "invalid_request",
        message: "the question body is required",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("a seat outside the room cannot ask its members anything", () =>
  Effect.gen(function* () {
    // claude observes g1 but is not a member: a question card is a post like any other.
    const { layer, written } = makeLayer(baseRegistry, CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "Are you there?",
          options: ["yes", "no"],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "claude is not a member of Group One; request membership with t3_hq_membership_request",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);
  }),
);

it.effect("the host thread asks its room's members through the same card", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(hostedRegistry(), HOST_ROOM_THREAD);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g2",
          body: "Approve the release?",
          options: ["Yes", "No"],
          multiSelect: true,
        }),
      ).toMatchObject({ accepted: true, agentKey: "host", roomId: "g2", kind: "question" });
    }).pipe(provideHq(layer));
    expect(written[0]?.hqRegistry?.messages?.at(-1)).toMatchObject({
      authorKey: "host",
      kind: "question",
      question: { multiSelect: true },
    });
  }),
);

it.effect("question cards count toward the flood limit and a muted seat cannot ask", () =>
  Effect.gen(function* () {
    const { layer, written } = makeLayer(baseRegistry, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      for (let index = 0; index < 6; index += 1) {
        expect(
          yield* callHq(toolkit, "t3_hq_post", {
            environmentId,
            roomId: "g1",
            body: `post ${index + 1}`,
          }),
        ).toMatchObject({ accepted: true });
      }
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "One card too many?",
          options: ["yes", "no"],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "DeepSeek Harness posted more than 6 messages in 60 seconds; the moderator muted it in Group One for 10 minutes",
      });
      expect(
        yield* callHq(toolkit, "t3_hq_ask", {
          environmentId,
          roomId: "g1",
          body: "Still asking?",
          options: ["yes", "no"],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: "DeepSeek Harness is muted in Group One for up to 10 minutes",
      });
    }).pipe(provideHq(layer));
    // Six posts plus the moderation record; neither refused card was written.
    expect(written.at(-1)?.hqRegistry?.messages).toHaveLength(7);
  }),
);
