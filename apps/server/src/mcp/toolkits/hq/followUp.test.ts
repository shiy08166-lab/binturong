import { describe, expect, it } from "@effect/vitest";
import {
  HQ_FOLLOW_UP_ROW_PREFIX,
  type HqMessageSetting,
  type HqRegistry,
  type HqTaskSetting,
} from "@t3tools/contracts";

import {
  HQ_FOLLOW_UP_CAP_MS,
  hqFollowUpDue,
  hqFollowUpTargets,
  hqWaitedLabel,
} from "./followUp.ts";

const MINUTE = 60_000;
const T0 = 1_700_000_000_000;

const registryWith = (overrides: Partial<HqRegistry> = {}): HqRegistry =>
  ({
    agents: [{ key: "codex", name: "Codex" }],
    rooms: [
      {
        id: "g1",
        kind: "group",
        name: "Ops",
        memberKeys: ["codex"],
        ownerKey: "codex",
        observerKeys: [],
      },
      {
        id: "g2",
        kind: "group",
        name: "Design",
        memberKeys: ["codex"],
        ownerKey: "codex",
        observerKeys: [],
      },
    ],
    membershipRequests: [],
    tasks: [],
    contexts: [],
    internalMessages: [],
    events: [],
    observations: [],
    messages: [],
    ...overrides,
  }) as unknown as HqRegistry;

const task = (overrides: Partial<HqTaskSetting> = {}): HqTaskSetting =>
  ({
    id: "t1",
    title: "Fix login",
    roomId: "g1",
    status: "proposed",
    statusAt: T0,
    ...overrides,
  }) as HqTaskSetting;

const chatRow = (id: string, createdAt: number, roomId = "g1"): HqMessageSetting =>
  ({
    id,
    roomId,
    authorKey: "codex",
    kind: "text",
    body: id,
    mentions: [],
    createdAt,
    delivery: "sent",
    attention: false,
  }) as HqMessageSetting;

const reminderRow = (key: string, step: number, createdAt: number): HqMessageSetting =>
  ({
    id: `${HQ_FOLLOW_UP_ROW_PREFIX}${key}:${step}`,
    roomId: "g1",
    authorKey: "system",
    kind: "system",
    body: "reminder",
    mentions: [],
    createdAt,
    delivery: "sent",
    attention: false,
  }) as HqMessageSetting;

/** Plays the clock forward one minute at a time and returns every reminder that came. */
const simulate = (
  registry: HqRegistry,
  minutes: number,
): ReadonlyArray<{ step: number; at: number; row: HqMessageSetting }> => {
  let messages = registry.messages ?? [];
  const sent: Array<{ step: number; at: number; row: HqMessageSetting }> = [];
  for (let minute = 1; minute <= minutes; minute += 1) {
    const at = T0 + minute * MINUTE;
    const soFar = { ...registry, messages } as HqRegistry;
    const due = hqFollowUpDue(soFar, at);
    if (due.length === 0) continue;
    for (const followUp of due) sent.push({ step: followUp.step, at, row: followUp.row });
    messages = messages.concat(due.map((followUp) => followUp.row));
  }
  return sent;
};

describe("hqFollowUpTargets", () => {
  it("lists a task that waits for approval, measured from its status change", () => {
    const targets = hqFollowUpTargets(registryWith({ tasks: [task()] }));

    expect(targets).toHaveLength(1);
    expect(targets[0]?.key).toBe("task:t1");
    expect(targets[0]?.roomId).toBe("g1");
    expect(targets[0]?.sinceMs).toBe(T0);
    expect(targets[0]?.describe("5 min")).toBe(
      'Still waiting for you: the task "Fix login" in Ops has waited 5 min for approval.',
    );
  });

  it("names the in-thread approval for a task an agent sent back", () => {
    const targets = hqFollowUpTargets(
      registryWith({ tasks: [task({ status: "waiting_approval" })] }),
    );

    expect(targets[0]?.describe("15 min")).toContain(
      "has waited 15 min for an approval inside the thread running it.",
    );
  });

  it("skips tasks that wait for other work, or that nobody waits for anymore", () => {
    const blocked = registryWith({
      tasks: [
        task({ id: "a", dependsOn: ["b"] }),
        task({ id: "b", status: "running" }),
        task({ id: "c", status: "done" }),
        task({ id: "d", status: "failed" }),
        task({ id: "e", status: "cancelled" }),
        task({ id: "f", status: "blocked" }),
      ],
    });
    expect(hqFollowUpTargets(blocked).map((target) => target.key)).toEqual([]);

    const unblocked = registryWith({
      tasks: [task({ id: "a", dependsOn: ["b"] }), task({ id: "b", status: "done" })],
    });
    expect(hqFollowUpTargets(unblocked).map((target) => target.key)).toEqual(["task:a"]);
  });

  it("falls back to the room's latest message for an older task, ignoring reminders", () => {
    const registry = registryWith({
      tasks: [{ ...task(), statusAt: undefined } as unknown as HqTaskSetting],
      messages: [chatRow("m1", T0 + 10 * MINUTE), reminderRow("task:t1", 0, T0 + 50 * MINUTE)],
    });

    expect(hqFollowUpTargets(registry)[0]?.sinceMs).toBe(T0 + 10 * MINUTE);
  });

  it("leaves out a task whose wait cannot be measured", () => {
    const registry = registryWith({
      tasks: [{ ...task(), statusAt: undefined } as unknown as HqTaskSetting],
    });

    expect(hqFollowUpTargets(registry)).toEqual([]);
  });

  it("lists pending join requests under the agent's name", () => {
    const registry = registryWith({
      membershipRequests: [
        {
          id: "j1",
          roomId: "g1",
          agentKey: "codex",
          requestedBy: "codex",
          state: "pending",
          ts: T0,
        },
        {
          id: "j2",
          roomId: "g1",
          agentKey: "codex",
          requestedBy: "codex",
          state: "approved",
          ts: T0,
        },
        {
          id: "j3",
          roomId: "g1",
          agentKey: "ghost",
          requestedBy: "ghost",
          state: "pending",
          ts: T0,
        },
      ],
    });

    const targets = hqFollowUpTargets(registry);
    expect(targets.map((target) => target.key)).toEqual(["join:j1", "join:j3"]);
    expect(targets[0]?.describe("5 min")).toBe(
      "Still waiting for you: Codex has waited 5 min to join Ops.",
    );
    expect(targets[1]?.describe("5 min")).toBe(
      "Still waiting for you: ghost has waited 5 min to join Ops.",
    );
  });
});

describe("hqFollowUpDue", () => {
  it("says nothing before the first step", () => {
    expect(hqFollowUpDue(registryWith({ tasks: [task()] }), T0 + 4 * MINUTE)).toEqual([]);
  });

  it("records the five minute reminder as a system row with a stable id", () => {
    const due = hqFollowUpDue(registryWith({ tasks: [task()] }), T0 + 5 * MINUTE);

    expect(due).toHaveLength(1);
    expect(due[0]?.step).toBe(0);
    expect(due[0]?.row).toMatchObject({
      id: "hq-followup:task:t1:0",
      roomId: "g1",
      authorKey: "system",
      kind: "system",
      body: 'Still waiting for you: the task "Fix login" in Ops has waited 5 min for approval.',
      attention: false,
      delivery: "sent",
      createdAt: T0 + 5 * MINUTE,
    });
  });

  it("does not repeat a reminder that is already in the room log", () => {
    const registry = registryWith({
      tasks: [task()],
      messages: [reminderRow("task:t1", 0, T0 + 5 * MINUTE)],
    });

    expect(hqFollowUpDue(registry, T0 + 9 * MINUTE)).toEqual([]);
  });

  it("reminds at 5, 15, 30, 45 and 60 minutes, then leaves the item alone", () => {
    const sent = simulate(registryWith({ tasks: [task()] }), 200);

    expect(sent.map((item) => item.step)).toEqual([0, 1, 2, 3, 4]);
    expect(sent.map((item) => (item.at - T0) / MINUTE)).toEqual([5, 15, 30, 45, 60]);
    expect(sent[4]?.row.body).toContain("has waited 1 h for approval");
  });

  it("jumps to the newest step that passed when nobody was around", () => {
    const due = hqFollowUpDue(registryWith({ tasks: [task()] }), T0 + 47 * MINUTE);

    expect(due.map((item) => item.step)).toEqual([3]);
    expect(due[0]?.row.body).toContain("has waited 47 min");
  });

  it("stops once the user settles the cause", () => {
    const waiting = registryWith({
      tasks: [task()],
      membershipRequests: [
        {
          id: "j1",
          roomId: "g1",
          agentKey: "codex",
          requestedBy: "codex",
          state: "pending",
          ts: T0,
        },
      ],
    });
    expect(hqFollowUpDue(waiting, T0 + 6 * MINUTE).map((item) => item.target.key)).toEqual([
      "task:t1",
      "join:j1",
    ]);

    const settled = registryWith({
      tasks: [task({ status: "approved" })],
      membershipRequests: [
        {
          id: "j1",
          roomId: "g1",
          agentKey: "codex",
          requestedBy: "codex",
          state: "rejected",
          ts: T0,
        },
      ],
    });
    expect(hqFollowUpDue(settled, T0 + 6 * MINUTE)).toEqual([]);
  });

  it("reminds each item on its own clock, in its own room", () => {
    const registry = registryWith({
      tasks: [
        task(),
        task({ id: "t2", title: "Write spec", roomId: "g2", statusAt: T0 + 40 * MINUTE }),
      ],
      messages: [reminderRow("task:t1", 0, T0 + 5 * MINUTE)],
    });

    const due = hqFollowUpDue(registry, T0 + 45 * MINUTE);

    expect(due.map((item) => [item.target.key, item.step, item.row.roomId])).toEqual([
      ["task:t1", 3, "g1"],
      ["task:t2", 0, "g2"],
    ]);
  });

  it("gives up on an item that waited past the cap", () => {
    const registry = registryWith({ tasks: [task()] });

    expect(hqFollowUpDue(registry, T0 + HQ_FOLLOW_UP_CAP_MS + 1)).toEqual([]);
    expect(hqFollowUpDue(registry, T0 + HQ_FOLLOW_UP_CAP_MS).map((item) => item.step)).toEqual([4]);
  });
});

describe("hqWaitedLabel", () => {
  it("names whole minutes, never zero", () => {
    expect(hqWaitedLabel(59_000)).toBe("1 min");
    expect(hqWaitedLabel(23 * MINUTE)).toBe("23 min");
    expect(hqWaitedLabel(60 * MINUTE)).toBe("1 h");
    expect(hqWaitedLabel(72 * MINUTE)).toBe("1 h 12 min");
  });
});
