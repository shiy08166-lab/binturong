import { describe, expect, it } from "vite-plus/test";

import type { HqTaskSetting } from "@t3tools/contracts";

import { hqRunningSummary } from "./running.ts";

const task = (partial: Pick<HqTaskSetting, "id" | "roomId"> & Partial<HqTaskSetting>) =>
  ({ title: partial.id, status: "running", ...partial }) as HqTaskSetting;

describe("hqRunningSummary", () => {
  it("counts running tasks per contact and per room", () => {
    const summary = hqRunningSummary([
      task({ id: "a", roomId: "room-1", agentKey: "dsh" }),
      task({ id: "b", roomId: "room-1", agentKey: "dsh" }),
      task({ id: "c", roomId: "room-2", agentKey: "claude" }),
    ]);
    expect(summary.total).toBe(3);
    expect([...summary.byAgent]).toEqual([
      ["dsh", 2],
      ["claude", 1],
    ]);
    expect([...summary.byRoom]).toEqual([
      ["room-1", 2],
      ["room-2", 1],
    ]);
  });

  it("only running tasks count, so a contact is working only while its task runs", () => {
    const summary = hqRunningSummary([
      task({ id: "a", roomId: "room-1", agentKey: "dsh", status: "proposed" }),
      task({ id: "b", roomId: "room-1", agentKey: "dsh", status: "waiting_approval" }),
      task({ id: "c", roomId: "room-1", agentKey: "claude", status: "done" }),
      task({ id: "d", roomId: "room-1", agentKey: "claude", status: "failed" }),
    ]);
    expect(summary.total).toBe(0);
    expect(summary.byAgent.size).toBe(0);
    expect(summary.byRoom.size).toBe(0);
  });

  it("a running task without a contact still counts for its room and the total", () => {
    const summary = hqRunningSummary([task({ id: "a", roomId: "room-1" })]);
    expect(summary.total).toBe(1);
    expect(summary.byAgent.size).toBe(0);
    expect([...summary.byRoom]).toEqual([["room-1", 1]]);
  });
});
