import { describe, expect, it } from "vite-plus/test";

import {
  hqRegistryAppendMessage,
  hqRegistryMarkRead,
  type HqMembershipRequestSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqTaskSetting,
} from "@t3tools/contracts";

import { hqInboxItems, type HqInboxItem } from "./inbox";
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

  it("empties as the user settles each cause", () => {
    const mention = row({ id: "m1", body: "@user please review", mentions: ["user"] });
    let registry: HqRegistry = hqRegistryAppendMessage(hqRegistryToEditable(null), mention);
    expect(hqInboxItems(resolveHqRegistry(registry))).toHaveLength(1);
    registry = hqRegistryMarkRead(registry, "group", mention.id);
    expect(hqInboxItems(resolveHqRegistry(registry))).toEqual([]);
  });
});
