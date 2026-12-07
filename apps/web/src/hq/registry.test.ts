import { EMPTY_HQ_REGISTRY, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hqRegistryCreateGroup,
  hqRegistryOpenDirectRoom,
  hqRegistryRestartRoomSession,
  type HqAgent,
} from "./registry";

describe("hqRegistryRestartRoomSession", () => {
  it("points only the restarted room at a fresh seat and keeps its log", () => {
    const group = hqRegistryCreateGroup(EMPTY_HQ_REGISTRY, [], "Room");
    const room = group.rooms[0];
    if (room === undefined) throw new Error("expected the created room");
    const restarted = hqRegistryRestartRoomSession(group, room.id);
    const next = restarted.rooms[0];
    if (next === undefined) throw new Error("expected the restarted room");
    expect(next.threadId).not.toBe(room.threadId);
    expect(next.threadId.startsWith("mcp:")).toBe(true);
    expect(next.id).toBe(room.id);
    expect(next.name).toBe(room.name);
    expect(hqRegistryRestartRoomSession(group, "missing-room")).toBe(group);
  });

  it("leaves a direct room's seat thread untouched (it is the contact's live thread)", () => {
    const agent: HqAgent = {
      key: "claude",
      name: "Claude Code",
      shortName: "Claude",
      seatThreadId: ThreadId.make("mcp:seat-claude"),
      model: "claude-opus",
      color: "#d97706",
    };
    const withDirect = hqRegistryOpenDirectRoom(EMPTY_HQ_REGISTRY, agent);
    const room = withDirect.rooms[0];
    if (room === undefined) throw new Error("expected the direct room");
    expect(room.kind).toBe("direct");
    expect(room.threadId).toBe(agent.seatThreadId);
    const restarted = hqRegistryRestartRoomSession(withDirect, room.id);
    expect(restarted).toBe(withDirect);
    expect(restarted.rooms[0]?.threadId).toBe(agent.seatThreadId);
  });
});
