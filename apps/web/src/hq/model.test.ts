import { MessageId, ThreadId, type HqMessageSetting, type HqRegistry } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  HQ_AGENTS,
  HQ_GROUP_ROOM,
  HQ_ROOMS,
  hqAgentAdmission,
  hqAgentCapabilities,
  hqAgentTransport,
  hqAgentUsable,
  hqContextsForAgent,
  hqEventsForRoom,
  hqContextsForRoom,
  hqInternalMessagesForAgent,
  hqMembershipRequestsForRoom,
  hqObservationsForThread,
  hqRegistryAddAgent,
  hqRegistryAppendEvent,
  hqRegistryAppendInternalMessage,
  hqRegistryAppendObservation,
  hqRegistryClearInternalMessages,
  hqRegistryDecideRoomMembership,
  hqRegistryDecideRoomMembershipWithEvent,
  hqRegistryRemoveAgent,
  hqRegistryRemoveContext,
  hqRegistryRemoveObservation,
  hqRegistryRemoveRoom,
  hqRegistryRemoveTask,
  hqRegistryRequestRoomMembership,
  hqRegistrySetContextStatus,
  hqRegistrySetRoomParent,
  hqRegistrySetTaskStatus,
  hqRegistryToEditable,
  hqRegistryUpsertContext,
  hqRegistryUpsertTask,
  hqTasksForRoom,
  hqRegistryUpsertAgent,
  hqRegistryUpsertRoom,
  hqRoomCanDispatch,
  hqRoomDescendantIds,
  hqRoomParentOptions,
  hqRoomLatestSeq,
  hqRoomRole,
  hqRoomTree,
  normalizeHqRoomParents,
  resolveHqRegistry,
  type HqAgent,
  type HqContext,
  type HqEventSetting,
  type HqInternalMessage,
  type HqMembershipRequest,
  type HqRoom,
  type HqTask,
} from "./registry";
import { mergeRoomStream } from "./chat";
import {
  friendlyHqFailure,
  hqRoomHealth,
  hqSeatHealth,
  toHqTimeline,
  type HqFailureItem,
  type HqMessage,
} from "./model";

function message(partial: Omit<Partial<HqMessage>, "id"> & { readonly id: string }): HqMessage {
  return {
    role: "user",
    createdBy: "user",
    text: "hello",
    createdAt: DateTime.makeUnsafe("2026-11-19T06:00:00.000Z"),
    streaming: false,
    ...partial,
    id: MessageId.make(partial.id),
  };
}

describe("HQ registry", () => {
  it("registers one group and four direct contacts without hardcoding them in the view", () => {
    expect(HQ_ROOMS).toHaveLength(5);
    expect(HQ_ROOMS[0]?.kind).toBe("group");
    expect(HQ_ROOMS.slice(1).map((room) => room.id)).toEqual(HQ_AGENTS.map((agent) => agent.key));
  });

  it("falls back to the built-in registry when host settings hold no saved one", () => {
    for (const saved of [
      undefined,
      null,
      {
        agents: [],
        rooms: [],
        membershipRequests: [],
        tasks: [],
        contexts: [],
        internalMessages: [],
        events: [],
        observations: [],
      },
    ]) {
      const resolved = resolveHqRegistry(saved);
      expect(resolved.rooms.map((room) => room.id)).toEqual(HQ_ROOMS.map((room) => room.id));
      expect(resolved.agents.map((agent) => agent.key)).toEqual(HQ_AGENTS.map((a) => a.key));
    }
  });

  it("uses a saved registry instead of the built-in one, and drops direct rooms without a member", () => {
    const resolved = resolveHqRegistry({
      agents: [
        {
          key: "builder",
          name: "Builder",
          shortName: "B",
          seatThreadId: HQ_AGENTS[0]!.seatThreadId,
          model: "qwen4-max-preview",
          color: "#123456",
        },
      ],
      rooms: [
        { ...HQ_GROUP_ROOM, memberKeys: ["builder"] },
        { ...HQ_GROUP_ROOM, id: "orphan-direct", kind: "direct", agentKey: "ghost" },
        {
          ...HQ_GROUP_ROOM,
          id: "builder",
          kind: "direct",
          name: "Builder",
          agentKey: "builder",
        },
      ],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    });
    expect(resolved.agents.map((agent) => agent.key)).toEqual(["builder"]);
    expect(resolved.rooms.map((room) => room.id)).toEqual(["group", "builder"]);
  });

  it("keeps the built-in rooms if a saved registry has no usable room left", () => {
    const resolved = resolveHqRegistry({
      agents: [],
      rooms: [{ ...HQ_GROUP_ROOM, id: "gone", kind: "direct", agentKey: "missing" }],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    });
    expect(resolved.rooms.map((room) => room.id)).not.toContain("gone");
    expect(resolved.rooms.length).toBeGreaterThan(0);
  });
});

describe("toHqTimeline", () => {
  it("uses senderThreadId for signed agent messages and never guesses from a name in text", () => {
    const room = HQ_ROOMS[0]!;
    const timeline = toHqTimeline(
      [
        message({ id: "user", text: "大家好" }),
        message({
          id: "codex",
          createdBy: "agent",
          text: "Codex 到了",
          senderThreadId: HQ_AGENTS[3]!.seatThreadId,
        }),
        message({ id: "unknown", createdBy: "agent", text: "[Codex] 自报名称不算署名" }),
        message({ id: "host", role: "assistant", createdBy: "agent", text: "收到" }),
        message({ id: "bootstrap", text: `【群聊室主持席】\n${"x".repeat(401)}` }),
      ],
      room,
    );
    expect(timeline.map((entry) => entry.authorKey)).toEqual([
      "user",
      "codex",
      "unattributed",
      "host",
    ]);
    expect(timeline[0]?.own).toBe(true);
  });

  it("attributes direct-chat assistant messages to that contact", () => {
    const timeline = toHqTimeline(
      [message({ id: "reply", role: "assistant", createdBy: "agent" })],
      HQ_ROOMS[1]!,
    );
    expect(timeline[0]?.authorLabel).toBe("DSH");
  });
});

describe("HQ mirror stream", () => {
  const mirroredRow = (
    id: string,
    authorKey: string,
    body: string,
    createdAt: number,
  ): HqMessageSetting => ({
    id,
    roomId: HQ_GROUP_ROOM.id,
    authorKey,
    kind: "text",
    body,
    mentions: [],
    createdAt,
    delivery: "sent",
    attention: false,
  });

  it("does not double-count a mirrored engine message against its ledger row", () => {
    const engineMessage = message({
      id: "m1",
      role: "assistant",
      createdBy: "agent",
      text: "pong",
      createdAt: DateTime.makeUnsafe("2026-11-19T06:00:00.000Z"),
      senderThreadId: ThreadId.make("thr-1"),
    });
    const timeline = toHqTimeline([engineMessage], HQ_GROUP_ROOM);
    const stream = mergeRoomStream(
      [
        mirroredRow(
          "hq-mirror:msg:thr-1:m1",
          timeline[0]!.authorKey,
          engineMessage.text,
          DateTime.toEpochMillis(engineMessage.createdAt),
        ),
      ],
      timeline,
    );
    expect(stream).toHaveLength(1);
    expect(stream[0]).toMatchObject({ source: "ledger", row: { id: "hq-mirror:msg:thr-1:m1" } });
  });

  it("merges mirrored transcript copies into their ledger rows without duplication", () => {
    const timeline = toHqTimeline(
      [
        message({
          id: "m1",
          role: "assistant",
          createdBy: "agent",
          text: "one",
          senderThreadId: ThreadId.make("thr-1"),
        }),
        message({
          id: "m2",
          role: "assistant",
          createdBy: "agent",
          text: "two",
          senderThreadId: ThreadId.make("thr-1"),
        }),
      ],
      HQ_GROUP_ROOM,
    );
    const stream = mergeRoomStream(
      [
        mirroredRow("hq-mirror:msg:thr-1:m1", "dsh", "one", 1000),
        mirroredRow("hq-mirror:msg:thr-1:m2", "dsh", "two", 2000),
      ],
      timeline,
    );
    expect(stream).toHaveLength(2);
    expect(stream.every((item) => item.source === "ledger")).toBe(true);
  });
});

describe("HQ health", () => {
  it("explains authentication errors with their actual error code", () => {
    const text = friendlyHqFailure({
      class: "permission_error",
      code: "401",
      message: "The selected account is not loaded",
      retryable: false,
    });
    expect(text).toContain("401 · 认证失败");
    expect(text).toContain("The selected account is not loaded");
  });

  it("shows a recent failure as offline, but not after a newer successful reply", () => {
    const failure: HqFailureItem = {
      updatedAt: DateTime.makeUnsafe("2026-11-19T06:01:00.000Z"),
      failure: { class: "usage_limit", code: "429", message: "slow down", retryable: true },
    };
    const now = Date.parse("2026-11-19T07:00:00.000Z");
    const offline = hqRoomHealth({ status: "live" }, { messages: [], failures: [failure] }, now);
    expect(offline).toMatchObject({ kind: "offline", label: "掉线" });
    expect(offline.detail).toContain("429 · 请求限流");

    const recovered = hqRoomHealth(
      { status: "live" },
      {
        messages: [
          message({
            id: "ok",
            role: "assistant",
            createdAt: DateTime.makeUnsafe("2026-11-19T06:02:00.000Z"),
          }),
        ],
        failures: [failure],
      },
      now,
    );
    expect(recovered.kind).toBe("online");
  });

  it("judges health by the last message only, mirror copy included", () => {
    const failure: HqFailureItem = {
      updatedAt: DateTime.makeUnsafe("2026-11-19T06:01:00.000Z"),
      failure: { class: "usage_limit", code: "429", message: "slow down", retryable: true },
    };
    const now = Date.parse("2026-11-19T07:00:00.000Z");
    const older = message({
      id: "hq-mirror:msg:thr-1:old",
      role: "assistant",
      createdBy: "agent",
      text: "earlier reply",
      createdAt: DateTime.makeUnsafe("2026-11-19T06:00:00.000Z"),
      senderThreadId: ThreadId.make("thr-1"),
    });
    const newer = message({
      id: "hq-mirror:msg:thr-1:new",
      role: "assistant",
      createdBy: "agent",
      text: "latest reply",
      createdAt: DateTime.makeUnsafe("2026-11-19T06:02:00.000Z"),
      senderThreadId: ThreadId.make("thr-1"),
    });
    // The newer mirrored reply is the tail, so the older failure does not trip offline.
    expect(
      hqSeatHealth({ status: "live" }, { messages: [older, newer], failures: [failure] }, now).kind,
    ).toBe("online");
    // The same history with the older reply last reads as offline: only the tail counts.
    expect(
      hqSeatHealth({ status: "live" }, { messages: [newer, older], failures: [failure] }, now).kind,
    ).toBe("offline");
  });
});

describe("HQ registry editing", () => {
  it("edits a copy of what HQ currently shows, including the built-in fallback", () => {
    const editable = hqRegistryToEditable(undefined);
    expect(editable.agents.map((agent) => agent.key)).toEqual(HQ_AGENTS.map((agent) => agent.key));
    expect(editable.rooms).toHaveLength(HQ_ROOMS.length);
    expect(editable.agents[0]).not.toBe(HQ_AGENTS[0]);
    expect(editable.agents[0]!.name).toBe(HQ_AGENTS[0]!.name);
  });

  it("renames a contact and a room in place without duplicating rows", () => {
    const start = hqRegistryToEditable(undefined);
    const renamedAgents = hqRegistryUpsertAgent(start, { ...start.agents[0]!, name: "总管" });
    expect(renamedAgents.agents).toHaveLength(start.agents.length);
    expect(renamedAgents.agents[0]!.name).toBe("总管");

    const renamedRooms = hqRegistryUpsertRoom(start, { ...start.rooms[0]!, name: "决策群" });
    expect(renamedRooms.rooms).toHaveLength(start.rooms.length);
    expect(renamedRooms.rooms[0]!.name).toBe("决策群");
  });

  it("drops a removed contact's direct room and its group membership", () => {
    const start = hqRegistryToEditable(undefined);
    const key = start.agents[0]!.key;
    const next = hqRegistryRemoveAgent(start, key);
    expect(next.agents.map((agent) => agent.key)).not.toContain(key);
    expect(next.rooms.some((room) => room.kind === "direct" && room.agentKey === key)).toBe(false);
    const group = next.rooms.find((room) => room.kind === "group");
    if (group?.kind === "group") expect(group.memberKeys).not.toContain(key);
    expect(resolveHqRegistry(next).agents.map((agent) => agent.key)).toEqual(
      start.agents.slice(1).map((agent) => agent.key),
    );
  });

  it("removes a room but keeps the rest, and removing everything falls back to built-in", () => {
    const start = hqRegistryToEditable(undefined);
    const next = hqRegistryRemoveRoom(start, start.rooms[1]!.id);
    expect(next.rooms.map((room) => room.id)).not.toContain(start.rooms[1]!.id);
    expect(next.rooms.length).toBe(start.rooms.length - 1);

    expect(
      resolveHqRegistry({
        agents: [],
        rooms: [],
        membershipRequests: [],
        tasks: [],
        contexts: [],
        internalMessages: [],
        events: [],
        observations: [],
      }).rooms.map((room) => room.id),
    ).toEqual(HQ_ROOMS.map((room) => room.id));
  });
});

function treeRoom(id: string, parentRoomId?: string): HqRoom {
  return {
    id,
    kind: "group",
    name: id,
    threadId: HQ_GROUP_ROOM.threadId,
    memberKeys: [],
    ...(parentRoomId ? { parentRoomId } : {}),
  };
}

function treeFixture(): readonly HqRoom[] {
  return [
    treeRoom("root"),
    treeRoom("child", "root"),
    treeRoom("grandchild", "child"),
    treeRoom("second"),
  ];
}

describe("HQ room tree", () => {
  it("orders roots before their descendants and reports depth", () => {
    const nodes = hqRoomTree(treeFixture());
    expect(nodes.map((node) => [node.room.id, node.depth])).toEqual([
      ["root", 0],
      ["child", 1],
      ["grandchild", 2],
      ["second", 0],
    ]);
  });

  it("shows a room whose parent is gone at the top level instead of dropping it", () => {
    const normalized = normalizeHqRoomParents([treeRoom("lonely", "missing")]);
    expect(normalized[0]?.parentRoomId).toBeUndefined();
    expect(hqRoomTree([treeRoom("lonely", "missing")]).map((node) => node.depth)).toEqual([0]);
  });

  it("breaks a parent cycle without losing either room", () => {
    const nodes = hqRoomTree([treeRoom("a", "b"), treeRoom("b", "a")]);
    expect(nodes.map((node) => node.room.id).sort()).toEqual(["a", "b"]);
    expect(nodes.every((node) => node.depth === 0)).toBe(true);
  });

  it("refuses to move a room under itself or one of its descendants", () => {
    const registry = {
      agents: [...hqRegistryToEditable(undefined).agents],
      rooms: [...treeFixture()],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(hqRegistrySetRoomParent(registry, "root", "root")).toBe(registry);
    expect(hqRegistrySetRoomParent(registry, "root", "grandchild")).toBe(registry);
    expect(hqRoomDescendantIds(registry.rooms, "root")).toEqual(new Set(["child", "grandchild"]));
    expect(hqRoomParentOptions(registry.rooms, "root").map((item) => item.id)).toEqual(["second"]);
  });

  it("moves a room under a valid parent and can move it back to the top level", () => {
    const registry = {
      agents: [...hqRegistryToEditable(undefined).agents],
      rooms: [...treeFixture()],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    const nested = hqRegistrySetRoomParent(registry, "second", "root");
    expect(nested.rooms.find((item) => item.id === "second")?.parentRoomId).toBe("root");
    const cleared = hqRegistrySetRoomParent(nested, "second", null);
    expect(cleared.rooms.find((item) => item.id === "second")?.parentRoomId).toBeUndefined();
  });

  it("makes children of a removed room top level so they stay reachable", () => {
    const start = hqRegistryToEditable(undefined);
    const parentId = start.rooms[0]!.id;
    const withChild = hqRegistryUpsertRoom(start, {
      ...start.rooms[0]!,
      id: "child-room",
      name: "child",
      parentRoomId: parentId,
    });
    const next = hqRegistryRemoveRoom(withChild, parentId);
    const resolved = resolveHqRegistry({
      agents: [...next.agents],
      rooms: [...next.rooms],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    });
    const child = hqRoomTree(resolved.rooms).find((node) => node.room.id === "child-room");
    expect(child?.depth).toBe(0);
  });
});

describe("HQ task branches", () => {
  const task = (
    id: string,
    roomId: string,
    status: HqTask["status"],
    agentKey?: string,
  ): HqTask => ({
    id,
    title: "task " + id,
    roomId,
    status,
    ...(agentKey ? { agentKey } : {}),
  });

  it("lists a room's tasks with active work first", () => {
    const tasks = [
      task("done", "group", "done"),
      task("proposed", "group", "proposed"),
      task("running", "group", "running"),
      task("other-room", "codex", "proposed"),
    ];
    expect(hqTasksForRoom(tasks, "group").map((entry) => entry.id)).toEqual([
      "running",
      "proposed",
      "done",
    ]);
  });

  it("adds and updates a task by id", () => {
    const registry = hqRegistryToEditable(null);
    const first = hqRegistryUpsertTask(registry, task("t1", "group", "proposed"));
    expect(first.tasks.map((entry) => entry.id)).toEqual(["t1"]);
    const renamed = hqRegistryUpsertTask(first, {
      ...task("t1", "group", "proposed"),
      title: "renamed",
    });
    expect(renamed.tasks).toHaveLength(1);
    expect(renamed.tasks[0]!.title).toBe("renamed");
  });

  it("changes only the requested task's status", () => {
    const registry = hqRegistryUpsertTask(
      hqRegistryUpsertTask(hqRegistryToEditable(null), task("t1", "group", "approved")),
      task("t2", "group", "proposed"),
    );
    const next = hqRegistrySetTaskStatus(registry, "t1", "cancelled");
    expect(next.tasks.map((entry) => entry.status)).toEqual(["cancelled", "proposed"]);
  });

  it("walks proposed to running to done with traceable dispatch and result", () => {
    let registry = hqRegistryUpsertTask(
      hqRegistryToEditable(null),
      task("t1", "group", "proposed"),
    );
    registry = hqRegistrySetTaskStatus(registry, "t1", "approved");
    expect(registry.tasks[0]!.status).toBe("approved");
    registry = hqRegistrySetTaskStatus(registry, "t1", "running", {
      providerRef: "mcp:dispatch-1",
      at: 1000,
    });
    expect(registry.tasks[0]!.status).toBe("running");
    expect(registry.tasks[0]!.providerRef).toBe("mcp:dispatch-1");
    registry = hqRegistrySetTaskStatus(registry, "t1", "done", { resultRef: "pr:42", at: 2000 });
    expect(registry.tasks[0]!.status).toBe("done");
    expect(registry.tasks[0]!.resultRef).toBe("pr:42");
    expect(registry.tasks[0]!.providerRef).toBe("mcp:dispatch-1");
  });

  it("rejects running without a dispatch record and keeps the old status", () => {
    const registry = hqRegistryUpsertTask(
      hqRegistryToEditable(null),
      task("t1", "group", "approved"),
    );
    const next = hqRegistrySetTaskStatus(registry, "t1", "running");
    expect(next).toBe(registry);
    expect(next.tasks[0]!.status).toBe("approved");
  });

  it("rejects terminal tasks from moving again", () => {
    const registry = hqRegistryUpsertTask(
      hqRegistryToEditable(null),
      task("t1", "group", "cancelled"),
    );
    expect(
      hqRegistrySetTaskStatus(registry, "t1", "running", { providerRef: "mcp:x", at: 3000 }),
    ).toBe(registry);
    expect(hqRegistrySetTaskStatus(registry, "t1", "proposed")).toBe(registry);
  });

  it("cancelling one branch never touches sibling branches", () => {
    const registry = hqRegistryUpsertTask(
      hqRegistryUpsertTask(hqRegistryToEditable(null), task("t1", "group", "proposed")),
      task("t2", "group", "proposed"),
    );
    const next = hqRegistrySetTaskStatus(registry, "t1", "cancelled");
    expect(next.tasks.map((entry) => entry.status)).toEqual(["cancelled", "proposed"]);
  });

  it("keeps worktree path separate from the branch name", () => {
    const registry = hqRegistryUpsertTask(hqRegistryToEditable(null), {
      ...task("t1", "group", "proposed"),
      branch: "feat/task-1",
      worktreePath: "E:\\wt\\task-1",
    });
    expect(registry.tasks[0]!.branch).toBe("feat/task-1");
    expect(registry.tasks[0]!.worktreePath).toBe("E:\\wt\\task-1");
  });

  it("allows resuming from waiting_approval and blocked back to running", () => {
    let registry = hqRegistryUpsertTask(hqRegistryToEditable(null), {
      ...task("t1", "group", "running"),
      providerRef: "mcp:dispatch-1",
    });
    registry = hqRegistrySetTaskStatus(registry, "t1", "waiting_approval");
    expect(registry.tasks[0]!.status).toBe("waiting_approval");
    registry = hqRegistrySetTaskStatus(registry, "t1", "running");
    expect(registry.tasks[0]!.status).toBe("running");
    registry = hqRegistrySetTaskStatus(registry, "t1", "blocked");
    expect(registry.tasks[0]!.status).toBe("blocked");
    registry = hqRegistrySetTaskStatus(registry, "t1", "failed", { resultRef: "log:9", at: 4000 });
    expect(registry.tasks[0]!.status).toBe("failed");
    expect(registry.tasks[0]!.resultRef).toBe("log:9");
  });

  it("drops a contact's tasks ownership and a removed room's tasks", () => {
    const registry = hqRegistryUpsertTask(
      hqRegistryToEditable(null),
      task("t1", "group", "proposed", "dsh"),
    );
    const withoutAgent = hqRegistryRemoveAgent(registry, "dsh");
    expect(withoutAgent.tasks[0]!.agentKey).toBeUndefined();
    expect(hqRegistryRemoveRoom(registry, "group").tasks).toHaveLength(0);
    expect(hqRegistryRemoveTask(registry, "t1").tasks).toHaveLength(0);
  });

  it("does not surface tasks whose room disappeared", () => {
    const saved = {
      agents: [...HQ_AGENTS],
      rooms: [...HQ_ROOMS],
      membershipRequests: [],
      tasks: [task("ghost", "deleted-room", "proposed"), task("live", "group", "proposed")],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(resolveHqRegistry(saved).tasks.map((entry) => entry.id)).toEqual(["live"]);
  });
});

describe("HQ agent seats", () => {
  it("treats a built-in contact as an admitted native seat with full capabilities", () => {
    const agent = HQ_AGENTS[0]!;
    expect(hqAgentTransport(agent)).toBe("mcp-seat");
    expect(hqAgentAdmission(agent)).toBe("admitted");
    expect(hqAgentCapabilities(agent).resume).toBe(true);
    expect(hqAgentCapabilities(agent).selfEdit).toBe("harness-native");
    expect(hqAgentUsable(agent)).toBe(true);
  });

  it("defaults self-edit to the harness answer and never reports a declared unknown", () => {
    const none: HqAgent = {
      ...HQ_AGENTS[1]!,
      capabilities: {
        nativeSession: true,
        resume: true,
        importSession: true,
        streaming: true,
        approvals: true,
        selfEdit: "none",
      },
    };
    expect(hqAgentCapabilities(none).selfEdit).toBe("none");
    // Omitting capabilities (not `undefined`: exactOptionalPropertyTypes) falls back to the default.
    const { capabilities: _omitted, ...bare } = none;
    expect(hqAgentCapabilities(bare).selfEdit).toBe("harness-native");
    const saved = resolveHqRegistry({
      agents: [none],
      rooms: [],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    });
    expect(saved.agents[0]?.capabilities?.selfEdit).toBe("none");
  });

  it("keeps a pending contact listed but not usable", () => {
    const pending: HqAgent = { ...HQ_AGENTS[0]!, key: "later", admission: "pending" };
    expect(hqAgentUsable(pending)).toBe(false);
  });

  it("adds a new contact to every group room and refuses duplicate keys", () => {
    const registry = hqRegistryToEditable(null);
    const newcomer: HqAgent = {
      key: "pi",
      name: "Pi",
      shortName: "P",
      seatThreadId: ThreadId.make("mcp:00000000-0000-4000-8000-000000000001"),
      model: "local",
      color: "#123456",
      transport: "acp",
    };
    const next = hqRegistryAddAgent(registry, newcomer);
    expect(next.agents.map((agent) => agent.key)).toContain("pi");
    for (const room of next.rooms) {
      if (room.kind === "group") expect(room.memberKeys).toContain("pi");
    }
    const direct = next.rooms.find((room) => room.kind === "direct" && room.agentKey === "pi");
    expect(direct?.threadId).toBe(newcomer.seatThreadId);
    expect(hqRegistryAddAgent(next, newcomer)).toBe(next);
  });
});

describe("HQ instances", () => {
  const registry = hqRegistryToEditable(null);
  const context = (id: string, agentKey: string, status: HqContext["status"]): HqContext => ({
    id,
    agentKey,
    threadId: ThreadId.make("mcp:00000000-0000-4000-8000-000000000002"),
    status,
  });

  it("orders an agent's instances with running work first", () => {
    const next = hqRegistryUpsertContext(
      hqRegistryUpsertContext(
        hqRegistryUpsertContext(registry, context("done-one", "dsh", "stopped")),
        context("busy", "dsh", "running"),
      ),
      context("nap", "dsh", "idle"),
    );
    expect(hqContextsForAgent(next.contexts, "dsh").map((entry) => entry.id)).toEqual([
      "busy",
      "nap",
      "done-one",
    ]);
    expect(hqContextsForAgent(next.contexts, "claude")).toHaveLength(0);
  });

  it("upserts by instance name and updates status only for that instance", () => {
    const withBoth = hqRegistryUpsertContext(
      hqRegistryUpsertContext(registry, context("a", "dsh", "idle")),
      context("b", "claude", "idle"),
    );
    expect(hqRegistryUpsertContext(withBoth, context("a", "dsh", "running")).contexts).toEqual([
      context("a", "dsh", "running"),
      context("b", "claude", "idle"),
    ]);
    expect(hqRegistrySetContextStatus(withBoth, "b", "stopped").contexts).toEqual([
      context("a", "dsh", "idle"),
      context("b", "claude", "stopped"),
    ]);
  });

  it("drops instances with their contact and detaches them when their room is deleted", () => {
    const withInstance = hqRegistryUpsertContext(
      hqRegistryToEditable({
        agents: [...registry.agents],
        rooms: [...registry.rooms],
        membershipRequests: [],
        tasks: [],
        contexts: [],
        internalMessages: [],
        events: [],
        observations: [],
      }),
      { ...context("wip", "dsh", "running"), roomId: "group" },
    );
    expect(hqRegistryRemoveContext(withInstance, "wip").contexts).toHaveLength(0);
    expect(hqRegistryRemoveAgent(withInstance, "dsh").contexts).toHaveLength(0);
    const detached = hqRegistryRemoveRoom(withInstance, "group");
    expect(detached.contexts[0]?.roomId).toBeUndefined();
  });

  it("hides instances whose contact or room no longer exists", () => {
    const saved = {
      agents: registry.agents,
      rooms: registry.rooms,
      membershipRequests: [],
      tasks: [],
      contexts: [
        context("fine", "dsh", "idle"),
        context("orphan", "ghost", "idle"),
        { ...context("ghost-room", "dsh", "idle"), roomId: "deleted" },
      ],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(resolveHqRegistry(saved).contexts.map((entry) => entry.id)).toEqual(["fine"]);
  });
});

describe("HQ internal bus", () => {
  const registry = hqRegistryToEditable(null);
  const context = (id: string, agentKey: string): HqContext => ({
    id,
    agentKey,
    threadId: ThreadId.make("mcp:00000000-0000-4000-8000-000000000003"),
    status: "idle",
  });
  const internal = (
    id: string,
    fromContextId: string,
    toContextId: string | undefined,
    kind: HqInternalMessage["kind"],
    ts: number,
  ): HqInternalMessage => ({
    id,
    agentKey: "dsh",
    fromContextId,
    ...(toContextId === undefined ? {} : { toContextId }),
    kind,
    body: "internal " + id,
    ts,
  });

  it("moves instance traffic inside one identity without touching the room timeline", () => {
    const seated = hqRegistryUpsertContext(
      hqRegistryUpsertContext(registry, context("a", "dsh")),
      context("b", "dsh"),
    );
    const roomBefore = toHqTimeline(
      [message({ id: "m1", createdBy: "user", text: "room chatter" })],
      HQ_GROUP_ROOM,
    );
    const delegated = hqRegistryAppendInternalMessage(
      seated,
      internal("i1", "a", undefined, "delegation", 2000),
    );
    const answered = hqRegistryAppendInternalMessage(
      delegated,
      internal("i2", "b", "a", "result", 3000),
    );
    expect(hqInternalMessagesForAgent(answered.internalMessages, "dsh").map((e) => e.id)).toEqual([
      "i2",
      "i1",
    ]);
    expect(hqInternalMessagesForAgent(answered.internalMessages, "claude")).toHaveLength(0);
    const roomAfter = toHqTimeline(
      [message({ id: "m1", createdBy: "user", text: "room chatter" })],
      HQ_GROUP_ROOM,
    );
    expect(roomAfter).toEqual(roomBefore);
  });

  it("rejects internal traffic that is not inside a single identity", () => {
    const seated = hqRegistryUpsertContext(
      hqRegistryUpsertContext(registry, context("a", "dsh")),
      context("c", "claude"),
    );
    // directed across identities
    expect(hqRegistryAppendInternalMessage(seated, internal("x", "a", "c", "message", 1000))).toBe(
      seated,
    );
    // sender claims an identity its instance does not belong to
    expect(
      hqRegistryAppendInternalMessage(seated, {
        ...internal("x", "a", undefined, "message", 1000),
        agentKey: "claude",
      }),
    ).toBe(seated);
    // unknown sender or recipient
    expect(
      hqRegistryAppendInternalMessage(seated, internal("x", "ghost", undefined, "message", 1000)),
    ).toBe(seated);
    expect(
      hqRegistryAppendInternalMessage(seated, internal("x", "a", "ghost", "message", 1000)),
    ).toBe(seated);
    expect(seated.internalMessages).toHaveLength(0);
  });

  it("shows a promoted instance in its room under its identity's signature", () => {
    const promoted = hqRegistryUpsertContext(
      hqRegistryUpsertContext(registry, { ...context("a", "dsh"), roomId: "group" }),
      context("quiet", "dsh"),
    );
    const visible = hqContextsForRoom(promoted.contexts, "group");
    expect(visible.map((entry) => entry.id)).toEqual(["a"]);
    for (const entry of visible) {
      expect(entry.agentKey).toBe("dsh");
    }
    expect(hqContextsForRoom(promoted.contexts, "codex")).toHaveLength(0);
  });

  it("clears the bus with its identity, its instances, and on demand", () => {
    const seated = hqRegistryUpsertContext(
      hqRegistryUpsertContext(registry, context("a", "dsh")),
      context("b", "dsh"),
    );
    const withBus = hqRegistryAppendInternalMessage(
      seated,
      internal("i1", "a", "b", "message", 1000),
    );
    expect(hqRegistryRemoveContext(withBus, "a").internalMessages).toHaveLength(0);
    expect(hqRegistryClearInternalMessages(withBus, "dsh").internalMessages).toHaveLength(0);
    // another identity's bus survives a dsh drain but dies with its identity
    const mixed = hqRegistryUpsertContext(seated, context("c", "claude"));
    const claudeBus = hqRegistryAppendInternalMessage(mixed, {
      ...internal("i2", "c", undefined, "message", 1000),
      agentKey: "claude",
    });
    expect(hqRegistryClearInternalMessages(claudeBus, "dsh").internalMessages).toHaveLength(1);
    expect(hqRegistryRemoveAgent(claudeBus, "claude").internalMessages).toHaveLength(0);
  });
});

describe("HQ membership approval", () => {
  const registry = hqRegistryToEditable(null);
  const groupMembers = HQ_GROUP_ROOM.kind === "group" ? HQ_GROUP_ROOM.memberKeys : [];
  const subroom: Extract<HqRoom, { kind: "group" }> = {
    id: "sub",
    name: "子群",
    threadId: HQ_GROUP_ROOM.threadId,
    parentRoomId: "group",
    kind: "group",
    memberKeys: ["dsh"],
  };
  const request = (
    id: string,
    roomId: string,
    agentKey: string,
    requestedBy = "dsh",
  ): HqMembershipRequest => ({ id, roomId, agentKey, requestedBy, state: "pending", ts: 1000 });

  it("records an invitation as pending without touching the room's members", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const invited = hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude"));
    expect(invited.membershipRequests.map((entry) => entry.id)).toEqual(["r1"]);
    expect(invited.membershipRequests[0]).toMatchObject({ state: "pending" });
    const sub = invited.rooms.find((room) => room.id === "sub");
    expect(sub?.kind === "group" ? sub.memberKeys : []).toEqual(["dsh"]);
    // The main group is untouched by another room's invitation.
    const mainGroup = invited.rooms.find((room) => room.id === "group");
    expect(mainGroup?.kind === "group" ? mainGroup.memberKeys : []).toEqual(groupMembers);
  });

  it("approves a pending invitation into the room's members, exactly once", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const invited = hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude"));
    const approved = hqRegistryDecideRoomMembership(invited, "r1", "approved");
    const sub = approved.rooms.find((room) => room.id === "sub");
    expect(sub?.kind === "group" ? sub.memberKeys : []).toEqual(["dsh", "claude"]);
    expect(approved.membershipRequests[0]).toMatchObject({ state: "approved" });
    // A decided request settles no second time.
    expect(hqRegistryDecideRoomMembership(approved, "r1", "rejected")).toBe(approved);
    // Approving twice keeps the members list without duplicates.
    expect(hqRegistryRequestRoomMembership(approved, request("r2", "sub", "claude"))).toBe(
      approved,
    );
  });

  it("rejects a pending invitation without changing the room", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const invited = hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude"));
    const rejected = hqRegistryDecideRoomMembership(invited, "r1", "rejected");
    const subRoom = rejected.rooms.find((room) => room.id === "sub");
    expect(subRoom?.kind === "group" ? subRoom.memberKeys : []).toEqual(["dsh"]);
    expect(rejected.membershipRequests[0]).toMatchObject({ state: "rejected" });
  });

  it("drops pointless or invalid invitations instead of recording them", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const seated = withRoom;
    // already a member
    expect(hqRegistryRequestRoomMembership(seated, request("r1", "sub", "dsh"))).toBe(seated);
    // unknown contact
    expect(hqRegistryRequestRoomMembership(seated, request("r1", "sub", "ghost"))).toBe(seated);
    // not a group room (direct rooms have no memberKeys to extend)
    expect(hqRegistryRequestRoomMembership(seated, request("r1", "claude", "codex"))).toBe(seated);
    // unknown room
    expect(hqRegistryRequestRoomMembership(seated, request("r1", "gone", "claude"))).toBe(seated);
    // duplicate pending invitation for the same room and contact
    const invited = hqRegistryRequestRoomMembership(seated, request("r1", "sub", "claude"));
    expect(hqRegistryRequestRoomMembership(invited, request("r2", "sub", "claude"))).toBe(invited);
    // deciding a request that was never filed is a no-op
    expect(hqRegistryDecideRoomMembership(seated, "missing", "approved")).toBe(seated);
    expect(seated.membershipRequests).toHaveLength(0);
  });

  it("lists a room's requests pending-first and clears them with the room or contact", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const second = { ...subroom, id: "sub2" };
    const seated = hqRegistryUpsertRoom(withRoom, second);
    const invited = hqRegistryRequestRoomMembership(
      hqRegistryRequestRoomMembership(seated, request("r1", "sub", "claude")),
      request("r2", "sub2", "codex"),
    );
    expect(hqMembershipRequestsForRoom(invited.membershipRequests, "sub").map((e) => e.id)).toEqual(
      ["r1"],
    );
    expect(hqRegistryRemoveRoom(invited, "sub").membershipRequests.map((e) => e.id)).toEqual([
      "r2",
    ]);
    // Removing a contact only clears that contact's invitations; others survive.
    expect(hqRegistryRemoveAgent(invited, "codex").membershipRequests.map((e) => e.id)).toEqual([
      "r1",
    ]);
  });

  it("hides invitations whose room or contact no longer exists", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const invited = hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude"));
    const saved = {
      agents: invited.agents.filter((agent) => agent.key !== "claude"),
      rooms: invited.rooms,
      membershipRequests: invited.membershipRequests,
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(resolveHqRegistry(saved).membershipRequests).toHaveLength(0);
  });
});

describe("HQ seat-initiated membership", () => {
  const registry = hqRegistryToEditable(null);
  const subroom: Extract<HqRoom, { kind: "group" }> = {
    id: "sub",
    name: "子群",
    threadId: HQ_GROUP_ROOM.threadId,
    parentRoomId: "group",
    kind: "group",
    memberKeys: ["dsh"],
  };
  const request = (
    id: string,
    roomId: string,
    agentKey: string,
    requestedBy: string,
  ): HqMembershipRequest => ({ id, roomId, agentKey, requestedBy, state: "pending", ts: 1000 });

  it("lets a member invite others into the room", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    // dsh is a member of sub and invites claude on its own.
    const invited = hqRegistryRequestRoomMembership(
      withRoom,
      request("r1", "sub", "claude", "dsh"),
    );
    expect(invited.membershipRequests[0]).toMatchObject({
      agentKey: "claude",
      requestedBy: "dsh",
      state: "pending",
    });
  });

  it("lets a contact ask to join a room it is not a member of", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    const joined = hqRegistryRequestRoomMembership(
      withRoom,
      request("r1", "sub", "codex", "codex"),
    );
    expect(joined.membershipRequests[0]).toMatchObject({ agentKey: "codex", state: "pending" });
    const approved = hqRegistryDecideRoomMembership(joined, "r1", "approved");
    const sub = approved.rooms.find((room) => room.id === "sub");
    expect(sub?.kind === "group" ? sub.memberKeys : []).toEqual(["dsh", "codex"]);
  });

  it("rejects invitations raised by contacts that are not members and not the invitee", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    // codex is not a member of sub, so it cannot invite claude there.
    expect(hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude", "codex"))).toBe(
      withRoom,
    );
    // an unknown requester key is dropped the same way
    expect(hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude", "ghost"))).toBe(
      withRoom,
    );
    expect(withRoom.membershipRequests).toHaveLength(0);
  });

  it("drops a request whose raising seat was removed, keeping others", () => {
    const withRoom = hqRegistryUpsertRoom(registry, subroom);
    // dsh (member) invites claude; claude is approved, then invites codex.
    const claudeIn = hqRegistryDecideRoomMembership(
      hqRegistryRequestRoomMembership(withRoom, request("r1", "sub", "claude", "dsh")),
      "r1",
      "approved",
    );
    const both = hqRegistryRequestRoomMembership(claudeIn, request("r2", "sub", "codex", "claude"));
    expect(both.membershipRequests.map((entry) => entry.id)).toEqual(["r1", "r2"]);
    // Removing claude kills r1 (invitee gone) and r2 (its pending requester gone).
    const withoutClaude = hqRegistryRemoveAgent(both, "claude");
    expect(withoutClaude.membershipRequests).toHaveLength(0);
    // …and the resolver hides the stale pair too when a saved copy still carries it.
    const saved = {
      agents: both.agents.filter((agent) => agent.key !== "claude"),
      rooms: both.rooms,
      membershipRequests: both.membershipRequests,
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(resolveHqRegistry(saved).membershipRequests).toHaveLength(0);
  });

  it("keeps a task's seat creator through the round-trip", () => {
    const seated = hqRegistryUpsertTask(registry, {
      id: "t1",
      title: "seat task",
      roomId: "group",
      status: "proposed",
      createdBy: "claude",
    });
    expect(seated.tasks[0]?.createdBy).toBe("claude");
    const saved = {
      agents: seated.agents,
      rooms: seated.rooms,
      membershipRequests: seated.membershipRequests,
      tasks: seated.tasks,
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    expect(resolveHqRegistry(saved).tasks[0]?.createdBy).toBe("claude");
    // The task outlives its creator; only the label falls back to the raw key.
    expect(hqRegistryRemoveAgent(seated, "claude").tasks[0]?.createdBy).toBe("claude");
  });
});

describe("HQ room roles", () => {
  const ownedRoom: Extract<HqRoom, { kind: "group" }> = {
    id: "owned",
    name: "owned room",
    threadId: HQ_GROUP_ROOM.threadId,
    kind: "group",
    memberKeys: ["dsh"],
    ownerKey: "claude",
    observerKeys: ["codex"],
  };

  it("ranks owner over member over observer and leaves direct rooms without roles", () => {
    expect(hqRoomRole(ownedRoom, "claude")).toBe("owner");
    expect(hqRoomRole(ownedRoom, "dsh")).toBe("member");
    expect(hqRoomRole(ownedRoom, "codex")).toBe("observer");
    const double: Extract<HqRoom, { kind: "group" }> = {
      ...ownedRoom,
      memberKeys: ["dsh", "codex"],
    };
    expect(hqRoomRole(double, "codex")).toBe("member");
    expect(hqRoomRole(ownedRoom, "opencode")).toBeNull();
    expect(hqRoomRole(HQ_GROUP_ROOM.kind === "direct" ? HQ_GROUP_ROOM : HQ_ROOMS[1]!, "dsh")).toBe(
      null,
    );
  });

  it("lets everyone dispatch except observers", () => {
    expect(hqRoomCanDispatch(ownedRoom, "claude")).toBe(true);
    expect(hqRoomCanDispatch(ownedRoom, "dsh")).toBe(true);
    expect(hqRoomCanDispatch(ownedRoom, "codex")).toBe(false);
    expect(hqRoomCanDispatch(ownedRoom, "opencode")).toBe(true);
  });

  it("cleans stale role references while resolving a saved registry", () => {
    const saved = {
      agents: [...HQ_AGENTS],
      rooms: [
        { ...ownedRoom, ownerKey: "ghost", observerKeys: ["ghost", "dsh", "codex"] },
      ] as HqRoom[],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    };
    const resolved = resolveHqRegistry(saved).rooms.find((room) => room.id === "owned");
    if (resolved?.kind !== "group") throw new Error("expected the group room back");
    // A dangling owner falls back to user ownership; ghost observers and
    // observers who are already members disappear; codex stays observer.
    expect(resolved.ownerKey).toBeUndefined();
    expect(resolved.observerKeys).toEqual(["codex"]);
    const emptyRoles: Extract<HqRoom, { kind: "group" }> = {
      id: "bare",
      name: "bare",
      threadId: HQ_GROUP_ROOM.threadId,
      kind: "group",
      memberKeys: ["dsh"],
    };
    const bare = resolveHqRegistry({
      ...saved,
      rooms: [emptyRoles as HqRoom],
    }).rooms.find((room) => room.id === "bare");
    expect(bare?.kind === "group" ? bare.observerKeys : []).toBeUndefined();
    expect(bare?.kind === "group" ? bare.ownerKey : []).toBeUndefined();
  });

  it("strips a removed contact from member, owner and observer slots", () => {
    const registry = hqRegistryToEditable({
      agents: [...HQ_AGENTS],
      rooms: [ownedRoom as HqRoom],
      membershipRequests: [],
      tasks: [],
      contexts: [],
      internalMessages: [],
      events: [],
      observations: [],
    });
    const withoutClaude = hqRegistryRemoveAgent(registry, "claude");
    const room = withoutClaude.rooms.find((entry) => entry.id === "owned");
    if (room?.kind !== "group") throw new Error("expected the group room back");
    expect(room.ownerKey).toBeUndefined();
    expect(room.memberKeys).toEqual(["dsh"]);
    expect(room.observerKeys).toEqual(["codex"]);
    const withoutCodex = hqRegistryRemoveAgent(registry, "codex");
    const codexRoom = withoutCodex.rooms.find((entry) => entry.id === "owned");
    if (codexRoom?.kind !== "group") throw new Error("expected the group room back");
    expect(codexRoom.ownerKey).toBe("claude");
    expect(codexRoom.observerKeys).toBeUndefined();
  });
});

describe("HQ event ledger", () => {
  const room = (): HqRegistry => hqRegistryToEditable(null);

  function ledger(registry: HqRegistry): readonly HqEventSetting[] {
    return registry.events;
  }

  it("assigns monotonic per-room sequences and ignores caller-provided seq", () => {
    const base = room();
    const stamped = hqRegistryAppendEvent(base, {
      id: "e1",
      roomId: HQ_GROUP_ROOM.id,
      seq: 99,
      kind: "dispatch",
      actorId: "user",
      payloadRef: "task:1",
      at: 1000,
    });
    const second = hqRegistryAppendEvent(stamped, {
      id: "e2",
      roomId: HQ_GROUP_ROOM.id,
      kind: "approval",
      actorId: "dsh",
      at: 2000,
    });
    const other = hqRegistryAppendEvent(second, {
      id: "e3",
      roomId: HQ_ROOMS[1]!.id,
      kind: "completion",
      actorId: "user",
      at: 3000,
    });
    expect(hqEventsForRoom(ledger(other), HQ_GROUP_ROOM.id).map((event) => event.seq)).toEqual([
      1, 2,
    ]);
    expect(hqEventsForRoom(ledger(other), HQ_ROOMS[1]!.id).map((event) => event.seq)).toEqual([1]);
    expect(
      hqRegistryAppendEvent(other, {
        id: "e4",
        roomId: HQ_GROUP_ROOM.id,
        kind: "disconnect",
        actorId: "user",
        at: 4000,
      }).events,
    ).toHaveLength(4);
    expect(hqRoomLatestSeq(ledger(other), HQ_GROUP_ROOM.id)).toBe(2);
    expect(hqRoomLatestSeq(ledger(other), "nowhere")).toBe(0);
  });

  it("drops events for unknown rooms or actors", () => {
    const base = room();
    const ghostRoom = hqRegistryAppendEvent(base, {
      id: "e1",
      roomId: "ghost",
      kind: "dispatch",
      actorId: "user",
      at: 1,
    });
    expect(ghostRoom).toBe(base);
    const ghostActor = hqRegistryAppendEvent(base, {
      id: "e2",
      roomId: HQ_GROUP_ROOM.id,
      kind: "dispatch",
      actorId: "ghost",
      at: 1,
    });
    expect(ghostActor).toBe(base);
  });

  it("cleans orphaned events while resolving and on cascading removals", () => {
    const tempRoom: HqRoom = {
      id: "temp",
      name: "temp",
      threadId: HQ_GROUP_ROOM.threadId,
      kind: "group",
      memberKeys: ["dsh"],
    };
    const seeded = hqRegistryAppendEvent(
      hqRegistryAppendEvent(hqRegistryUpsertRoom(room(), tempRoom), {
        id: "ok",
        roomId: HQ_GROUP_ROOM.id,
        kind: "dispatch",
        actorId: "user",
        at: 1,
      }),
      { id: "temp-ev", roomId: "temp", kind: "dispatch", actorId: "user", at: 2 },
    );
    const staleActor = hqRegistryAppendEvent(seeded, {
      id: "stale-actor",
      roomId: HQ_GROUP_ROOM.id,
      kind: "dispatch",
      actorId: "ghost",
      at: 3,
    });
    expect(staleActor).toBe(seeded);

    // Removing a room cascades to its ledger; resolve then has no orphans left.
    const removedRoom = hqRegistryRemoveRoom(staleActor, "temp");
    expect(removedRoom.events.map((event) => event.id)).toEqual(["ok"]);
    const withDshEvent = hqRegistryAppendEvent(staleActor, {
      id: "dsh-ev",
      roomId: HQ_GROUP_ROOM.id,
      kind: "approval",
      actorId: "dsh",
      at: 4,
    });
    const removedAgent = hqRegistryRemoveAgent(withDshEvent, "dsh");
    expect(removedAgent.events.map((event) => event.id)).toEqual(["ok", "temp-ev"]);

    // Events can only reference rooms that existed when written, so saved ledgers
    // with dangling entries are cleaned up while resolving.
    const dangling = resolveHqRegistry({
      ...staleActor,
      events: [
        ...staleActor.events,
        { id: "ghost-ev", roomId: "gone", seq: 99, kind: "dispatch", actorId: "user", at: 9 },
        {
          id: "ghost-actor",
          roomId: HQ_GROUP_ROOM.id,
          seq: 100,
          kind: "dispatch",
          actorId: "ghost",
          at: 10,
        },
      ],
    });
    expect(dangling.events.map((event) => event.id)).toEqual(["ok", "temp-ev"]);
  });
});

describe("HQ event wiring", () => {
  const base = (): HqRegistry => hqRegistryToEditable(null);

  function seededWithRequest(): HqRegistry {
    const registry = hqRegistryToEditable(null);
    const subgroup: HqRoom = {
      id: "sub",
      name: "sub",
      threadId: HQ_GROUP_ROOM.threadId,
      kind: "group",
      memberKeys: ["dsh"],
    };
    return hqRegistryRequestRoomMembership(hqRegistryUpsertRoom(registry, subgroup), {
      id: "req-1",
      roomId: "sub",
      agentKey: "codex",
      requestedBy: "user",
      state: "pending",
      ts: 1,
    });
  }

  it("stamps an approval event when a decision settles", () => {
    const seated = seededWithRequest();
    const approved = hqRegistryDecideRoomMembershipWithEvent(seated, "req-1", "approved", 5000);
    const events = approved.events.filter((event) => event.kind === "approval");
    expect(events.map((event) => event.id)).toEqual(["decision-req-1"]);
    expect(events[0]).toMatchObject({
      roomId: "sub",
      actorId: "user",
      payloadRef: "membership:req-1",
      at: 5000,
    });
    const sub = approved.rooms.find((room) => room.id === "sub");
    expect(sub?.kind === "group" ? sub.memberKeys : []).toContain("codex");

    // A second settle attempt is refused and records no extra event.
    const again = hqRegistryDecideRoomMembershipWithEvent(approved, "req-1", "rejected", 6000);
    expect(again).toBe(approved);

    // Refusal still stamps the decision, pointing at the same request.
    const second = seededWithRequest();
    const rejected = hqRegistryDecideRoomMembershipWithEvent(second, "req-1", "rejected", 7000);
    expect(rejected.events.filter((event) => event.kind === "approval")).toHaveLength(1);
    const subRoom = rejected.rooms.find((room) => room.id === "sub");
    expect(subRoom?.kind === "group" ? subRoom.memberKeys : []).toEqual(["dsh"]);
  });

  it("stamps dispatch and completion events along task transitions", () => {
    const withTask = hqRegistryUpsertTask(base(), {
      id: "tk-1",
      roomId: HQ_GROUP_ROOM.id,
      agentKey: "claude",
      title: "wire the ledger",
      branch: "feat/ledger",
      status: "proposed",
      createdBy: "user",
    });
    const approved = hqRegistrySetTaskStatus(withTask, "tk-1", "approved", { at: 100 });
    expect(approved.events).toEqual([]);

    const dispatched = hqRegistrySetTaskStatus(approved, "tk-1", "running", {
      providerRef: "p-1",
      at: 200,
    });
    const dispatches = dispatched.events.filter((event) => event.kind === "dispatch");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      roomId: HQ_GROUP_ROOM.id,
      actorId: "user",
      payloadRef: "task:tk-1",
      at: 200,
    });

    const finished = hqRegistrySetTaskStatus(dispatched, "tk-1", "done", {
      resultRef: "r-1",
      at: 300,
    });
    const completions = finished.events.filter((event) => event.kind === "completion");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ actorId: "claude", payloadRef: "task:tk-1", at: 300 });

    // Refused transitions and ledger-silent states record nothing.
    const stuck = hqRegistrySetTaskStatus(finished, "tk-1", "running");
    expect(stuck).toBe(finished);
    const blocked = hqRegistrySetTaskStatus(dispatched, "tk-1", "blocked", { at: 400 });
    expect(blocked.events.filter((event) => event.kind === "completion")).toEqual([]);
  });
});

describe("HQ observations", () => {
  const base = (): HqRegistry => hqRegistryToEditable(null);

  it("records attributed observations and rejects unknown authors", () => {
    const root = base();
    const observed = hqRegistryAppendObservation(root, {
      id: "obs-1",
      threadId: "mcp:t1",
      authorKey: "user",
      summary: "Decided to split the parser.",
      ts: 100,
    });
    const second = hqRegistryAppendObservation(observed, {
      id: "obs-2",
      threadId: "mcp:t1",
      authorKey: "dsh",
      summary: "Follow-up on error codes.",
      ts: 200,
    });
    const otherThread = hqRegistryAppendObservation(second, {
      id: "obs-3",
      threadId: "mcp:t2",
      authorKey: "claude",
      summary: "Unrelated thread.",
      ts: 300,
    });
    expect(hqObservationsForThread(otherThread.observations, "mcp:t1").map((o) => o.id)).toEqual([
      "obs-2",
      "obs-1",
    ]);
    expect(hqObservationsForThread(otherThread.observations, "mcp:t2").map((o) => o.id)).toEqual([
      "obs-3",
    ]);

    const ghost = hqRegistryAppendObservation(otherThread, {
      id: "obs-4",
      threadId: "mcp:t1",
      authorKey: "ghost",
      summary: "nope",
      ts: 400,
    });
    expect(ghost).toBe(otherThread);
  });

  it("removes by id, cascades on agent removal, and resolves orphans", () => {
    const root = base();
    const seeded = hqRegistryAppendObservation(
      hqRegistryAppendObservation(root, {
        id: "user-obs",
        threadId: "mcp:t1",
        authorKey: "user",
        summary: "user note",
        ts: 1,
      }),
      { id: "dsh-obs", threadId: "mcp:t1", authorKey: "dsh", summary: "seat note", ts: 2 },
    );

    const dropped = hqRegistryRemoveObservation(seeded, "dsh-obs");
    expect(dropped.observations.map((observation) => observation.id)).toEqual(["user-obs"]);
    expect(hqRegistryRemoveObservation(dropped, "nowhere")).toBe(dropped);

    const reseeded = hqRegistryAppendObservation(dropped, {
      id: "dsh-obs-2",
      threadId: "mcp:t1",
      authorKey: "dsh",
      summary: "seat note again",
      ts: 3,
    });
    const removedAgent = hqRegistryRemoveAgent(reseeded, "dsh");
    expect(removedAgent.observations.map((observation) => observation.id)).toEqual(["user-obs"]);

    const dangling = resolveHqRegistry({
      ...reseeded,
      observations: [
        ...reseeded.observations,
        { id: "ghost-obs", threadId: "mcp:t1", authorKey: "ghost", summary: "orphan", ts: 9 },
      ],
    });
    expect(dangling.observations.map((observation) => observation.id)).toEqual([
      "user-obs",
      "dsh-obs-2",
    ]);
  });
});
