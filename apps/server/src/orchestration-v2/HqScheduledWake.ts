import type { HqMessageSetting, ScheduledTaskUpsertInput } from "@t3tools/contracts";

/**
 * t26 scheduled wake: an HQ room delivery target on top of the existing scheduledTasks
 * subsystem. The room is carried as an additive envelope in the task prompt (contracts
 * are unchanged), and the finished run's result is posted back to that room with a
 * deterministic receipt row so repeated run events never double-post.
 */

export const HQ_WAKE_PROMPT_PREFIX = "[hq-wake room=";
export const HQ_WAKE_PROMPT_SUFFIX = "[/hq-wake]";
const HQ_WAKE_RECEIPT_PREFIX = "hq-scheduled-wake-receipt:";

export interface HqWakeTarget {
  readonly roomId: string;
  readonly prompt: string;
}

export const encodeHqWakeRoomId = (roomId: string): string => encodeURIComponent(roomId);

const decodeHqWakeRoomId = (encoded: string): string => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
};

/** Adds the room delivery target to any scheduled task prompt without changing its contract. */
export const formatHqWakePrompt = (input: HqWakeTarget): string => {
  const prompt = input.prompt.trim();
  return [
    `${HQ_WAKE_PROMPT_PREFIX}${encodeHqWakeRoomId(input.roomId)}]`,
    prompt,
    HQ_WAKE_PROMPT_SUFFIX,
  ].join("\n");
};

/** Returns the room target and inner prompt, or null for ordinary scheduled tasks. */
export const parseHqWakePrompt = (prompt: string): HqWakeTarget | null => {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith(HQ_WAKE_PROMPT_PREFIX)) return null;
  const firstLineEnd = trimmed.indexOf("\n");
  if (firstLineEnd < 0) return null;
  const header = trimmed.slice(0, firstLineEnd).trim();
  if (!header.endsWith("]")) return null;
  const encoded = header.slice(HQ_WAKE_PROMPT_PREFIX.length, -1);
  const suffixIndex = trimmed.lastIndexOf(HQ_WAKE_PROMPT_SUFFIX);
  if (suffixIndex <= firstLineEnd) return null;
  const roomId = decodeHqWakeRoomId(encoded);
  if (roomId.length === 0) return null;
  return { roomId, prompt: trimmed.slice(firstLineEnd + 1, suffixIndex).trim() };
};

/** Wraps a scheduled task upsert input so its result is delivered to an HQ room. */
export const withHqWakeTarget = (
  roomId: string,
  input: ScheduledTaskUpsertInput,
): ScheduledTaskUpsertInput => ({
  ...input,
  prompt: formatHqWakePrompt({ roomId, prompt: input.prompt }),
});

export const hqWakeReceiptRowId = (taskId: string, runId: string): string =>
  `${HQ_WAKE_RECEIPT_PREFIX}${taskId}:${runId}`;

export const hasHqWakeReceipt = (
  registry: { readonly messages?: ReadonlyArray<HqMessageSetting> },
  receiptId: string,
): boolean => (registry.messages ?? []).some((row) => row.id === receiptId);

export const hqWakeResultRow = (input: {
  readonly roomId: string;
  readonly body: string;
  readonly createdAt: number;
  readonly taskId: string;
  readonly runId: string;
}): HqMessageSetting => ({
  id: `hq-scheduled-wake-result:${input.taskId}:${input.runId}`,
  roomId: input.roomId,
  authorKey: "system",
  kind: "result",
  body: input.body,
  mentions: [],
  createdAt: input.createdAt,
  delivery: "sent",
  attention: false,
});

export const hqWakeReceiptRow = (input: {
  readonly roomId: string;
  readonly createdAt: number;
  readonly taskId: string;
  readonly runId: string;
  readonly status: string;
}): HqMessageSetting => ({
  id: hqWakeReceiptRowId(input.taskId, input.runId),
  roomId: input.roomId,
  authorKey: "system",
  kind: "system",
  body: `Scheduled wake ${input.taskId} run ${input.runId} delivered to room (${input.status}).`,
  mentions: [],
  createdAt: input.createdAt,
  delivery: "sent",
  attention: false,
});

/** Latest non-streaming assistant text for a run from a thread history page. */
export const lastAssistantTextFromHistory = (
  items: ReadonlyArray<{ readonly item: { readonly type: string } }>,
  runId: string,
): string | null => {
  let text: string | null = null;
  for (const entry of items) {
    const item = entry.item;
    if (item.type !== "assistant_message") continue;
    const candidate = item as {
      readonly runId?: string | null;
      readonly text?: string;
      readonly streaming?: boolean;
    };
    if (candidate.runId !== runId || candidate.streaming === true) continue;
    if (typeof candidate.text === "string" && candidate.text.trim().length > 0) {
      text = candidate.text.trim();
    }
  }
  return text;
};

export const formatHqWakeResult = (input: {
  readonly title: string;
  readonly prompt: string;
  readonly text: string;
  readonly status: string;
}): string => {
  if (input.status !== "completed") {
    return [
      `Scheduled wake "${input.title}" (${input.status}).`,
      `Prompt: ${input.prompt}`,
      `Run outcome: ${input.status}`,
    ].join("\n");
  }
  return [`Scheduled wake "${input.title}" result:`, input.text].join("\n");
};
