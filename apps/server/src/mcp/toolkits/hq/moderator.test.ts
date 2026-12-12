import { expect, it } from "@effect/vitest";
import { ThreadId, type HqMessageSetting, type HqRegistry } from "@t3tools/contracts";

import {
  HQ_TASK_RETRY_LIMIT,
  appendModeratorRecord,
  hqRoomCanPost,
  hqTaskReassignableKeys,
  runModerator,
} from "./moderator.ts";

const registry: HqRegistry = {
  agents: [
    {
      key: "dsh",
      name: "DeepSeek Harness",
      shortName: "DSH",
      seatThreadId: ThreadId.make("mcp:seat-dsh"),
      model: "m",
      color: "#000",
    },
    {
      key: "claude",
      name: "Claude Code",
      shortName: "Claude",
      seatThreadId: ThreadId.make("mcp:seat-claude"),
      model: "m",
      color: "#000",
    },
    {
      key: "newbie",
      name: "Newbie",
      shortName: "Newbie",
      seatThreadId: ThreadId.make("mcp:seat-newbie"),
      model: "m",
      color: "#000",
    },
  ],
  rooms: [
    {
      id: "g1",
      kind: "group",
      name: "Group One",
      threadId: ThreadId.make("mcp:room-g1"),
      memberKeys: ["dsh", "claude"],
      ownerKey: "dsh",
      observerKeys: ["newbie"],
    },
  ],
  messages: [],
  readMarks: {},
  joinPolicy: "invite",
  whitelist: [],
  membershipRequests: [
    { id: "r1", roomId: "g1", agentKey: "newbie", requestedBy: "newbie", state: "pending", ts: 1 },
  ],
  tasks: [],
  contexts: [],
  internalMessages: [],
  events: [],
  observations: [],
};

const NOW = 1_700_000_000_000;

const request = (overrides: Partial<HqRegistry> = {}): HqRegistry => ({
  ...registry,
  ...overrides,
});

it("membership-requested approves at once when the join policy admits the agent", () => {
  const outcome = runModerator(
    request({ joinPolicy: "open" }),
    { roomId: "g1", event: "membership-requested", requestId: "r1", agentKey: "newbie" },
    NOW,
  );
  expect(outcome.records).toHaveLength(1);
  expect(outcome.records[0]).toEqual({
    id: "mod-auto-approve-r1",
    roomId: "g1",
    authorKey: "dsh",
    kind: "system",
    body: "Auto-approved Newbie's request to join Group One: the join policy admits it.",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: false,
    action: "auto-approve",
    targetKey: "newbie",
  });
  expect(outcome.registry.membershipRequests[0]?.state).toBe("approved");
  expect(outcome.registry.rooms[0]).toMatchObject({ memberKeys: ["dsh", "claude", "newbie"] });
  expect(outcome.registry.events.at(-1)).toMatchObject({
    id: "decision-r1",
    roomId: "g1",
    kind: "approval",
    actorId: "user",
    payloadRef: "membership:r1",
  });
  expect(outcome.registry.messages).toEqual(outcome.records);
});

it("membership-requested whitelists only, and stays silent otherwise", () => {
  const whitelisted = runModerator(
    request({ joinPolicy: "whitelist", whitelist: ["newbie"] }),
    { roomId: "g1", event: "membership-requested", requestId: "r1", agentKey: "newbie" },
    NOW,
  );
  expect(whitelisted.records[0]?.action).toBe("auto-approve");

  for (const policy of [
    request(),
    request({ joinPolicy: "whitelist", whitelist: ["claude"] }),
    request({ joinPolicy: "whitelist", whitelist: [] }),
  ]) {
    const outcome = runModerator(
      policy,
      { roomId: "g1", event: "membership-requested", requestId: "r1", agentKey: "newbie" },
      NOW,
    );
    expect(outcome.registry).toBe(policy);
    expect(outcome.records).toEqual([]);
  }
});

it("membership-requested for an unknown request or room writes nothing", () => {
  const unknownRequest = runModerator(
    request({ joinPolicy: "open" }),
    { roomId: "g1", event: "membership-requested", requestId: "missing", agentKey: "newbie" },
    NOW,
  );
  expect(unknownRequest.records).toEqual([]);

  const source = request({ joinPolicy: "open" });
  const unknownRoom = runModerator(
    source,
    { roomId: "nope", event: "membership-requested", requestId: "r1", agentKey: "newbie" },
    NOW,
  );
  expect(unknownRoom.registry).toBe(source);
  expect(unknownRoom.records).toEqual([]);
});

it("a moderator that may not write in the room records under system instead of losing the record", () => {
  // No owner, so the registry moderator (an observer here) is asked first; it cannot write, so the record falls back to "system".
  const outcome = runModerator(
    request({
      joinPolicy: "open",
      moderator: { agentKey: "newbie" },
      agents: [
        ...registry.agents,
        {
          key: "outsider",
          name: "Outsider",
          shortName: "Outsider",
          seatThreadId: ThreadId.make("mcp:seat-outsider"),
          model: "m",
          color: "#000",
        },
      ],
      rooms: [
        {
          id: "g1",
          kind: "group",
          name: "Group One",
          threadId: ThreadId.make("mcp:room-g1"),
          memberKeys: ["dsh", "claude"],
          observerKeys: ["newbie"],
        },
      ],
      membershipRequests: [
        {
          id: "r2",
          roomId: "g1",
          agentKey: "outsider",
          requestedBy: "outsider",
          state: "pending",
          ts: 1,
        },
      ],
    }),
    { roomId: "g1", event: "membership-requested", requestId: "r2", agentKey: "outsider" },
    NOW,
  );
  expect(outcome.records[0]).toMatchObject({
    authorKey: "system",
    action: "auto-approve",
    targetKey: "outsider",
  });
  expect(outcome.registry.membershipRequests[0]?.state).toBe("approved");
});

it("dispatch assigns the online members that may speak, mentioned ones first", () => {
  const everyone = runModerator(
    registry,
    {
      roomId: "g1",
      event: "dispatch",
      mentioned: [],
      onlineKeys: new Set(["dsh", "claude", "newbie"]),
    },
    NOW,
  );
  expect(everyone.records[0]).toMatchObject({
    id: `mod-assign-${NOW}`,
    authorKey: "dsh",
    kind: "system",
    body: "Dispatched to DeepSeek Harness, Claude Code in Group One.",
    attention: false,
    action: "assign",
    targetKey: "dsh",
  });

  const mentioned = runModerator(
    registry,
    {
      roomId: "g1",
      event: "dispatch",
      mentioned: ["claude"],
      onlineKeys: new Set(["dsh", "claude"]),
    },
    NOW,
  );
  expect(mentioned.records[0]?.body).toBe("Dispatched to Claude Code in Group One.");
  expect(mentioned.records[0]?.targetKey).toBe("claude");

  // A mentioned observer is not a speaker: the online speakers are dispatched instead.
  const observerMentioned = runModerator(
    registry,
    { roomId: "g1", event: "dispatch", mentioned: ["newbie"], onlineKeys: new Set(["dsh"]) },
    NOW,
  );
  expect(observerMentioned.records[0]?.body).toBe("Dispatched to DeepSeek Harness in Group One.");
});

it("dispatch never waits for anyone: with everyone offline the message stays in the log", () => {
  const outcome = runModerator(
    registry,
    { roomId: "g1", event: "dispatch", mentioned: ["claude"], onlineKeys: new Set() },
    NOW,
  );
  expect(outcome.records).toHaveLength(1);
  expect(outcome.records[0]).toEqual({
    id: `mod-waits-${NOW}`,
    roomId: "g1",
    authorKey: "dsh",
    kind: "system",
    body: "Everyone in Group One is offline right now; the message waits in the log until someone is back.",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: false,
  });
  expect("action" in (outcome.records[0] ?? {})).toBe(false);
  expect(outcome.registry.messages).toHaveLength(1);
});

it("dispatch targets a direct room's contact only when online", () => {
  const direct: HqRegistry = {
    ...registry,
    rooms: [
      {
        id: "d1",
        kind: "direct",
        name: "Claude",
        threadId: ThreadId.make("mcp:room-d1"),
        agentKey: "claude",
      },
    ],
  };
  const online = runModerator(
    direct,
    { roomId: "d1", event: "dispatch", mentioned: [], onlineKeys: new Set(["claude"]) },
    NOW,
  );
  expect(online.records[0]).toMatchObject({
    action: "assign",
    targetKey: "claude",
    body: "Dispatched to Claude Code in Claude.",
  });

  const offline = runModerator(
    direct,
    { roomId: "d1", event: "dispatch", mentioned: [], onlineKeys: new Set(["dsh"]) },
    NOW,
  );
  expect(offline.records[0]).toMatchObject({
    body: "Everyone in Claude is offline right now; the message waits in the log until someone is back.",
  });
});

it("a replayed dispatch at the same instant is a no-op", () => {
  const input = {
    roomId: "g1",
    event: "dispatch",
    mentioned: [],
    onlineKeys: new Set(["dsh"]),
  } as const;
  const first = runModerator(registry, input, NOW);
  const replay = runModerator(first.registry, input, NOW);
  expect(replay.registry).toBe(first.registry);
  expect(replay.records).toEqual([]);
});

it("task-failed retries twice, then escalates to the user", () => {
  const first = runModerator(
    registry,
    { roomId: "g1", event: "task-failed", taskId: "tk-1", attempt: 1 },
    NOW,
  );
  const second = runModerator(
    registry,
    { roomId: "g1", event: "task-failed", taskId: "tk-1", attempt: 2 },
    NOW,
  );
  const third = runModerator(
    registry,
    { roomId: "g1", event: "task-failed", taskId: "tk-1", attempt: HQ_TASK_RETRY_LIMIT + 1 },
    NOW,
  );

  expect(first.records[0]).toMatchObject({
    id: "mod-retry-tk-1-1",
    authorKey: "dsh",
    kind: "system",
    action: "retry",
    attention: false,
  });
  expect(first.records[0]?.body).toBe(
    "Task tk-1 failed (attempt 1). Retry 1 of 2: try another member or model.",
  );
  expect(second.records[0]).toMatchObject({ id: "mod-retry-tk-1-2", action: "retry" });
  expect(second.records[0]?.body).toBe(
    "Task tk-1 failed (attempt 2). Retry 2 of 2: try another member or model.",
  );

  expect(third.records[0]).toMatchObject({
    id: "mod-escalate-tk-1-3",
    authorKey: "dsh",
    kind: "system",
    action: "escalate",
    attention: true,
  });
  expect(third.records[0]?.body).toBe(
    "Task tk-1 failed 3 times; the user is asked to decide how to continue.",
  );
});

it("task-failed reassigns to one capable contact exactly at the retry limit", () => {
  const reassign = runModerator(
    registry,
    {
      roomId: "g1",
      event: "task-failed",
      taskId: "tk-1",
      attempt: HQ_TASK_RETRY_LIMIT + 1,
      reassignableKeys: ["claude"],
    },
    NOW,
  );
  expect(reassign.records[0]).toEqual({
    id: "mod-reassign-tk-1-3",
    roomId: "g1",
    authorKey: "dsh",
    kind: "system",
    body: "Task tk-1 failed 3 times; reassigning to Claude Code.",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: false,
    action: "assign",
    targetKey: "claude",
  });

  // No candidate, or a candidate missing from the registry, still escalates.
  const none = runModerator(
    registry,
    {
      roomId: "g1",
      event: "task-failed",
      taskId: "tk-1",
      attempt: HQ_TASK_RETRY_LIMIT + 1,
      reassignableKeys: [],
    },
    NOW,
  );
  expect(none.records[0]).toMatchObject({ id: "mod-escalate-tk-1-3", action: "escalate" });

  const ghost = runModerator(
    registry,
    {
      roomId: "g1",
      event: "task-failed",
      taskId: "tk-1",
      attempt: HQ_TASK_RETRY_LIMIT + 1,
      reassignableKeys: ["ghost"],
    },
    NOW,
  );
  expect(ghost.records[0]).toMatchObject({ id: "mod-escalate-tk-1-3", action: "escalate" });

  // The retry chain never grows past two: a fourth failure escalates even with candidates.
  const fourth = runModerator(
    registry,
    {
      roomId: "g1",
      event: "task-failed",
      taskId: "tk-1",
      attempt: 4,
      reassignableKeys: ["claude"],
    },
    NOW,
  );
  expect(fourth.records[0]).toMatchObject({ id: "mod-escalate-tk-1-4", action: "escalate" });
});

it("moderator-stuck asks the user with one fallback card (KD8)", () => {
  const timeout = runModerator(
    registry,
    {
      roomId: "g1",
      event: "moderator-stuck",
      moderatorKey: "dsh",
      stuckMs: 120_000,
      reason: "timeout",
    },
    NOW,
  );
  expect(timeout.records[0]).toEqual({
    id: `mod-stuck-${NOW}`,
    roomId: "g1",
    authorKey: "dsh",
    kind: "system",
    body:
      "Moderator DeepSeek Harness made no coordination progress for 120s. " +
      "Actions: retry the moderator round, swap the moderator for another member, or take over manually.",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: true,
    action: "fallback",
    targetKey: "dsh",
  });

  const failed = runModerator(
    registry,
    {
      roomId: "g1",
      event: "moderator-stuck",
      moderatorKey: "claude",
      stuckMs: 500,
      reason: "failed",
    },
    NOW,
  );
  expect(failed.records[0]?.body).toBe(
    "Moderator Claude Code's coordination run failed. " +
      "Actions: retry the moderator round, swap the moderator for another member, or take over manually.",
  );
  expect(failed.records[0]).toMatchObject({
    action: "fallback",
    attention: true,
    targetKey: "claude",
  });
});

it("hqTaskReassignableKeys lists capable room members other than the assignee", () => {
  const task = {
    id: "tk-1",
    title: "Ship the release notes",
    roomId: "g1",
    agentKey: "dsh",
    status: "running" as const,
    providerRef: "p1",
  };
  const capable = request({
    agents: [
      registry.agents[0]!,
      { ...registry.agents[1]!, capabilityTags: ["review"] },
      registry.agents[2]!,
    ],
    tasks: [task],
  });
  // Claude is a tagged member; Newbie is an observer and Dsh is the assignee.
  expect(hqTaskReassignableKeys(capable, capable.tasks[0]!)).toEqual(["claude"]);

  const untagged = request({ agents: registry.agents, tasks: [task] });
  expect(hqTaskReassignableKeys(untagged, untagged.tasks[0]!)).toEqual([]);

  const direct = request({
    rooms: [
      {
        id: "d1",
        kind: "direct",
        name: "Claude",
        threadId: ThreadId.make("mcp:room-d1"),
        agentKey: "claude",
      },
    ],
    tasks: [{ ...task, roomId: "d1" }],
  });
  expect(hqTaskReassignableKeys(direct, direct.tasks[0]!)).toEqual([]);
});

it("the stuck and reassign rules never mutate the input registry (R10)", () => {
  const source = request({
    agents: [{ ...registry.agents[1]!, capabilityTags: ["review"] }, ...registry.agents],
    tasks: [
      {
        id: "tk-1",
        title: "Ship the release notes",
        roomId: "g1",
        agentKey: "dsh",
        status: "running",
        providerRef: "p1",
      },
    ],
  });
  const before = JSON.stringify(source);
  runModerator(
    source,
    {
      roomId: "g1",
      event: "moderator-stuck",
      moderatorKey: "dsh",
      stuckMs: 120_000,
      reason: "timeout",
    },
    NOW,
  );
  runModerator(
    source,
    {
      roomId: "g1",
      event: "task-failed",
      taskId: "tk-1",
      attempt: HQ_TASK_RETRY_LIMIT + 1,
      reassignableKeys: ["claude"],
    },
    NOW,
  );
  expect(JSON.stringify(source)).toBe(before);
});

it("a custom record id replaces the deterministic one", () => {
  const outcome = runModerator(
    registry,
    { roomId: "g1", event: "task-failed", taskId: "tk-1", attempt: 1 },
    NOW,
    { recordId: "mod-custom" },
  );
  expect(outcome.records[0]?.id).toBe("mod-custom");
});

it("moderator-offline hands the room to the host", () => {
  const outcome = runModerator(
    registry,
    { roomId: "g1", event: "moderator-offline", moderatorKey: "dsh" },
    NOW,
  );
  expect(outcome.records[0]).toMatchObject({
    id: `mod-fallback-${NOW}`,
    authorKey: "dsh",
    kind: "system",
    body: "Moderator DeepSeek Harness is offline; the host moderates Group One.",
    attention: false,
    action: "fallback",
    targetKey: "dsh",
  });
});

it("hqRoomCanPost admits owners and members, and the contact of a direct room", () => {
  const group = registry.rooms[0]!;
  expect(hqRoomCanPost(group, "dsh")).toBe(true);
  expect(hqRoomCanPost(group, "claude")).toBe(true);
  expect(hqRoomCanPost(group, "newbie")).toBe(false);
  expect(hqRoomCanPost(group, "stranger")).toBe(false);
  const direct: HqRegistry["rooms"][number] = {
    id: "d1",
    kind: "direct",
    name: "Claude",
    threadId: ThreadId.make("mcp:room-d1"),
    agentKey: "claude",
  };
  expect(hqRoomCanPost(direct, "claude")).toBe(true);
  expect(hqRoomCanPost(direct, "dsh")).toBe(false);
});

it("appendModeratorRecord refuses an unknown room and keeps the registry", () => {
  const record: HqMessageSetting = {
    id: "x",
    roomId: "nope",
    authorKey: "system",
    kind: "system",
    body: "b",
    mentions: [],
    createdAt: NOW,
    delivery: "sent",
    attention: false,
  };
  const appended = appendModeratorRecord(registry, registry.rooms[0]!, "dsh", record);
  expect(appended).toBe(registry);
});
