import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import {
  MessageId,
  ThreadId,
  type HqMessageSetting,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  buildUserMessage,
  formatRelativeTime,
  groupMessagesByDay,
  groupRoomMembers,
  hqStreamItemTime,
  mentionQuery,
  mentionSuggestions,
  mergeRoomStream,
  nextReadMark,
  offlineDeliveryHint,
  onlineAgentKeys,
  parseMentions,
  mentionSpans,
  retractableRecords,
  taskForRow,
  typingAgentKeys,
  unreadAttention,
} from "./chat";
import type { HqMessage, HqTimelineEntry } from "./model";
import { HQ_AGENTS, HQ_GROUP_ROOM, type HqAgent } from "./registry";

const NOW = new Date("2026-12-07T15:30:00.000Z").getTime();

function message(partial: Partial<Omit<HqMessage, "id">> & { readonly id: string }): HqMessage {
  const { id, ...rest } = partial;
  return {
    id: MessageId.make(id),
    role: "user",
    createdBy: "user",
    text: "",
    createdAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
    streaming: false,
    ...rest,
  };
}

function entry(
  partial: Partial<Omit<HqTimelineEntry, "id">> & { readonly id: string },
): HqTimelineEntry {
  const { id, ...rest } = partial;
  return {
    ...message({ ...rest, id }),
    authorKey: "host",
    authorLabel: "host",
    own: false,
    ...rest,
  };
}

/** Only the fields the presence helpers read; the projection type is far wider. */
function seatState(
  partial: Partial<EnvironmentThreadState> & {
    readonly projection?: Partial<OrchestrationV2ThreadProjection>;
  },
): EnvironmentThreadState {
  const { projection, ...state } = partial;
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    ...state,
    ...(projection === undefined
      ? {}
      : { data: Option.some(projection as OrchestrationV2ThreadProjection) }),
  };
}

function ledgerRow(
  partial: Partial<HqMessageSetting> & {
    readonly id: string;
    readonly roomId: string;
    readonly authorKey: string;
    readonly body: string;
  },
): HqMessageSetting {
  return {
    kind: "text",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: false,
    ...partial,
  };
}

describe("parseMentions", () => {
  it("names contacts by short name, name and key, ignoring case", () => {
    expect(parseMentions("@dsh @claude @opencode 了解一下", HQ_AGENTS)).toEqual([
      "dsh",
      "claude",
      "opencode",
    ]);
    expect(parseMentions("@DSH and @Claude Code, 请看", HQ_AGENTS)).toEqual(["dsh", "claude"]);
  });

  it("prefers the longest name so a short name never steals a longer one", () => {
    const agents: HqAgent[] = [
      { ...HQ_AGENTS[0]!, key: "data", name: "Data Lake", shortName: "D" },
      { ...HQ_AGENTS[1]!, key: "d", name: "Dee", shortName: "D" },
    ];
    expect(parseMentions("@Data Lake @d @Data", agents)).toEqual(["data", "d"]);
    // "@Data" is the key "data" (case-insensitive), never the short name "D" inside a longer word.
    expect(parseMentions("@Data", agents)).toEqual(["data"]);
    expect(parseMentions("@Datax", agents)).toEqual([]);
  });

  it("matches a CJK name next to CJK punctuation but not inside a latin word", () => {
    const agents: HqAgent[] = [
      { ...HQ_AGENTS[0]!, key: "zongguan", name: "总管", shortName: "管" },
    ];
    expect(parseMentions("@总管，请看 @管好", agents)).toEqual(["zongguan"]);
    expect(parseMentions("mail me at dsh@example.com", agents)).toEqual([]);
  });

  it("names the user with the user alias and lists each key once", () => {
    expect(parseMentions("@user @dsh @dsh again @user", HQ_AGENTS)).toEqual(["user", "dsh"]);
    expect(parseMentions("@me too", HQ_AGENTS, ["me"])).toEqual(["user"]);
    expect(parseMentions("@@", HQ_AGENTS, ["user"])).toEqual([]);
  });

  it("reports the spans so the stream can colour each mention", () => {
    expect(mentionSpans("hey @dsh!", HQ_AGENTS)).toEqual([{ start: 4, end: 8, key: "dsh" }]);
  });
});

describe("mentionQuery", () => {
  it("finds the @ fragment the caret is in", () => {
    expect(mentionQuery("ping @ds", 8)).toEqual({ query: "ds", startIndex: 5 });
    expect(mentionQuery("ping @", 6)).toEqual({ query: "", startIndex: 5 });
  });

  it("stops at whitespace, a second @, a word character before @, or no @ at all", () => {
    expect(mentionQuery("ping @dsh now", 14)).toBeNull();
    expect(mentionQuery("ping @dsh @cl", 13)).toEqual({ query: "cl", startIndex: 10 });
    expect(mentionQuery("mail@dsh", 8)).toBeNull();
    expect(mentionQuery("no mention", 10)).toBeNull();
  });

  it("suggests contacts by prefix first, then by substring", () => {
    const agents: HqAgent[] = [
      { ...HQ_AGENTS[0]!, key: "claude", name: "Claude Code", shortName: "C" },
      { ...HQ_AGENTS[1]!, key: "archivist", name: "Archive", shortName: "A" },
      { ...HQ_AGENTS[2]!, key: "dsh", name: "DSH", shortName: "D" },
    ];
    expect(mentionSuggestions(agents, "cl").map((agent) => agent.key)).toEqual(["claude"]);
    expect(mentionSuggestions(agents, "c").map((agent) => agent.key)).toEqual([
      "claude",
      "archivist",
    ]);
    expect(mentionSuggestions(agents, "zzz")).toEqual([]);
  });
});

describe("groupMessagesByDay", () => {
  it("labels today, yesterday and older days, keeping rows in order", () => {
    const today = new Date(NOW);
    today.setHours(9, 5, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const older = new Date(today);
    older.setDate(older.getDate() - 5);
    const rows = [
      ledgerRow({
        id: "a",
        roomId: "group",
        authorKey: "user",
        body: "1",
        createdAt: older.getTime(),
      }),
      ledgerRow({
        id: "b",
        roomId: "group",
        authorKey: "user",
        body: "2",
        createdAt: yesterday.getTime(),
      }),
      ledgerRow({
        id: "c",
        roomId: "group",
        authorKey: "user",
        body: "3",
        createdAt: today.getTime(),
      }),
      ledgerRow({ id: "d", roomId: "group", authorKey: "user", body: "4", createdAt: NOW }),
    ];
    const groups = groupMessagesByDay(rows, "en-US", NOW);
    expect(groups.map((group) => group.rows.map((row) => row.id))).toEqual([
      ["a"],
      ["b"],
      ["c", "d"],
    ]);
    expect(groups[0]!.label).toBe(
      new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric" }).format(
        older,
      ),
    );
    // The source strings are English; the i18n layer maps them per locale.
    expect(groups[1]!.label).toBe("Yesterday");
    expect(groups[2]!.label).toBe("Today");
  });

  it("splits a conversation that crosses midnight with a fixed now", () => {
    const beforeMidnight = new Date(NOW);
    beforeMidnight.setHours(23, 59, 0, 0);
    beforeMidnight.setDate(beforeMidnight.getDate() - 1);
    const afterMidnight = new Date(NOW);
    afterMidnight.setHours(0, 1, 0, 0);
    const groups = groupMessagesByDay(
      [
        ledgerRow({
          id: "late",
          roomId: "group",
          authorKey: "user",
          body: "still up?",
          createdAt: beforeMidnight.getTime(),
        }),
        ledgerRow({
          id: "early",
          roomId: "group",
          authorKey: "user",
          body: "good morning",
          createdAt: afterMidnight.getTime(),
        }),
      ],
      "en-US",
      NOW,
    );
    expect(groups.map((group) => group.label)).toEqual(["Yesterday", "Today"]);
    expect(groups[0]!.rows[0]!.id).toBe("late");
    expect(groups[1]!.rows[0]!.id).toBe("early");
  });

  it("returns no groups for no rows and formats older days in the locale", () => {
    expect(groupMessagesByDay([], "en-US", NOW)).toEqual([]);
    const at = new Date(NOW);
    at.setDate(at.getDate() - 40);
    const [group] = groupMessagesByDay(
      [
        ledgerRow({
          id: "x",
          roomId: "group",
          authorKey: "user",
          body: "",
          createdAt: at.getTime(),
        }),
      ],
      "de-DE",
      NOW,
    );
    expect(group!.label).toBe(
      new Intl.DateTimeFormat("de-DE", { year: "numeric", month: "long", day: "numeric" }).format(
        at,
      ),
    );
  });
});

describe("formatRelativeTime", () => {
  it("shows now, minutes, the clock for today, yesterday, then the date", () => {
    expect(formatRelativeTime(NOW - 20_000, NOW)).toBe("now");
    expect(formatRelativeTime(NOW - 5 * 60_000, NOW)).toBe("5m");
    expect(formatRelativeTime(NOW - 3 * 60 * 60_000, NOW)).toMatch(/^\d{2}:\d{2}$/);
    const yesterday = new Date(NOW);
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(12, 0, 0, 0);
    expect(formatRelativeTime(yesterday.getTime(), NOW)).toBe("Yesterday");
    const older = new Date(NOW);
    older.setDate(older.getDate() - 9);
    expect(formatRelativeTime(older.getTime(), NOW, "en-US")).toMatch(/^\d{1,2}\/\d{1,2}$/);
  });
});

describe("buildUserMessage", () => {
  it("writes a pending user row, trimming the body and keeping the mentions", () => {
    const row = buildUserMessage({
      roomId: "group",
      body: "  @dsh please look  ",
      mentions: ["dsh"],
      now: NOW,
      id: "m1",
    });
    expect(row).toEqual({
      id: "m1",
      roomId: "group",
      authorKey: "user",
      kind: "mention",
      body: "@dsh please look",
      mentions: ["dsh"],
      createdAt: NOW,
      delivery: "pending",
      attention: false,
    });
    expect(buildUserMessage({ roomId: "group", body: "hi", mentions: [], now: NOW }).kind).toBe(
      "text",
    );
    expect(
      buildUserMessage({ roomId: "group", body: "hi", mentions: [], now: NOW, replyToId: "r1" })
        .replyToId,
    ).toBe("r1");
    expect(buildUserMessage({ roomId: "group", body: "hi", mentions: [], now: NOW }).id).not.toBe(
      buildUserMessage({ roomId: "group", body: "hi", mentions: [], now: NOW }).id,
    );
  });

  it("files a dispatch row as kind task even without an @, while casual chat stays text", () => {
    // The dispatch button's row must classify as a trigger with no mention at all (AC-25):
    // the engine reads kind "task" and wakes the moderator without an @ in the body.
    expect(
      buildUserMessage({
        roomId: "group",
        body: "开始重构",
        mentions: [],
        now: NOW,
        id: "m2",
        dispatch: true,
      }).kind,
    ).toBe("task");
    // Plain chat never becomes a trigger row and carries no forced mentions (AC-25).
    const casual = buildUserMessage({
      roomId: "group",
      body: "开始重构",
      mentions: [],
      now: NOW,
      id: "m3",
    });
    expect(casual.kind).toBe("text");
    expect(casual.mentions).toEqual([]);
  });
});

describe("seat presence", () => {
  it("counts a seat online only while its thread is live or cached and not failing", () => {
    const failing = seatState({
      status: "live",
      projection: {
        messages: [],
        visibleTurnItems: [
          {
            item: {
              type: "error",
              updatedAt: DateTime.makeUnsafe("2026-12-07T15:29:00.000Z"),
              failure: { message: "boom", class: "runtime", code: "500" },
            },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection,
    });
    const states = {
      [HQ_AGENTS[0]!.seatThreadId]: seatState({ status: "live" }),
      [HQ_AGENTS[1]!.seatThreadId]: seatState({ status: "cached" }),
      [HQ_AGENTS[2]!.seatThreadId]: seatState({ status: "synchronizing" }),
      [HQ_AGENTS[3]!.seatThreadId]: failing,
    };
    expect([...onlineAgentKeys(HQ_AGENTS, states, NOW)]).toEqual(["dsh", "claude"]);
    expect([...onlineAgentKeys(HQ_AGENTS, {}, NOW)]).toEqual([]);
  });

  it("reports typing for seats that stream a message or run a turn", () => {
    const streaming = seatState({
      status: "live",
      projection: {
        messages: [message({ id: "m1", role: "assistant", text: "partial", streaming: true })],
        runs: [],
        visibleTurnItems: [],
      } as unknown as OrchestrationV2ThreadProjection,
    });
    const running = seatState({
      status: "live",
      projection: {
        messages: [],
        runs: [{ status: "running" }],
        visibleTurnItems: [],
      } as unknown as OrchestrationV2ThreadProjection,
    });
    const idle = seatState({
      status: "live",
      projection: {
        messages: [message({ id: "m2", role: "assistant", text: "done" })],
        runs: [{ status: "done" }],
        visibleTurnItems: [],
      } as unknown as OrchestrationV2ThreadProjection,
    });
    const states = {
      [HQ_AGENTS[0]!.seatThreadId]: streaming,
      [HQ_AGENTS[1]!.seatThreadId]: running,
      [HQ_AGENTS[2]!.seatThreadId]: idle,
    };
    expect([...typingAgentKeys(HQ_AGENTS, states)]).toEqual(["dsh", "claude"]);
  });
});

describe("offlineDeliveryHint", () => {
  it("is empty when everyone is online and counts the rest otherwise", () => {
    const all = new Set(HQ_AGENTS.map((agent) => agent.key));
    expect(offlineDeliveryHint(HQ_GROUP_ROOM, all)).toEqual({ keys: [], count: 0, label: "" });
    const hint = offlineDeliveryHint(HQ_GROUP_ROOM, new Set(["dsh"]));
    expect(hint.keys).toEqual(["claude", "opencode", "codex"]);
    expect(hint.count).toBe(3);
    expect(hint.label).toBe("3 members offline, delivered when they are back");
    const one = offlineDeliveryHint(HQ_GROUP_ROOM, new Set(["claude", "opencode", "codex"]));
    expect(one.label).toBe("1 member offline, delivered when they are back");
  });
});

describe("read marks and attention", () => {
  const rows = [
    ledgerRow({ id: "u1", roomId: "group", authorKey: "user", body: "hi", createdAt: NOW - 50 }),
    ledgerRow({ id: "a1", roomId: "group", authorKey: "dsh", body: "hello", createdAt: NOW - 40 }),
    ledgerRow({
      id: "s1",
      roomId: "group",
      authorKey: "system",
      body: "",
      kind: "system",
      action: "assign",
      targetKey: "dsh",
      createdAt: NOW - 30,
    }),
    ledgerRow({
      id: "e1",
      roomId: "group",
      authorKey: "system",
      body: "DSH 等待批准",
      kind: "system",
      action: "escalate",
      attention: true,
      createdAt: NOW - 20,
    }),
  ];

  it("marks the newest row read only when something worth reading is unread", () => {
    expect(nextReadMark(rows, undefined, "group")).toBe("e1");
    expect(nextReadMark(rows, { group: "a1" }, "group")).toBe("e1");
    expect(nextReadMark(rows, { group: "e1" }, "group")).toBeNull();
    // Only the user's own rows and a plain system row: nothing to mark.
    expect(nextReadMark([rows[0]!, rows[2]!], undefined, "group")).toBeNull();
    expect(nextReadMark([], undefined, "group")).toBeNull();
    // A mark that points at a missing row counts everything as unread.
    expect(nextReadMark(rows, { group: "gone" }, "group")).toBe("e1");
  });

  it("lists unread escalations and the records that can still be retracted", () => {
    expect(unreadAttention(rows, undefined, "group").map((row) => row.id)).toEqual(["e1"]);
    expect(unreadAttention(rows, { group: "e1" }, "group")).toEqual([]);
    const mute = ledgerRow({
      id: "m1",
      roomId: "group",
      authorKey: "system",
      body: "",
      kind: "system",
      action: "mute",
      targetKey: "dsh",
      createdAt: NOW - 10,
    });
    const undo = { ...mute, id: "undo-m1", action: "mute" as const, retractsId: "m1" };
    const approve = ledgerRow({
      id: "p1",
      roomId: "group",
      authorKey: "system",
      body: "",
      kind: "system",
      action: "auto-approve",
      targetKey: "claude",
      createdAt: NOW - 5,
    });
    expect(
      retractableRecords([mute, undo, approve, rows[3]!], [mute, undo, approve]).map(
        (row) => row.id,
      ),
    ).toEqual(["p1"]);
  });

  it("matches a task row to a task by room and title", () => {
    const task = { roomId: "group", title: "Ship it", status: "running" };
    expect(
      taskForRow(ledgerRow({ id: "t", roomId: "group", authorKey: "user", body: "Ship it" }), [
        task,
      ]),
    ).toBe(task);
    expect(
      taskForRow(ledgerRow({ id: "t", roomId: "dsh", authorKey: "user", body: "Ship it" }), [task]),
    ).toBeUndefined();
    expect(
      taskForRow(ledgerRow({ id: "t", roomId: "group", authorKey: "user", body: "Other" }), [task]),
    ).toBeUndefined();
  });

  it("matches a mirror run row to the task whose resultRef names the same run", () => {
    const task = {
      roomId: "group",
      title: "Ship it",
      status: "failed",
      resultRef: "run:run-9",
    };
    const mirrorFailure = ledgerRow({
      id: "hq-mirror:run:thr-1:run-9:failed",
      roomId: "group",
      authorKey: "dsh",
      kind: "task",
      body: "run failed",
      attention: true,
    });
    expect(taskForRow(mirrorFailure, [task])).toBe(task);
    expect(
      taskForRow(
        ledgerRow({
          id: "hq-mirror:run:thr-1:run-other:failed",
          roomId: "group",
          authorKey: "dsh",
          kind: "task",
          body: "run failed",
        }),
        [task],
      ),
    ).toBeUndefined();
    // Only run rows resolve this way; text mirrors keep the title match.
    expect(
      taskForRow(
        ledgerRow({
          id: "hq-mirror:msg:thr-1:m1",
          roomId: "group",
          authorKey: "dsh",
          body: "run failed",
        }),
        [task],
      ),
    ).toBeUndefined();
  });
});

describe("groupRoomMembers", () => {
  it("splits a group into owner, speakers and observers, skipping deleted contacts", () => {
    const room = {
      ...HQ_GROUP_ROOM,
      memberKeys: ["dsh", "claude", "ghost"],
      ownerKey: "dsh",
      observerKeys: ["opencode", "ghost"],
    };
    const members = groupRoomMembers(room, HQ_AGENTS);
    expect(members.owner?.key).toBe("dsh");
    expect(members.members.map((agent) => agent.key)).toEqual(["claude"]);
    expect(members.observers.map((agent) => agent.key)).toEqual(["opencode"]);
    expect(members.contacts.map((agent) => agent.key)).toEqual(["dsh", "claude"]);
  });

  it("lists the contact of a direct room as its only member", () => {
    const direct = {
      id: "dsh",
      kind: "direct" as const,
      name: "DSH",
      threadId: HQ_AGENTS[0]!.seatThreadId,
      agentKey: "dsh",
    };
    const members = groupRoomMembers(direct, HQ_AGENTS);
    expect(members.owner).toBeUndefined();
    expect(members.members.map((agent) => agent.key)).toEqual(["dsh"]);
    expect(members.observers).toEqual([]);
  });
});

describe("mergeRoomStream", () => {
  it("keeps every ledger row and the transcript the log does not cover, in time order", () => {
    const rows = [
      ledgerRow({
        id: "u1",
        roomId: "group",
        authorKey: "user",
        body: "ping",
        createdAt: NOW - 1_000,
      }),
      ledgerRow({
        id: "c1",
        roomId: "group",
        authorKey: "dsh",
        body: "pong",
        createdAt: NOW - 500,
      }),
    ];
    const timeline = [
      entry({
        id: "t1",
        role: "user",
        createdBy: "user",
        text: "ping",
        createdAt: DateTime.makeUnsafe(NOW - 1_200),
        authorKey: "user",
        own: true,
      }),
      entry({
        id: "t2",
        role: "assistant",
        text: "on it",
        createdAt: DateTime.makeUnsafe(NOW - 800),
        authorKey: "host",
      }),
    ];
    const stream = mergeRoomStream(rows, timeline);
    expect(stream.map((item) => (item.source === "ledger" ? item.row.id : item.entry.id))).toEqual([
      "u1",
      "t2",
      "c1",
    ]);
    expect(hqStreamItemTime(stream[1]!)).toBe(NOW - 800);
  });

  it("hides a transcript entry whose mirror row already owns the same engine message", () => {
    // The mirror row id is minted from the seat thread and the engine message id, so the
    // pair identifies the message exactly — however far apart the two copies arrive.
    const rows = [
      ledgerRow({
        id: "hq-mirror:msg:thr-1:m1",
        roomId: "group",
        authorKey: "dsh",
        body: "pong",
        createdAt: NOW,
      }),
    ];
    const timeline = [
      entry({
        id: "m1",
        role: "assistant",
        text: "pong",
        createdAt: DateTime.makeUnsafe(NOW - 60 * 60_000),
        authorKey: "dsh",
        senderThreadId: ThreadId.make("thr-1"),
      }),
    ];
    expect(mergeRoomStream(rows, timeline)).toHaveLength(1);
  });

  it("hides a transcript entry whose long body the mirror row truncated, but not another author's", () => {
    const longText = "x".repeat(500);
    const rows = [
      ledgerRow({
        id: "hq-mirror:msg:thr-1:m1",
        roomId: "group",
        authorKey: "dsh",
        body: `${"x".repeat(400)}…`,
        createdAt: NOW,
      }),
    ];
    const timeline = [
      entry({
        id: "m1",
        role: "assistant",
        text: longText,
        createdAt: DateTime.makeUnsafe(NOW - 1000),
        authorKey: "dsh",
        senderThreadId: ThreadId.make("thr-1"),
      }),
      entry({
        id: "m2",
        role: "assistant",
        text: longText,
        createdAt: DateTime.makeUnsafe(NOW - 900),
        authorKey: "host",
        senderThreadId: ThreadId.make("thr-2"),
      }),
    ];
    const stream = mergeRoomStream(rows, timeline);
    expect(stream).toHaveLength(2);
    expect(stream.every((item) => item.source === "ledger" || item.entry.id === "m2")).toBe(true);
  });

  it("does not hide a transcript entry that merely repeats an older message", () => {
    // The weak author+body match is bounded by the relay window; an hour-old repeat
    // is a message of its own and must stay visible next to the row it echoes.
    const rows = [
      ledgerRow({ id: "u1", roomId: "group", authorKey: "user", body: "again", createdAt: NOW }),
    ];
    const timeline = [
      entry({
        id: "t1",
        role: "user",
        createdBy: "user",
        text: "again",
        createdAt: DateTime.makeUnsafe(NOW - 60 * 60_000),
        authorKey: "user",
        own: true,
      }),
    ];
    expect(mergeRoomStream(rows, timeline)).toHaveLength(2);
  });

  it("hides a relayed copy that lands inside the body dedupe window", () => {
    const rows = [
      ledgerRow({ id: "u1", roomId: "group", authorKey: "user", body: "again", createdAt: NOW }),
    ];
    const timeline = [
      entry({
        id: "t1",
        role: "user",
        createdBy: "user",
        text: "again",
        createdAt: DateTime.makeUnsafe(NOW - 60_000),
        authorKey: "user",
        own: true,
      }),
    ];
    expect(mergeRoomStream(rows, timeline)).toHaveLength(1);
  });

  it("keeps a same-author same-body entry from another thread beyond the window", () => {
    const rows = [
      ledgerRow({
        id: "u1",
        roomId: "group",
        authorKey: "dsh",
        body: "status ok",
        createdAt: NOW,
      }),
    ];
    const timeline = [
      entry({
        id: "t1",
        role: "assistant",
        text: "status ok",
        createdAt: DateTime.makeUnsafe(NOW - 60 * 60_000),
        authorKey: "dsh",
        senderThreadId: ThreadId.make("thr-2"),
      }),
    ];
    const stream = mergeRoomStream(rows, timeline);
    expect(stream).toHaveLength(2);
    expect(stream.some((item) => item.source === "thread")).toBe(true);
  });
});
