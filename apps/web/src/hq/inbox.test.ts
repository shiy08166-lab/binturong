import { describe, expect, it } from "vite-plus/test";

import {
  hqRegistryAppendMessage,
  hqRegistryMarkRead,
  type HqMembershipRequestSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqTaskSetting,
} from "@t3tools/contracts";

import {
  hqInboxItems,
  hqModeratorFailureForTask,
  hqWaitedLabel,
  HQ_HOST_ROOM_REMINDER_ROW_PREFIX,
  HQ_MODERATOR_FAILURE_ROW_PREFIX,
  type HqInboxItem,
} from "./inbox";
import { hqRegistryToEditable, resolveHqRegistry, type HqRegistryView } from "./registry";

const NOW = new Date("2026-12-14T06:00:00.000Z").getTime();

/** A row a contact wrote into the group room. */
function row(
  partial: Pick<HqMessageSetting, "id" | "body"> & Partial<HqMessageSetting>,
): HqMessageSetting {
  return {
    roomId: "group",
    authorKey: "dsh",
    kind: "text",
    mentions: [],
    createdAt: NOW - 60_000,
    delivery: "sent",
    attention: false,
    ...partial,
  };
}

function task(
  partial: Pick<HqTaskSetting, "id" | "title" | "status"> & Partial<HqTaskSetting>,
): HqTaskSetting {
  return { roomId: "group", ...partial };
}

function request(
  partial: Pick<HqMembershipRequestSetting, "id" | "state"> & Partial<HqMembershipRequestSetting>,
): HqMembershipRequestSetting {
  return { roomId: "group", agentKey: "claude", requestedBy: "dsh", ts: NOW - 5_000, ...partial };
}

/** Rows appended in order, with a read mark wherever `readThrough` names a row. */
function saved(
  rows: readonly HqMessageSetting[],
  options: {
    readonly readThrough?: string;
    readonly tasks?: readonly HqTaskSetting[];
    readonly requests?: readonly HqMembershipRequestSetting[];
  } = {},
): HqRegistryView {
  let registry: HqRegistry = hqRegistryToEditable(null);
  for (const [index, entry] of rows.entries()) {
    registry = hqRegistryAppendMessage(registry, entry);
    if (options.readThrough === entry.id && index < rows.length - 1)
      registry = hqRegistryMarkRead(registry, "group", entry.id);
  }
  return resolveHqRegistry({
    ...registry,
    tasks: [...(options.tasks ?? [])],
    membershipRequests: [...(options.requests ?? [])],
  });
}

const summary = (items: readonly HqInboxItem[]): string[] =>
  items.map((item) => `${item.kind}:${item.id.slice(item.id.indexOf(":") + 1)}`);

describe("hqInboxItems", () => {
  it("lists unread mentions of the user, never the user's own rows and never what was read", () => {
    const view = saved(
      [
        row({ id: "read", body: "@user first", mentions: ["user"], createdAt: NOW - 120_000 }),
        row({ id: "own", body: "@user myself", authorKey: "user", mentions: ["user"] }),
        row({ id: "m1", body: "@user please review", kind: "mention", mentions: ["user"] }),
      ],
      { readThrough: "read" },
    );
    const items = hqInboxItems(view);
    expect(summary(items)).toEqual(["mention:m1"]);
    expect(items[0]?.roomId).toBe("group");
    expect(items[0]?.title).toBe("D: @user please review");
  });

  it("lists unread escalations, and counts a row that both mentions and escalates once", () => {
    const view = saved([
      row({
        id: "e1",
        body: "Claude has been idle for 10 minutes",
        kind: "system",
        attention: true,
      }),
      row({
        id: "e2",
        body: "@user two seats disagree",
        kind: "system",
        attention: true,
        mentions: ["user"],
      }),
    ]);
    expect(summary(hqInboxItems(view))).toEqual(["attention:e1", "mention:e2"]);
  });

  it("names the task for each cross-review attention row instead of a generic title", () => {
    const view = saved(
      [
        row({
          id: "hq-review-unresolved:t1",
          body: "Cross-review could not reach consensus",
          kind: "system",
          attention: true,
          authorKey: "system",
        }),
        row({
          id: "hq-review-unclear:r2",
          body: "The review verdict could not be parsed",
          kind: "system",
          attention: true,
          authorKey: "system",
        }),
        row({
          id: "hq-review-fix-stopped:f1",
          body: "Fix stopped early",
          kind: "system",
          attention: true,
          authorKey: "system",
        }),
      ],
      {
        tasks: [
          task({ id: "t1", title: "Build the thing", status: "done" }),
          task({ id: "f1", title: "Repair the thing", status: "done" }),
        ],
      },
    );
    const items = hqInboxItems(view);
    expect(summary(items)).toEqual([
      "review:hq-review-fix-stopped:f1",
      "review:hq-review-unclear:r2",
      "review:hq-review-unresolved:t1",
    ]);
    expect(items.map((item) => item.title)).toEqual([
      "Fix task not finished: Repair the thing",
      // No task row for the unclear review: the row body stands in.
      "Review verdict unrecognized: The review verdict could not be parsed",
      "Cross-review unresolved: Build the thing",
    ]);
    expect(items.every((item) => item.kind === "review")).toBe(true);
  });

  it("waits on tasks that need a decision and on failed ones, on nothing else", () => {
    const view = saved([], {
      tasks: [
        task({ id: "t1", title: "Add the inbox", status: "proposed" }),
        task({ id: "t2", title: "Fix the flaky test", status: "waiting_approval" }),
        task({ id: "t3", title: "Write the docs", status: "failed" }),
        task({ id: "t4", title: "Approved already", status: "approved" }),
        task({ id: "t5", title: "Running", status: "running" }),
        task({ id: "t6", title: "Done", status: "done" }),
        task({ id: "t7", title: "Cancelled", status: "cancelled" }),
        task({ id: "t8", title: "Blocked by t1", status: "blocked" }),
      ],
    });
    expect(summary(hqInboxItems(view))).toEqual(["approval:t1", "approval:t2", "failed:t3"]);
  });

  it("lists pending join requests and none that was decided", () => {
    const view = saved([], {
      requests: [
        request({ id: "j1", state: "pending" }),
        request({ id: "j2", state: "approved" }),
        request({ id: "j3", state: "rejected" }),
      ],
    });
    const items = hqInboxItems(view);
    expect(summary(items)).toEqual(["join:j1"]);
    expect(items[0]?.title).toBe("Claude Code");
  });

  it("shows the newest cause first, and a task at its room's latest activity", () => {
    const view = saved([row({ id: "m1", body: "@user look", mentions: ["user"] })], {
      tasks: [task({ id: "t3", title: "Write the docs", status: "failed" })],
      requests: [request({ id: "j1", state: "pending", ts: NOW - 5_000 })],
    });
    expect(summary(hqInboxItems(view))).toEqual(["join:j1", "failed:t3", "mention:m1"]);
  });

  it("ages a task from the moment it entered its status, not from a later message", () => {
    const view = saved([row({ id: "m1", body: "still chatting", createdAt: NOW - 10_000 })], {
      tasks: [
        task({ id: "t1", title: "Add the inbox", status: "proposed", statusAt: NOW - 12 * 60_000 }),
      ],
    });
    expect(hqInboxItems(view)[0]?.createdAt).toBe(NOW - 12 * 60_000);
  });

  it("ages a task from before statusAt existed by its room's latest activity, reminders aside", () => {
    const view = saved(
      [
        row({ id: "m1", body: "hello", createdAt: NOW - 30 * 60_000 }),
        row({
          id: "hq-followup:task:t1:0",
          body: "Still waiting for you",
          authorKey: "system",
          kind: "system",
          createdAt: NOW - 6 * 60_000,
        }),
      ],
      {
        tasks: [task({ id: "t1", title: "Add the inbox", status: "proposed" })],
      },
    );
    expect(hqInboxItems(view).map((item) => item.id)).toEqual(["approval:t1"]);
    expect(hqInboxItems(view)[0]?.createdAt).toBe(NOW - 30 * 60_000);
  });

  it("lists an open question card until it is answered or its deadline passes", () => {
    const deadline = NOW + 30 * 60_000;
    const asked = row({
      id: "q1",
      body: "Approve the release?",
      kind: "question",
      question: {
        options: [
          { id: "option-1", label: "Yes" },
          { id: "option-2", label: "No" },
        ],
        multiSelect: false,
        deadline,
      },
    });
    const open = saved([asked]);
    const items = hqInboxItems(open, NOW);
    expect(summary(items)).toEqual(["question:q1"]);
    expect(items[0]?.title).toBe("D: Approve the release?");
    // The deadline closes the card even without an answer.
    expect(summary(hqInboxItems(open, deadline))).toEqual([]);
    const answered = saved([
      asked,
      row({
        id: "a1",
        body: "Yes",
        authorKey: "user",
        replyToId: "q1",
        questionAnswer: { questionId: "q1", optionIds: ["option-1"] },
      }),
    ]);
    expect(summary(hqInboxItems(answered, NOW))).toEqual([]);
  });

  it("empties as the user settles each cause", () => {
    const mention = row({ id: "m1", body: "@user please review", mentions: ["user"] });
    let registry: HqRegistry = hqRegistryAppendMessage(hqRegistryToEditable(null), mention);
    expect(hqInboxItems(resolveHqRegistry(registry))).toHaveLength(1);
    registry = hqRegistryMarkRead(registry, "group", mention.id);
    expect(hqInboxItems(resolveHqRegistry(registry))).toEqual([]);
  });

  it("surfaces moderator-round failure rows with their reason and does not reset task age", () => {
    const reason = "Agentic moderator round failed: provider quota exceeded";
    const view = saved(
      [
        row({ id: "m1", body: "hello", createdAt: NOW - 30 * 60_000 }),
        row({
          id: `${HQ_MODERATOR_FAILURE_ROW_PREFIX}group:trigger-1:task-1`,
          body: reason,
          authorKey: "system",
          kind: "system",
          attention: true,
          createdAt: NOW - 5_000,
        }),
      ],
      {
        tasks: [task({ id: "task-1", title: "Ship the docs", status: "proposed" })],
      },
    );
    const items = hqInboxItems(view);
    expect(items.map((item) => item.id)).toEqual([
      `moderator_failed:${HQ_MODERATOR_FAILURE_ROW_PREFIX}group:trigger-1:task-1`,
      "approval:task-1",
    ]);
    expect(items[0]?.title).toBe(reason);
    // The bookkeeping row is not activity: the proposed task still ages from the last real row.
    expect(items[1]?.createdAt).toBe(NOW - 30 * 60_000);
    expect(hqModeratorFailureForTask(view.messages, view.tasks[0]!, view.tasks)).toBeTruthy();
  });

  it("recognizes legacy hq-mod-incident rows as moderator failures too", () => {
    const view = saved([
      row({
        id: "hq-mod-incident:group:trigger-2",
        body: "Agentic moderator round failed: timeout",
        authorKey: "system",
        kind: "system",
        attention: true,
      }),
    ]);
    expect(hqInboxItems(view).map((item) => item.kind)).toEqual(["moderator_failed"]);
  });

  it("shows the host-room reminder only for host-moderated rooms", () => {
    const rows = [
      row({
        id: `${HQ_HOST_ROOM_REMINDER_ROW_PREFIX}group:trigger-3`,
        body: "Host room thread ended without a task",
        authorKey: "system",
        kind: "system",
        attention: true,
      }),
    ];
    const hostView = saved(rows);
    expect(
      (hostView.rooms[0] as { readonly ownerKey?: string } | undefined)?.ownerKey,
    ).toBeUndefined();
    expect(hqInboxItems(hostView).map((item) => item.kind)).toEqual(["host_reminder"]);
    expect(hqInboxItems(hostView)[0]?.title).toBe("Host room thread ended without a task");

    let owned = hqRegistryToEditable(null);
    owned = {
      ...owned,
      rooms: owned.rooms.map((room, index) => (index === 0 ? { ...room, ownerKey: "dsh" } : room)),
    };
    const agentView = resolveHqRegistry(owned);
    expect(hqInboxItems(agentView)).toEqual([]);
  });

  it("attaches a moderator failure to the named task or its newest pending sibling", () => {
    const rows = [
      row({
        id: `${HQ_MODERATOR_FAILURE_ROW_PREFIX}group:trigger-4:task-2`,
        body: "Model unavailable",
        authorKey: "system",
        kind: "system",
        attention: true,
        createdAt: NOW - 5_000,
      }),
    ];
    const tasks = [
      task({ id: "task-1", title: "First", status: "proposed", statusAt: NOW - 60_000 }),
      task({ id: "task-2", title: "Second", status: "proposed", statusAt: NOW - 50_000 }),
    ];
    expect(hqModeratorFailureForTask(rows, tasks[1]!, tasks)?.body).toBe("Model unavailable");
    expect(hqModeratorFailureForTask(rows, tasks[0]!, tasks)).toBeUndefined();
    const unnamed = [row({ ...rows[0]!, id: `${HQ_MODERATOR_FAILURE_ROW_PREFIX}group:trigger-5` })];
    expect(hqModeratorFailureForTask(unnamed, tasks[1]!, tasks)?.body).toBe("Model unavailable");
    expect(hqModeratorFailureForTask(unnamed, tasks[0]!, tasks)).toBeUndefined();
  });
});

describe("hqWaitedLabel", () => {
  it("is empty under a minute, then minutes, then hours and minutes", () => {
    expect(hqWaitedLabel(NOW - 59_000, NOW)).toBe("");
    expect(hqWaitedLabel(NOW - 12 * 60_000, NOW)).toBe("12m");
    expect(hqWaitedLabel(NOW - 65 * 60_000, NOW)).toBe("1h 5m");
    expect(hqWaitedLabel(NOW - 125 * 60_000, NOW)).toBe("2h 5m");
  });
});
