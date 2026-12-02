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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as HqHandlers from "./handlers.ts";
import { HqToolkit } from "./tools.ts";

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

const makeLayer = (registry: HqRegistry, callerThread: ThreadId) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = registry;
  return {
    written,
    layer: Layer.mergeAll(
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

const provideHq = <R, E, RX>(layer: Layer.Layer<R, E, RX>) =>
  Effect.provide(
    McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(NodeCrypto.layer),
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
  const insertSession = (threadId: string, provider: string, status: string, updatedAt: string) =>
    sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at)
      VALUES (${`pt:${threadId}:${provider}`}, ${threadId}, ${provider}, ${status}, ${updatedAt})`;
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
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
          Layer.provideMerge(layer),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(NodeCrypto.layer),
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
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
            Layer.provideMerge(NodeCrypto.layer),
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
