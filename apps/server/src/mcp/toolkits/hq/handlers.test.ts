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
