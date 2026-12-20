import { msg } from "gt-react";
import {
  EnvironmentId,
  hqAgentEnvironmentId,
  ThreadId,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqQuestionSetting,
  type HqRoomSetting,
} from "@t3tools/contracts";

import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { HQ_USER_KEY } from "./chat";

/** The question attached to a room row of kind "question", when the row carries one. */
export function hqQuestionOf(row: HqMessageSetting): HqQuestionSetting | undefined {
  return row.kind === "question" ? row.question : undefined;
}

/** The user's answer row to a question, when the room already carries one. */
export function hqQuestionAnswerRow(
  rows: readonly HqMessageSetting[],
  questionId: string,
): HqMessageSetting | undefined {
  return rows.find(
    (row) => row.authorKey === HQ_USER_KEY && row.questionAnswer?.questionId === questionId,
  );
}

export type HqQuestionState = "open" | "answered" | "closed";

/** A card takes answers only until the user answers it or its deadline passes. */
export function hqQuestionState(
  question: HqQuestionSetting,
  answer: HqMessageSetting | undefined,
  now: number,
): HqQuestionState {
  if (answer !== undefined) return "answered";
  return now >= question.deadline ? "closed" : "open";
}

/** The labels of the picked choices, in the order the user picked them. */
export function hqQuestionOptionLabels(
  question: HqQuestionSetting,
  optionIds: readonly string[],
): readonly string[] {
  const byId = new Map(question.options.map((option) => [option.id, option.label]));
  return optionIds.flatMap((id) => {
    const label = byId.get(id);
    return label === undefined ? [] : [label];
  });
}

/** The room-log text of an answer: the picked labels, joined. */
export function hqQuestionAnswerBody(
  question: HqQuestionSetting,
  optionIds: readonly string[],
): string {
  return hqQuestionOptionLabels(question, optionIds).join(", ");
}

/** The text dispatched to the asking thread when the user picks choices on a card. */
export function hqQuestionAnswerText(
  questionRow: HqMessageSetting,
  optionIds: readonly string[],
): string {
  const question = questionRow.question;
  const labels = question === undefined ? optionIds : hqQuestionOptionLabels(question, optionIds);
  return m(msg('The user answered your question "{question}": {choices}.'), {
    question: questionRow.body,
    choices: labels.join(", "),
  });
}

/** How much time the card has left, compact: "23m left", "2h left" or "Closed". */
export function hqQuestionClosesLabel(deadline: number, now: number): string {
  const remaining = deadline - now;
  if (remaining <= 0) return m(msg("Closed"));
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return m(msg("{minutes}m left"), { minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return m(msg("{hours}h left"), { hours });
  const days = Math.round(hours / 24);
  return m(msg("{days}d left"), { days });
}

/** The answer row the user writes on a card: a text reply that names the question and picks. */
export function buildQuestionAnswerRow(input: {
  readonly roomId: string;
  readonly question: HqMessageSetting;
  readonly optionIds: readonly string[];
  readonly now?: number;
  readonly id?: string;
}): HqMessageSetting {
  const question = input.question.question;
  return {
    id: input.id ?? randomUUID(),
    roomId: input.roomId,
    authorKey: HQ_USER_KEY,
    kind: "text",
    body: question === undefined ? "" : hqQuestionAnswerBody(question, input.optionIds),
    replyToId: input.question.id,
    mentions: [],
    createdAt: input.now ?? Date.now(),
    delivery: "pending",
    attention: false,
    questionAnswer: { questionId: input.question.id, optionIds: [...input.optionIds] },
  };
}

/** Where an answer goes: the room's own thread for the host, the asking seat's thread otherwise. */
export interface HqQuestionAnswerTarget {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  /** A seat may be mid-run: queue after it instead of dropping the answer. */
  readonly dispatchMode:
    | { readonly type: "start_immediately" }
    | { readonly type: "queue_after_active" };
  readonly launch: boolean;
}

export function hqQuestionAnswerTarget(input: {
  readonly questionRow: HqMessageSetting;
  readonly room: HqRoomSetting;
  readonly agents: readonly HqAgentSetting[];
  readonly environmentId: EnvironmentId | null;
  readonly roomNeedsLaunch: boolean;
}): HqQuestionAnswerTarget | undefined {
  const { questionRow, room, agents, environmentId, roomNeedsLaunch } = input;
  if (environmentId === null) return undefined;
  const hostTarget: HqQuestionAnswerTarget = {
    threadId: room.threadId,
    environmentId,
    dispatchMode: { type: "start_immediately" },
    launch: roomNeedsLaunch,
  };
  // The host asks from the room's own thread, and old rows without a seat fall back to it.
  if (questionRow.authorKey === "host" || questionRow.authorKey === "system") return hostTarget;
  const agent = agents.find((candidate) => candidate.key === questionRow.authorKey);
  if (agent === undefined) return hostTarget;
  return {
    threadId: ThreadId.make(questionRow.authorThreadId ?? agent.seatThreadId),
    environmentId: EnvironmentId.make(hqAgentEnvironmentId(agent, environmentId)),
    dispatchMode: { type: "queue_after_active" },
    launch: false,
  };
}
