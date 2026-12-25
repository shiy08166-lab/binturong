import { describe, expect, it } from "@effect/vitest";
import {
  ThreadId,
  type HqRegistry,
  type HqRoomSetting,
  type HqTaskSetting,
} from "@t3tools/contracts";

import {
  HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV,
  HQ_MODERATOR_RETRY_LIMIT,
  hqModeratorAppendAttentionRow,
  hqModeratorFailureBody,
  hqModeratorFailureRowId,
  hqModeratorHostAutoDispatchEnabled,
  hqModeratorHostReminderBody,
  hqModeratorHostReminderRowId,
  hqModeratorMarkTaskRetryable,
  hqModeratorProposedTaskForRoom,
  hqModeratorRetryBackoffMs,
} from "./HqModeratorResilience.ts";

const room: HqRoomSetting = {
  id: "g1",
  kind: "group",
  name: "Group One",
  threadId: ThreadId.make("mcp:room-g1"),
  memberKeys: ["mod"],
  ownerKey: "mod",
  observerKeys: [],
};

const registry: HqRegistry = {
  agents: [
    {
      key: "mod",
      name: "Moderator",
      shortName: "Mod",
      seatThreadId: ThreadId.make("server:hq-moderator-seat:mod"),
      model: "codex/gpt-5.1-codex-max",
      color: "#123456",
    },
  ],
  rooms: [room],
  membershipRequests: [],
  tasks: [],
  contexts: [],
  internalMessages: [],
  events: [],
  observations: [],
  messages: [],
};

const task: HqTaskSetting = {
  id: "task-proposed-1",
  title: "Draft release notes",
  roomId: "g1",
  agentKey: "mod",
  status: "proposed",
};

describe("HqModeratorResilience", () => {
  it("uses the agreed deterministic attention row ids", () => {
    expect(hqModeratorFailureRowId("g1", "row-1", "task-proposed-1")).toBe(
      "hq-mod-failure:g1:row-1:task-proposed-1",
    );
    expect(hqModeratorFailureRowId("g1", "row-1")).toBe("hq-mod-failure:g1:row-1");
    expect(hqModeratorHostReminderRowId("g1", "run:run-room-1")).toBe(
      "hq-mod-host-reminder:g1:run:run-room-1",
    );
  });

  it("bounds retry attempts and backoff", () => {
    expect(HQ_MODERATOR_RETRY_LIMIT).toBe(2);
    expect([0, 1, 2, 3].map(hqModeratorRetryBackoffMs)).toEqual([1500, 1500, 3000, 3000]);
    expect(hqModeratorFailureBody("mod", 2, "the moderator model turn failed")).toContain(
      "Needs you",
    );
    expect(hqModeratorHostReminderBody("failed")).toContain("Needs you");
  });

  it("keeps the host auto-dispatch fallback off unless explicitly enabled", () => {
    expect(hqModeratorHostAutoDispatchEnabled({})).toBe(false);
    expect(hqModeratorHostAutoDispatchEnabled({ [HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV]: "0" })).toBe(
      false,
    );
    expect(hqModeratorHostAutoDispatchEnabled({ [HQ_MODERATOR_HOST_AUTO_DISPATCH_ENV]: "1" })).toBe(
      true,
    );
  });

  it("appends one attention row and only flips a proposed task to failed", () => {
    const withRows = { ...registry, tasks: [task] };
    const id = hqModeratorFailureRowId("g1", "row-1", task.id);
    const once = hqModeratorAppendAttentionRow(withRows, room, "mod", {
      id,
      roomId: "g1",
      kind: "system",
      body: hqModeratorFailureBody("mod", 2, "failed"),
      mentions: [],
      createdAt: 1,
      delivery: "sent",
      attention: true,
      action: "escalate",
    });
    const twice = hqModeratorAppendAttentionRow(once, room, "mod", {
      id,
      roomId: "g1",
      kind: "system",
      body: "duplicate",
      mentions: [],
      createdAt: 2,
      delivery: "sent",
      attention: true,
      action: "escalate",
    });
    expect(twice).toBe(once);
    expect(once.messages ?? []).toHaveLength(1);
    expect(once.messages?.[0]?.attention).toBe(true);
    expect(once.messages?.[0]?.authorKey).toBe("mod");

    const retryable = hqModeratorMarkTaskRetryable(once, task, 3, id);
    expect(retryable.tasks[0]?.status).toBe("failed");
    expect(retryable.tasks[0]?.resultRef).toBe(id);
    expect(hqModeratorMarkTaskRetryable(retryable, retryable.tasks[0]!, 4, id)).toBe(retryable);
    expect(hqModeratorProposedTaskForRoom(retryable, "g1", task.id)?.id).toBe(task.id);
  });
});
