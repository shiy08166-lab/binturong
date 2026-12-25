import type { HqMessageSetting, HqRegistry } from "@t3tools/contracts";

/**
 * One room memory file per HQ room (t25), capped at 6 KiB: decisions, terminology and
 * open questions distilled by the moderator's synthesis round, injected into seat prompts
 * and pinned as a room-log row. Local to the room (not toolkits/hq/threadMemory.ts).
 */

export const HQ_ROOM_MEMORY_LIMIT_BYTES = 6 * 1024;
const HQ_ROOM_MEMORY_ROW_PREFIX = "hq-room-memory:";
export const HQ_ROOM_MEMORY_DIRECTORY = "hq-room-memory";
export const HQ_ROOM_MEMORY_BLOCK_START = "[room-memory]";
export const HQ_ROOM_MEMORY_BLOCK_END = "[/room-memory]";

export interface HqRoomMemoryDoc {
  readonly decisions: ReadonlyArray<string>;
  readonly terminology: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
}

export const EMPTY_ROOM_MEMORY: HqRoomMemoryDoc = {
  decisions: [],
  terminology: [],
  openQuestions: [],
};

type SectionKey = keyof HqRoomMemoryDoc;

const SECTION_LABELS: Readonly<Record<SectionKey, string>> = {
  decisions: "Decisions",
  terminology: "Terminology",
  openQuestions: "Open questions",
};

const MAX_ENTRIES_PER_SECTION = 40;

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

const normalizeEntry = (entry: string): string => entry.trim().replace(/\s+/g, " ");

/** Deterministic, filesystem-safe one-file-per-room name under the state directory. */
export const hqRoomMemoryFileName = (roomId: string): string => {
  const encoded = encodeURIComponent(roomId);
  return encoded.length <= 180 ? `${encoded}.md` : `${encoded.slice(0, 140)}.md`;
};

export const hqRoomMemoryRowId = (roomId: string): string =>
  `${HQ_ROOM_MEMORY_ROW_PREFIX}${roomId}`;

const isHqRoomMemoryRow = (row: HqMessageSetting, roomId: string): boolean =>
  row.id === hqRoomMemoryRowId(roomId);

/** Latest pinned memory content for a room, or null when the room has none yet. */
export const hqRoomMemoryOf = (registry: HqRegistry, roomId: string): HqMessageSetting | null => {
  const messages = registry.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const row = messages[index];
    if (row !== undefined && isHqRoomMemoryRow(row, roomId)) return row;
  }
  return null;
};

/** Counts 6 KiB in UTF-8 bytes, so non-ASCII text cannot exceed the cap. */
export const truncateHqRoomMemory = (content: string): string => {
  const trimmed = content.trimEnd();
  if (byteLength(trimmed) <= HQ_ROOM_MEMORY_LIMIT_BYTES) return trimmed;
  const lines = trimmed.split("\n");
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    const next = kept.length === 0 ? line : `${kept.join("\n")}\n${line}`;
    if (byteLength(next) + 1 > HQ_ROOM_MEMORY_LIMIT_BYTES) break;
    kept.push(line);
    size = byteLength(kept.join("\n"));
    if (size >= HQ_ROOM_MEMORY_LIMIT_BYTES - 24) break;
  }
  return kept.join("\n").trimEnd();
};

export const formatHqRoomMemory = (doc: HqRoomMemoryDoc): string => {
  const sections = (Object.keys(SECTION_LABELS) as ReadonlyArray<SectionKey>).map((key) => {
    const entries = doc[key].slice(0, MAX_ENTRIES_PER_SECTION);
    return [`${SECTION_LABELS[key]}:`, ...entries.map((entry) => `- ${entry}`)].join("\n");
  });
  return truncateHqRoomMemory(sections.join("\n\n"));
};

const parseSectionEntries = (
  lines: ReadonlyArray<string>,
  label: string,
): ReadonlyArray<string> => {
  const heading = `${label}:`;
  const entries: string[] = [];
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{0,3}\s*(decisions|terminology|open questions)\s*:?$/i.test(line)) {
      inSection = line.toLowerCase().includes(label.toLowerCase());
      continue;
    }
    if (line === heading || line.toLowerCase() === heading.toLowerCase()) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (/^(decisions|terminology|open questions)\s*:/i.test(line)) {
      inSection = line.toLowerCase().startsWith(heading.toLowerCase());
      continue;
    }
    const bullet =
      /^[-*]\s+(.+)$/.exec(line) ??
      /^(?:decision|terminology|open question)\s*:\s*(.+)$/i.exec(line);
    if (bullet === null) continue;
    const entry = normalizeEntry(bullet[1] ?? "");
    if (entry.length > 0 && !entries.includes(entry)) entries.push(entry);
  }
  return entries;
};

/** Parse the structured `[room-memory]` block a moderator posts in its synthesis result. */
export const parseHqRoomMemory = (body: string): HqRoomMemoryDoc | null => {
  const start = body.indexOf(HQ_ROOM_MEMORY_BLOCK_START);
  const end = body.indexOf(HQ_ROOM_MEMORY_BLOCK_END, start + HQ_ROOM_MEMORY_BLOCK_START.length);
  if (start < 0 || end < 0) return null;
  const lines = body
    .slice(start + HQ_ROOM_MEMORY_BLOCK_START.length, end)
    .split("\n")
    .map((line) => line.trim());
  return {
    decisions: parseSectionEntries(lines, "Decisions"),
    terminology: parseSectionEntries(lines, "Terminology"),
    openQuestions: parseSectionEntries(lines, "Open questions"),
  };
};

const mergeUnique = (
  current: ReadonlyArray<string>,
  incoming: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const seen = new Set(current.map((entry) => entry.toLowerCase()));
  const merged = [...current];
  for (const entry of incoming) {
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.slice(-MAX_ENTRIES_PER_SECTION);
};

export const mergeHqRoomMemory = (
  current: HqRoomMemoryDoc,
  incoming: HqRoomMemoryDoc,
): HqRoomMemoryDoc => ({
  decisions: mergeUnique(current.decisions, incoming.decisions),
  terminology: mergeUnique(current.terminology, incoming.terminology),
  openQuestions: mergeUnique(current.openQuestions, incoming.openQuestions),
});

/** Append the room's memory to a prompt once, with the format the moderator synthesis uses. */
export const withHqRoomMemory = (prompt: string, memory: string): string => {
  const content = truncateHqRoomMemory(memory);
  if (content.length === 0) return prompt;
  const heading = "## HQ room memory";
  if (prompt.includes(heading)) return prompt;
  return [
    prompt.trimEnd(),
    "",
    heading,
    content,
    "",
    `When a synthesis round updates this room, post a result card containing a ${HQ_ROOM_MEMORY_BLOCK_START} block with Decisions:, Terminology:, and Open questions: sections.`,
  ].join("\n");
};

export const hqRoomMemoryRow = (input: {
  readonly roomId: string;
  readonly body: string;
  readonly createdAt: number;
  readonly replyToId?: string;
}): HqMessageSetting => ({
  id: hqRoomMemoryRowId(input.roomId),
  roomId: input.roomId,
  authorKey: "system",
  kind: "system",
  body: truncateHqRoomMemory(input.body),
  ...(input.replyToId === undefined ? {} : { replyToId: input.replyToId }),
  mentions: [],
  createdAt: input.createdAt,
  delivery: "sent",
  attention: false,
});

/**
 * Pick synthesis rows that have not yet been folded into the pinned memory row. The pinned
 * row's `replyToId` is the watermark, so no extra state file is needed and retries are idempotent.
 */
export const hqRoomMemoryUpdates = (
  registry: HqRegistry,
  roomId: string,
): ReadonlyArray<{ readonly row: HqMessageSetting; readonly doc: HqRoomMemoryDoc }> => {
  const pinned = hqRoomMemoryOf(registry, roomId);
  const watermark = pinned?.replyToId;
  const messages = registry.messages ?? [];
  const start = watermark === undefined ? -1 : messages.findIndex((row) => row.id === watermark);
  const updates: Array<{ row: HqMessageSetting; doc: HqRoomMemoryDoc }> = [];
  for (let index = start + 1; index < messages.length; index += 1) {
    const row = messages[index];
    if (row === undefined || row.roomId !== roomId) continue;
    if (row.kind !== "result" && row.kind !== "text") continue;
    const doc = parseHqRoomMemory(row.body);
    if (doc !== null) updates.push({ row, doc });
  }
  return updates;
};

/** Replaces (or inserts) the pinned room-memory row in a registry snapshot. */
export const replaceHqRoomMemoryRow = (
  registry: HqRegistry,
  row: HqMessageSetting,
): HqRegistry => ({
  ...registry,
  messages: [...(registry.messages ?? []).filter((candidate) => candidate.id !== row.id), row],
});
