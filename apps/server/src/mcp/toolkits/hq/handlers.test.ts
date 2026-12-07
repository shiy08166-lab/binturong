import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type HqRegistry,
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
import { HqToolkit } from "./tools.ts";
import {
  bridgeOff,
  ClaudeMemClient,
  type ClaudeMemClientShape,
  type MemoryObservation,
} from "./ClaudeMemClient.ts";

const environmentId = EnvironmentId.make("environment:hq");
const DSH_SEAT = ThreadId.make("mcp:seat-dsh");
const CLAUDE_SEAT = ThreadId.make("mcp:seat-claude");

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
) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = registry;
  return {
    written,
    layer: Layer.mergeAll(
      Layer.succeed(ClaudeMemClient, memory),
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:hq",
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
        getThreadShell: () => Effect.succeed(liveThreadShell(callerThread)),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed({ hqRegistry: current } as unknown as ServerSettings),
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

// Server-side services the HQ handlers resolve: the projection store the read fallback and
// panorama query, the crypto for ids, and the state directory the room-log archive writes to.
const hqServerLayer = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeCrypto.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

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

it.effect("read without a seat thread reports no caller seat", () =>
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
      const result = yield* call({ environmentId });
      expect(result).toMatchObject({
        agents: [
          { key: "dsh", isCaller: false },
          { key: "claude", isCaller: false },
        ],
      });
      expect(JSON.stringify(result)).not.toContain('"callerSeat"');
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
        yield* call({ environmentId, taskId: "tk-1", status: "running", providerRef: "x" }),
      ).toMatchObject({
        accepted: false,
        reason: "only the owning seat may move its task",
      });
    }).pipe(provideHq(layer));
    expect(written).toHaveLength(0);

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
