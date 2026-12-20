import { describe, expect, it } from "vite-plus/test";

import {
  type EnvironmentId,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqQuestionSetting,
  type HqRoomSetting,
  type ThreadId,
} from "@t3tools/contracts";

import { HQ_USER_KEY } from "./chat";
import {
  buildQuestionAnswerRow,
  hqQuestionAnswerBody,
  hqQuestionAnswerRow,
  hqQuestionAnswerTarget,
  hqQuestionAnswerText,
  hqQuestionClosesLabel,
  hqQuestionOf,
  hqQuestionOptionLabels,
  hqQuestionState,
} from "./question";

const NOW = new Date("2026-12-20T12:00:00.000Z").getTime();
const ENV = "primary" as EnvironmentId;
const ROOM_THREAD = "mcp:room-group" as ThreadId;
const SEAT_THREAD = "mcp:seat-dsh" as ThreadId;

const question: HqQuestionSetting = {
  options: [
    { id: "option-1", label: "main" },
    { id: "option-2", label: "release" },
    { id: "option-3", label: "hotfix" },
  ],
  multiSelect: true,
  deadline: NOW + 60 * 60_000,
};

const asked = (partial: Partial<HqMessageSetting> = {}): HqMessageSetting => ({
  id: "q1",
  roomId: "group",
  authorKey: "dsh",
  authorThreadId: SEAT_THREAD,
  kind: "question",
  body: "Which branches should get the fix?",
  mentions: [],
  createdAt: NOW - 60_000,
  delivery: "sent",
  attention: false,
  question,
  ...partial,
});

const room: HqRoomSetting = {
  kind: "group",
  id: "group",
  name: "Group",
  threadId: ROOM_THREAD,
  memberKeys: ["dsh"],
};

const agents: readonly HqAgentSetting[] = [
  {
    key: "dsh",
    name: "DeepSeek Harness",
    shortName: "DSH",
    seatThreadId: SEAT_THREAD,
    model: "deepseek-v4",
    color: "#4356ff",
  },
];

describe("hqQuestionOf", () => {
  it("reads the card payload only from question rows", () => {
    expect(hqQuestionOf(asked())).toEqual(question);
    expect(hqQuestionOf(asked({ kind: "text" }))).toBeUndefined();
  });
});

describe("hqQuestionState", () => {
  it("is open before the deadline, closed at it, and an answer always wins", () => {
    expect(hqQuestionState(question, undefined, NOW)).toBe("open");
    expect(hqQuestionState(question, undefined, question.deadline)).toBe("closed");
    const answer = buildQuestionAnswerRow({
      roomId: "group",
      question: asked(),
      optionIds: ["option-1"],
      now: NOW,
      id: "a1",
    });
    expect(hqQuestionState(question, answer, question.deadline + 1)).toBe("answered");
  });
});

describe("option labels and answer rows", () => {
  it("joins the picked labels in pick order and ignores unknown ids", () => {
    expect(hqQuestionOptionLabels(question, ["option-3", "option-1"])).toEqual(["hotfix", "main"]);
    expect(hqQuestionAnswerBody(question, ["option-1", "option-1", "nope"])).toBe("main, main");
  });

  it("writes an answer row that names the question and stays pending until delivered", () => {
    const row = buildQuestionAnswerRow({
      roomId: "group",
      question: asked(),
      optionIds: ["option-2", "option-3"],
      now: NOW,
      id: "a1",
    });
    expect(row).toMatchObject({
      id: "a1",
      roomId: "group",
      authorKey: HQ_USER_KEY,
      kind: "text",
      body: "release, hotfix",
      replyToId: "q1",
      mentions: [],
      createdAt: NOW,
      delivery: "pending",
      attention: false,
      questionAnswer: { questionId: "q1", optionIds: ["option-2", "option-3"] },
    });
  });

  it("finds the user's answer by question id", () => {
    const answer = buildQuestionAnswerRow({
      roomId: "group",
      question: asked(),
      optionIds: ["option-1"],
      now: NOW,
      id: "a1",
    });
    expect(hqQuestionAnswerRow([asked(), answer], "q1")?.id).toBe("a1");
    expect(hqQuestionAnswerRow([answer], "q2")).toBeUndefined();
  });

  it("formats the text sent back to the asking thread", () => {
    expect(hqQuestionAnswerText(asked(), ["option-1", "option-2"])).toBe(
      'The user answered your question "Which branches should get the fix?": main, release.',
    );
  });
});

describe("hqQuestionClosesLabel", () => {
  it("is compact before the deadline and Closed at or after it", () => {
    expect(hqQuestionClosesLabel(question.deadline, question.deadline - 23 * 60_000)).toBe(
      "23m left",
    );
    expect(hqQuestionClosesLabel(question.deadline, question.deadline - 60 * 60_000)).toBe(
      "1h left",
    );
    expect(hqQuestionClosesLabel(question.deadline, question.deadline - 30 * 60 * 60_000)).toBe(
      "1d left",
    );
    expect(hqQuestionClosesLabel(question.deadline, question.deadline)).toBe("Closed");
    expect(hqQuestionClosesLabel(question.deadline, question.deadline + 1)).toBe("Closed");
  });
});

describe("hqQuestionAnswerTarget", () => {
  it("sends the host's answer to the room thread and launches it when needed", () => {
    const target = hqQuestionAnswerTarget({
      questionRow: asked({ authorKey: "host" }),
      room,
      agents,
      environmentId: ENV,
      roomNeedsLaunch: true,
    });
    expect(target).toEqual({
      threadId: ROOM_THREAD,
      environmentId: ENV,
      dispatchMode: { type: "start_immediately" },
      launch: true,
    });
  });

  it("queues a seat's answer after its active run, on the seat's environment", () => {
    const target = hqQuestionAnswerTarget({
      questionRow: asked(),
      room,
      agents: [{ ...agents[0]!, environmentId: "ssh-mac" }],
      environmentId: ENV,
      roomNeedsLaunch: false,
    });
    expect(target).toEqual({
      threadId: SEAT_THREAD,
      environmentId: "ssh-mac",
      dispatchMode: { type: "queue_after_active" },
      launch: false,
    });
  });

  it("falls back to the room thread when the asker is gone, and refuses without an environment", () => {
    expect(
      hqQuestionAnswerTarget({
        questionRow: asked({ authorKey: "retired" }),
        room,
        agents,
        environmentId: ENV,
        roomNeedsLaunch: false,
      }),
    ).toMatchObject({ threadId: ROOM_THREAD, dispatchMode: { type: "start_immediately" } });
    expect(
      hqQuestionAnswerTarget({
        questionRow: asked(),
        room,
        agents,
        environmentId: null,
        roomNeedsLaunch: false,
      }),
    ).toBeUndefined();
  });
});
