import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  EMPTY_HQ_REGISTRY,
  HQ_MESSAGE_CAP_PER_ROOM,
  HQ_MUTE_WINDOW_MS,
  HqRegistry,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqRegistry as HqRegistryType,
  hqMembershipAutoDecision,
  hqMessagesBeyondCap,
  hqMessagesForRoom,
  hqAgentEnvironmentId,
  hqModeratorRecords,
  hqRegistryAppendMessage,
  hqRegistryDropMessages,
  hqRegistryMarkRead,
  hqRegistryRetractAction,
  hqRegistrySetMessageDelivery,
  hqRoomDispatchTargets,
  hqRoomModeratorKey,
  hqRoomMutedAgentKeys,
  hqRoomOfflineMemberKeys,
  hqUnreadCount,
  hqUnreadMentions,
} from "./hqRegistry.ts";

const agent = (key: string, admission?: "admitted" | "pending"): HqAgentSetting => ({
  key,
  name: key.toUpperCase(),
  shortName: key,
  seatThreadId: `thread-${key}` as HqAgentSetting["seatThreadId"],
  model: "model",
  color: "#000000",
  ...(admission === undefined ? {} : { admission }),
});

const decodeRegistry = Schema.decodeSync(HqRegistry);

const baseRegistry: HqRegistryType = {
  ...EMPTY_HQ_REGISTRY,
  agents: [agent("claude"), agent("codex"), agent("dsh"), agent("pending-agent", "pending")],
  rooms: [
    {
      id: "room-1",
      name: "Room",
      threadId: "thread-room-1" as HqAgentSetting["seatThreadId"],
      kind: "group",
      memberKeys: ["claude", "codex", "pending-agent"],
      observerKeys: ["dsh"],
    },
    {
      id: "dm-dsh",
      name: "DSH",
      threadId: "thread-dm-dsh" as HqAgentSetting["seatThreadId"],
      kind: "direct",
      agentKey: "dsh",
    },
  ],
};

const row = (
  id: string,
  roomId: string,
  authorKey: string,
  createdAt: number,
  extra: Partial<HqMessageSetting> = {},
) => ({
  id,
  roomId,
  authorKey,
  kind: "text" as const,
  body: id,
  mentions: [],
  createdAt,
  delivery: "sent" as const,
  attention: false,
  ...extra,
});

describe("HqRegistry message log", () => {
  it("decodes a registry written before the log existed", () => {
    const decoded = decodeRegistry({ agents: [], rooms: [] });
    expect(decoded.messages).toBeUndefined();
    expect(decoded.readMarks).toBeUndefined();
    expect(decoded.joinPolicy).toBeUndefined();
    expect(hqMessagesForRoom(decoded.messages, "any")).toEqual([]);
  });

  it("appends rows and orders them by creation time, then append order", () => {
    let registry = hqRegistryAppendMessage(baseRegistry, row("b", "room-1", "claude", 20));
    registry = hqRegistryAppendMessage(registry, row("a", "room-1", "user", 10));
    registry = hqRegistryAppendMessage(registry, row("c", "room-1", "codex", 20));
    expect(hqMessagesForRoom(registry.messages, "room-1").map((message) => message.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("refuses rows for unknown rooms, unknown contacts and non-members", () => {
    expect(hqRegistryAppendMessage(baseRegistry, row("x", "nope", "user", 1))).toBe(baseRegistry);
    expect(hqRegistryAppendMessage(baseRegistry, row("x", "room-1", "ghost", 1))).toBe(
      baseRegistry,
    );
    // dsh only observes room-1.
    expect(hqRegistryAppendMessage(baseRegistry, row("x", "room-1", "dsh", 1))).toBe(baseRegistry);
    // codex is not the contact of the dsh direct room.
    expect(hqRegistryAppendMessage(baseRegistry, row("x", "dm-dsh", "codex", 1))).toBe(
      baseRegistry,
    );
    const ok = hqRegistryAppendMessage(baseRegistry, row("x", "dm-dsh", "dsh", 1));
    expect(ok.messages).toHaveLength(1);
  });

  it("treats a repeated id as the same row, so a retried delivery shows once", () => {
    const once = hqRegistryAppendMessage(baseRegistry, row("a", "room-1", "claude", 1));
    const twice = hqRegistryAppendMessage(once, row("a", "room-1", "claude", 2));
    expect(twice).toBe(once);
  });

  it("reports the rows beyond the cap, oldest first, and drops them by id", () => {
    let registry = baseRegistry;
    for (let index = 0; index < HQ_MESSAGE_CAP_PER_ROOM + 2; index += 1) {
      registry = hqRegistryAppendMessage(registry, row(`m${index}`, "room-1", "user", index));
    }
    const beyond = hqMessagesBeyondCap(registry.messages, "room-1");
    expect(beyond.map((message) => message.id)).toEqual(["m0", "m1"]);
    const trimmed = hqRegistryDropMessages(
      registry,
      beyond.map((message) => message.id),
    );
    expect(hqMessagesForRoom(trimmed.messages, "room-1")).toHaveLength(HQ_MESSAGE_CAP_PER_ROOM);
    expect(hqMessagesForRoom(trimmed.messages, "room-1")[0]?.id).toBe("m2");
    expect(hqMessagesBeyondCap(trimmed.messages, "room-1")).toEqual([]);
  });

  it("updates delivery and moves the read mark forward only", () => {
    let registry = hqRegistryAppendMessage(baseRegistry, row("a", "room-1", "user", 1));
    registry = hqRegistryAppendMessage(registry, row("b", "room-1", "claude", 2));
    registry = hqRegistryAppendMessage(registry, row("c", "room-1", "codex", 3));
    expect(hqRegistrySetMessageDelivery(registry, "b", "failed").messages?.[1]?.delivery).toBe(
      "failed",
    );
    expect(hqRegistrySetMessageDelivery(registry, "missing", "failed")).toBe(registry);

    const marked = hqRegistryMarkRead(registry, "room-1", "b");
    expect(marked.readMarks).toEqual({ "room-1": "b" });
    expect(hqRegistryMarkRead(marked, "room-1", "a")).toBe(marked);
    expect(hqRegistryMarkRead(registry, "room-1", "missing")).toBe(registry);
  });

  it("counts unread rows from others, skipping plain system rows but not attention", () => {
    const messages = [
      row("a", "room-1", "user", 1),
      row("b", "room-1", "claude", 2),
      row("c", "room-1", "system", 3, { kind: "system" }),
      row("d", "room-1", "system", 4, { kind: "system", attention: true, action: "escalate" }),
      row("e", "room-1", "codex", 5, { kind: "mention", mentions: ["user"] }),
      row("f", "dm-dsh", "dsh", 6),
    ];
    expect(hqUnreadCount(messages, undefined, "room-1")).toBe(3);
    expect(hqUnreadCount(messages, { "room-1": "b" }, "room-1")).toBe(2);
    expect(hqUnreadCount(messages, { "room-1": "e" }, "room-1")).toBe(0);
    expect(hqUnreadCount(messages, undefined, "dm-dsh")).toBe(1);
    expect(
      hqUnreadMentions(messages, { "room-1": "b" }, "room-1").map((message) => message.id),
    ).toEqual(["e"]);
  });
});

describe("HqRegistry moderator", () => {
  it("resolves the moderator: the room owner, else the registry moderator, else the host", () => {
    const room = baseRegistry.rooms[0]!;
    const owned = { ...room, kind: "group" as const, ownerKey: "codex" };
    expect(hqRoomModeratorKey(baseRegistry, room)).toBe("host");
    expect(hqRoomModeratorKey({ moderator: { agentKey: "dsh" } }, room)).toBe("dsh");
    expect(hqRoomModeratorKey({ moderator: { agentKey: "dsh" } }, owned)).toBe("codex");
  });

  it("settles join requests by policy", () => {
    expect(hqMembershipAutoDecision(baseRegistry, "dsh")).toBeNull();
    expect(hqMembershipAutoDecision({ joinPolicy: "open" }, "dsh")).toBe("approve");
    expect(hqMembershipAutoDecision({ joinPolicy: "whitelist", whitelist: ["dsh"] }, "dsh")).toBe(
      "approve",
    );
    expect(
      hqMembershipAutoDecision({ joinPolicy: "whitelist", whitelist: ["claude"] }, "dsh"),
    ).toBeNull();
  });

  it("lists records newest first and knows who is muted until a retract or the window ends", () => {
    const messages = [
      row("mute-1", "room-1", "host", 1_000, {
        kind: "system",
        action: "mute",
        targetKey: "claude",
      }),
      row("chat", "room-1", "codex", 1_500),
      row("approve-1", "room-1", "host", 2_000, {
        kind: "system",
        action: "auto-approve",
        targetKey: "codex",
      }),
      row("undo-1", "room-1", "user", 2_500, {
        kind: "system",
        action: "mute",
        targetKey: "claude",
        retractsId: "mute-1",
      }),
    ];
    expect(hqModeratorRecords(messages, "room-1").map((message) => message.id)).toEqual([
      "undo-1",
      "approve-1",
      "mute-1",
    ]);
    expect([...hqRoomMutedAgentKeys(messages, "room-1", 1_200)]).toEqual(["claude"]);
    // The retract is stamped at 2_500: before it the mute holds, after it the contact speaks again.
    expect([...hqRoomMutedAgentKeys(messages, "room-1", 2_200)]).toEqual(["claude"]);
    expect([...hqRoomMutedAgentKeys(messages, "room-1", 2_600)]).toEqual([]);
    expect([
      ...hqRoomMutedAgentKeys(messages.slice(0, 2), "room-1", 1_000 + HQ_MUTE_WINDOW_MS + 1),
    ]).toEqual([]);
  });

  it("retracts a record once and refuses rows that are not actions", () => {
    const muted = hqRegistryAppendMessage(
      baseRegistry,
      row("mute-1", "room-1", "host", 1_000, {
        kind: "system",
        action: "mute",
        targetKey: "claude",
      }),
    );
    const undone = hqRegistryRetractAction(muted, "mute-1", 2_000);
    expect(undone.messages?.[1]).toMatchObject({
      id: "undo-mute-1",
      authorKey: "user",
      action: "mute",
      targetKey: "claude",
      retractsId: "mute-1",
    });
    expect(hqRegistryRetractAction(undone, "mute-1", 3_000)).toBe(undone);
    expect(hqRegistryRetractAction(undone, "undo-mute-1", 3_000)).toBe(undone);
    const chat = hqRegistryAppendMessage(baseRegistry, row("chat", "room-1", "claude", 1));
    expect(hqRegistryRetractAction(chat, "chat", 2)).toBe(chat);
  });
});

describe("HqRegistry dispatch", () => {
  it("never waits for every contact: mentioned online members first, else every online speaker", () => {
    const room = baseRegistry.rooms[0]!;
    const agents = baseRegistry.agents;
    expect(hqRoomDispatchTargets(room, agents, new Set(["claude", "codex"]), ["codex"])).toEqual([
      "codex",
    ]);
    expect(hqRoomDispatchTargets(room, agents, new Set(["claude"]))).toEqual(["claude"]);
    // Offline, pending and observing contacts are left for the log.
    expect(hqRoomDispatchTargets(room, agents, new Set(["dsh"]))).toEqual([]);
    expect(hqRoomDispatchTargets(room, agents, new Set(["pending-agent", "dsh"]))).toEqual([]);
    expect(
      hqRoomDispatchTargets(room, agents, new Set(["claude"]), ["dsh", "pending-agent"]),
    ).toEqual(["claude"]);
  });

  it("reaches a direct room's contact only while it is online", () => {
    const dm = baseRegistry.rooms[1]!;
    expect(hqRoomDispatchTargets(dm, baseRegistry.agents, new Set(["dsh"]))).toEqual(["dsh"]);
    expect(hqRoomDispatchTargets(dm, baseRegistry.agents, new Set())).toEqual([]);
  });

  it("names the offline members for the delivers-when-back hint", () => {
    const room = baseRegistry.rooms[0]!;
    expect(hqRoomOfflineMemberKeys(room, new Set(["claude"]))).toEqual(["codex", "pending-agent"]);
    expect(hqRoomOfflineMemberKeys(baseRegistry.rooms[1]!, new Set())).toEqual(["dsh"]);
  });
});

describe("HqAgentSetting environment", () => {
  it("binds a seat to a machine only when the registry says so", () => {
    const registry = decodeRegistry({
      ...baseRegistry,
      agents: [...baseRegistry.agents, { ...agent("mac-dsh"), environmentId: "env-mac" }],
    });
    const bound = registry.agents.find((candidate) => candidate.key === "mac-dsh")!;
    expect(hqAgentEnvironmentId(bound, "env-primary")).toBe("env-mac");
    expect(hqAgentEnvironmentId(registry.agents[0]!, "env-primary")).toBe("env-primary");
  });

  it("decodes a registry written before seats could be bound", () => {
    const registry = decodeRegistry(baseRegistry);
    expect(registry.agents.every((candidate) => candidate.environmentId === undefined)).toBe(true);
  });
});
