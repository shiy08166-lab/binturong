import { describe, expect, it } from "vite-plus/test";

import type { HqMessageSetting } from "@t3tools/contracts";

import {
  HQ_WAKE_PROMPT_PREFIX,
  HQ_WAKE_PROMPT_SUFFIX,
  encodeHqWakeRoomId,
  formatHqWakePrompt,
  formatHqWakeResult,
  hasHqWakeReceipt,
  hqWakeReceiptRow,
  hqWakeReceiptRowId,
  hqWakeResultRow,
  lastAssistantTextFromHistory,
  parseHqWakePrompt,
  withHqWakeTarget,
} from "./HqScheduledWake.ts";

const systemRow = (id: string): HqMessageSetting => ({
  id,
  roomId: "room-alpha",
  authorKey: "system",
  kind: "system",
  body: "receipt",
  mentions: [],
  createdAt: 1,
  delivery: "sent",
  attention: false,
});

describe("formatHqWakePrompt / parseHqWakePrompt", () => {
  it("round-trips the room target and trims the inner prompt", () => {
    const wrapped = formatHqWakePrompt({ roomId: "room alpha", prompt: "  do the thing  " });
    expect(wrapped.startsWith(`${HQ_WAKE_PROMPT_PREFIX}${encodeHqWakeRoomId("room alpha")}]`)).toBe(
      true,
    );
    expect(wrapped.endsWith(HQ_WAKE_PROMPT_SUFFIX)).toBe(true);
    expect(parseHqWakePrompt(wrapped)).toEqual({ roomId: "room alpha", prompt: "do the thing" });
  });

  it("rejects ordinary prompts and malformed wrappers", () => {
    expect(parseHqWakePrompt("plain task")).toBeNull();
    expect(parseHqWakePrompt(`${HQ_WAKE_PROMPT_PREFIX}room-alpha]`)).toBeNull();
    expect(parseHqWakePrompt(`${HQ_WAKE_PROMPT_PREFIX}]${HQ_WAKE_PROMPT_SUFFIX}`)).toBeNull();
    expect(
      parseHqWakePrompt(`${HQ_WAKE_PROMPT_PREFIX}${encodeHqWakeRoomId("r")}]\nbody`),
    ).toBeNull();
  });

  it("wraps a scheduled task upsert without touching other fields", () => {
    const wrapped = withHqWakeTarget("room-alpha", {
      title: "Daily check",
      prompt: "run the check",
      schedule: { kind: "daily", at: "09:00" },
    } as never);
    expect(wrapped.title).toBe("Daily check");
    expect(parseHqWakePrompt(wrapped.prompt)).toEqual({
      roomId: "room-alpha",
      prompt: "run the check",
    });
  });
});

describe("wake rows", () => {
  it("uses deterministic ids and detects existing receipts", () => {
    const receipt = hqWakeReceiptRow({
      roomId: "room-alpha",
      createdAt: 7,
      taskId: "task-1",
      runId: "run-9",
      status: "completed",
    });
    expect(receipt.id).toBe(hqWakeReceiptRowId("task-1", "run-9"));
    expect(receipt.kind).toBe("system");
    expect(hasHqWakeReceipt({ messages: [receipt] }, receipt.id)).toBe(true);
    expect(hasHqWakeReceipt({ messages: [] }, receipt.id)).toBe(false);
    expect(hasHqWakeReceipt({}, receipt.id)).toBe(false);
  });

  it("stamps result rows as sent and non-attention", () => {
    const row = hqWakeResultRow({
      roomId: "room-alpha",
      body: "answer",
      createdAt: 9,
      taskId: "task-1",
      runId: "run-9",
    });
    expect(row.id).toBe("hq-scheduled-wake-result:task-1:run-9");
    expect(row.delivery).toBe("sent");
    expect(row.attention).toBe(false);
    expect(systemRow("other").id).not.toBe(row.id);
  });
});

describe("lastAssistantTextFromHistory", () => {
  it("returns the latest non-streaming assistant text for the run", () => {
    const items = [
      { item: { type: "user_message", text: "hi" } },
      { item: { type: "assistant_message", runId: "run-1", text: "draft", streaming: true } },
      { item: { type: "assistant_message", runId: "run-2", text: "other run" } },
      { item: { type: "assistant_message", runId: "run-1", text: "first" } },
      { item: { type: "assistant_message", runId: "run-1", text: "  final  " } },
    ];
    expect(lastAssistantTextFromHistory(items as never, "run-1")).toBe("final");
    expect(lastAssistantTextFromHistory(items as never, "run-404")).toBeNull();
  });
});

describe("formatHqWakeResult", () => {
  it("renders the answer for completed runs", () => {
    const body = formatHqWakeResult({
      title: "Daily check",
      prompt: "run the check",
      text: "all green",
      status: "completed",
    });
    expect(body).toContain("Daily check");
    expect(body).toContain("all green");
  });

  it("reports the failure outcome without an answer", () => {
    const body = formatHqWakeResult({
      title: "Daily check",
      prompt: "run the check",
      text: "",
      status: "failed",
    });
    expect(body).toContain("failed");
    expect(body).toContain("run the check");
  });
});
