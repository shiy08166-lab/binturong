import { MessageId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { HQ_AGENTS, HQ_ROOMS } from "./registry";
import {
  friendlyHqFailure,
  hqRoomHealth,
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
});
