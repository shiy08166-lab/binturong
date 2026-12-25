import { describe, expect, it } from "vite-plus/test";

import type { HqMessageSetting } from "@t3tools/contracts";

import {
  EMPTY_ROOM_MEMORY,
  HQ_ROOM_MEMORY_BLOCK_END,
  HQ_ROOM_MEMORY_BLOCK_START,
  HQ_ROOM_MEMORY_LIMIT_BYTES,
  formatHqRoomMemory,
  hqRoomMemoryFileName,
  hqRoomMemoryOf,
  hqRoomMemoryRow,
  hqRoomMemoryRowId,
  hqRoomMemoryUpdates,
  mergeHqRoomMemory,
  parseHqRoomMemory,
  replaceHqRoomMemoryRow,
  truncateHqRoomMemory,
  withHqRoomMemory,
} from "./HqRoomMemory.ts";

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

const textRow = (id: string, body: string, createdAt = 1000): HqMessageSetting => ({
  id,
  roomId: "room-alpha",
  authorKey: "moderator",
  kind: "result",
  body,
  mentions: [],
  createdAt,
  delivery: "sent",
  attention: false,
});

const registryWith = (messages: ReadonlyArray<HqMessageSetting>) => ({ messages });

describe("hqRoomMemoryFileName", () => {
  it("keeps one filesystem-safe file per room and bounds the name length", () => {
    expect(hqRoomMemoryFileName("room alpha")).toBe("room%20alpha.md");
    const long = "r".repeat(400);
    const name = hqRoomMemoryFileName(long);
    expect(name.endsWith(".md")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(144);
  });
});

describe("truncateHqRoomMemory", () => {
  it("keeps content within the 6 KiB UTF-8 byte cap", () => {
    const ascii = "decision line\n".repeat(2000);
    const truncated = truncateHqRoomMemory(ascii);
    expect(byteLength(truncated)).toBeLessThanOrEqual(HQ_ROOM_MEMORY_LIMIT_BYTES);
    expect(byteLength(truncated)).toBeGreaterThan(0);

    const unicode = "会议决定：采用中文术语表\n".repeat(800);
    const truncatedUnicode = truncateHqRoomMemory(unicode);
    expect(byteLength(truncatedUnicode)).toBeLessThanOrEqual(HQ_ROOM_MEMORY_LIMIT_BYTES);
  });

  it("returns content unchanged when it already fits", () => {
    const small = "- ship the fix";
    expect(truncateHqRoomMemory(small)).toBe(small);
  });
});

describe("formatHqRoomMemory / parseHqRoomMemory", () => {
  it("round-trips the structured block", () => {
    const doc = {
      decisions: ["Use bun for scripts", "ship on Friday"],
      terminology: ["Binturong = rebranded fork"],
      openQuestions: ["Which model hosts the moderator?"],
    };
    const body = formatHqRoomMemory(doc);
    expect(body).toContain("Decisions:");
    const parsed = parseHqRoomMemory(
      `preamble\n${HQ_ROOM_MEMORY_BLOCK_START}\n${body}\n${HQ_ROOM_MEMORY_BLOCK_END}\ntrailer`,
    );
    expect(parsed).toEqual(doc);
  });

  it("returns null when the block markers are missing", () => {
    expect(parseHqRoomMemory("no markers here")).toBeNull();
  });

  it("dedupes entries case-insensitively on merge, keeping the existing casing", () => {
    const merged = mergeHqRoomMemory(
      { ...EMPTY_ROOM_MEMORY, decisions: ["Use bun", "ship on Friday"] },
      { ...EMPTY_ROOM_MEMORY, decisions: ["use BUN", "adopt pnpm"] },
    );
    expect(merged.decisions).toEqual(["Use bun", "ship on Friday", "adopt pnpm"]);
  });
});

describe("withHqRoomMemory", () => {
  it("appends the memory once and skips empty content", () => {
    expect(withHqRoomMemory("do the task", "")).toBe("do the task");
    const once = withHqRoomMemory("do the task", "- decision one");
    expect(once).toContain("## HQ room memory");
    expect(once).toContain("HQ room memory");
    const twice = withHqRoomMemory(once, "- decision one");
    expect(twice.match(/## HQ room memory/g)).toHaveLength(1);
  });
});

describe("room-log rows", () => {
  it("pins one deterministic row per room", () => {
    const row = hqRoomMemoryRow({ roomId: "room-alpha", body: "- d", createdAt: 5 });
    expect(row.id).toBe(hqRoomMemoryRowId("room-alpha"));
    expect(row.kind).toBe("system");
    expect(row.authorKey).toBe("system");

    const registry = registryWith([textRow("m1", "hello"), row]);
    expect(hqRoomMemoryOf(registry as never, "room-alpha")).toBe(row);
    expect(hqRoomMemoryOf(registryWith([]) as never, "room-alpha")).toBeNull();

    const replaced = replaceHqRoomMemoryRow(registry as never, {
      ...row,
      body: "- d2",
    });
    expect(replaced.messages).toHaveLength(2);
    expect((replaced.messages ?? []).filter((candidate) => candidate.id === row.id)).toHaveLength(
      1,
    );
  });

  it("collects only synthesis rows after the pinned watermark", () => {
    const first = textRow(
      "m1",
      `x\n${HQ_ROOM_MEMORY_BLOCK_START}\nDecisions:\n- a\n${HQ_ROOM_MEMORY_BLOCK_END}`,
    );
    const noise = textRow("m2", "plain talk");
    const second = textRow(
      "m3",
      `${HQ_ROOM_MEMORY_BLOCK_START}\nDecisions:\n- b\n${HQ_ROOM_MEMORY_BLOCK_END}`,
      3000,
    );

    // No pinned row yet: every synthesis row in the room is an update.
    const initial = hqRoomMemoryUpdates(
      registryWith([first, noise, second]) as never,
      "room-alpha",
    );
    expect(initial.map((update) => update.row.id)).toEqual(["m1", "m3"]);

    // After pinning with replyToId m1, only m3 remains.
    const pinned = hqRoomMemoryRow({
      roomId: "room-alpha",
      body: "- a",
      createdAt: 2000,
      replyToId: "m1",
    });
    const after = hqRoomMemoryUpdates(
      registryWith([first, noise, pinned, second]) as never,
      "room-alpha",
    );
    expect(after.map((update) => update.row.id)).toEqual(["m3"]);
    expect(after[0]?.doc.decisions).toEqual(["b"]);
  });
});
