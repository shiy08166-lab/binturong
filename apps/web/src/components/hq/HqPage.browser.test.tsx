import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  ThreadId,
  type HqMessageSetting,
  type HqRegistry,
  type HqRegistryIntent,
  type HqTaskSetting,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { hqRegistryToEditable } from "../../hq/registry";
import { HqPage } from "./HqPage";

const NOW = new Date("2026-12-07T15:30:00.000Z").getTime();

// The page's data boundaries, replaced wholesale: the registry write funnel, the seat
// thread state, the primary environment and the orchestration dispatch command. Every
// intent and dispatch payload is recorded so the tests assert on the exact boundary
// traffic instead of on rendered echoes of it.
const harness = vi.hoisted(() => {
  const intents: unknown[] = [];
  const dispatchCalls: unknown[] = [];
  return {
    intents,
    dispatchCalls,
    editable: { current: null as unknown },
    threadState: { current: null as unknown },
    submitIntent: (intent: unknown) => {
      intents.push(intent);
    },
    submitMarkRead: () => {},
    submitRestartRoomSession: () => {},
    dispatchCommand: async (input: unknown) => {
      dispatchCalls.push(input);
      return { _tag: "Success" };
    },
  };
});

vi.mock("../../hooks/useHqRegistryWrite", () => ({
  useHqRegistryWrite: () => ({
    editable: harness.editable.current,
    error: null,
    pendingCount: 0,
    submitIntent: harness.submitIntent,
    submitMarkRead: harness.submitMarkRead,
    submitRestartRoomSession: harness.submitRestartRoomSession,
  }),
}));

vi.mock("../../state/threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/threads")>()),
  useEnvironmentThread: () => harness.threadState.current,
  useSeatThreadStates: () => ({}),
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const { EnvironmentId } = await import("@t3tools/contracts");
  return {
    ...(await importOriginal<typeof import("../../state/environments")>()),
    usePrimaryEnvironmentId: () => EnvironmentId.make("env-primary"),
    useEnvironments: () => ({ environments: [] }),
  };
});

vi.mock("../../hooks/useMediaQuery", () => ({
  useMediaQuery: () => true,
}));

vi.mock("../../hooks/useNowSecond", () => ({
  useNowSecond: () => NOW,
}));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => harness.dispatchCommand,
}));

const ledgerRow = (partial: Partial<HqMessageSetting> & Pick<HqMessageSetting, "id" | "body">) =>
  ({
    roomId: "group",
    authorKey: "claude",
    kind: "text",
    mentions: [],
    createdAt: NOW - 60_000,
    delivery: "sent",
    attention: false,
    ...partial,
  }) as HqMessageSetting;

function buildEditable(): HqRegistry {
  const base = hqRegistryToEditable(null);
  // Owner dsh makes dsh the group moderator; members dsh+claude leave opencode/codex
  // as "add contact" candidates on the task cards.
  const groupRoom = {
    ...base.rooms[0]!,
    ownerKey: "dsh",
    memberKeys: ["dsh", "claude"],
  };
  const messages = [
    ledgerRow({
      id: "hello-from-claude",
      body: "brownfield refactor done",
      createdAt: NOW - 60_000,
    }),
    ledgerRow({ id: "task-row-1", kind: "task", body: "Ship the docs", createdAt: NOW - 30_000 }),
    ledgerRow({
      id: "task-row-2",
      kind: "task",
      body: "Awaiting approval",
      createdAt: NOW - 20_000,
    }),
    ledgerRow({ id: "task-row-3", kind: "task", body: "Provider run", createdAt: NOW - 10_000 }),
  ];
  const tasks = [
    {
      id: "task-1",
      title: "Ship the docs",
      roomId: "group",
      agentKey: "claude",
      status: "running",
      attempt: 1,
    },
    {
      id: "task-2",
      title: "Awaiting approval",
      roomId: "group",
      agentKey: "claude",
      status: "waiting_approval",
    },
    {
      id: "task-3",
      title: "Provider run",
      roomId: "group",
      agentKey: "dsh",
      status: "failed",
      providerRef: ThreadId.make("thr-provider-1"),
      branch: "feat/provider-run",
    },
  ] as readonly HqTaskSetting[];
  return {
    ...base,
    rooms: [groupRoom, ...base.rooms.slice(1)],
    messages,
    tasks,
    readMarks: {},
  };
}

function liveThreadState(): EnvironmentThreadState {
  const projection = {
    messages: [],
    runs: [],
    visibleTurnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(projection),
  } as EnvironmentThreadState;
}

function resetHarness() {
  harness.intents.length = 0;
  harness.dispatchCalls.length = 0;
  harness.editable.current = buildEditable();
  harness.threadState.current = liveThreadState();
}

function intentsOf<T extends HqRegistryIntent["type"]>(type: T) {
  return harness.intents.filter(
    (intent): intent is Extract<HqRegistryIntent, { type: T }> =>
      (intent as HqRegistryIntent).type === type,
  );
}

async function renderGroupPage() {
  resetHarness();
  const screen = await render(<HqPage roomId="group" />);
  return screen;
}

async function typeInComposer(screen: Awaited<ReturnType<typeof renderGroupPage>>, text: string) {
  const composer = screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!;
  await userEvent.type(composer, text);
}

it("a group dispatch files a task-kind trigger row naming the moderator and starts the run", async () => {
  await using screen = await renderGroupPage();
  await typeInComposer(screen, "启动重构");
  await userEvent.click(screen.container.querySelector("[data-hq-dispatch]")!);

  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.kind).toBe("task");
  expect(posted[0]!.message.mentions).toContain("dsh");
  expect(posted[0]!.message.body).toBe("启动重构");
  expect(posted[0]!.message.delivery).toBe("pending");
  // The dispatch reaches the orchestration boundary addressed at the group's seat thread.
  expect(harness.dispatchCalls).toHaveLength(1);
  const call = harness.dispatchCalls[0] as {
    environmentId: string;
    input: { type: string; threadId: string; dispatchMode: { type: string }; text: string };
  };
  expect(call.input.type).toBe("message.dispatch");
  expect(call.input.threadId).toBe("mcp:d8783261-4d49-461d-8002-88728239aeb8");
  expect(call.input.dispatchMode).toEqual({ type: "start_immediately" });
  expect(call.input.text).toBe("启动重构");
  // Once the run is accepted the optimistic row lands as sent.
  await vi.waitFor(() => {
    expect(intentsOf("setMessageDelivery").some((intent) => intent.delivery === "sent")).toBe(true);
  });
});

it("plain group chat stays a text row with no forced mentions", async () => {
  await using screen = await renderGroupPage();
  await typeInComposer(screen, "今天天气不错");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.kind).toBe("text");
  expect(posted[0]!.message.mentions).toEqual([]);
});

it("a direct room has no dispatch button; sending is already the trigger", async () => {
  resetHarness();
  await using screen = await render(<HqPage roomId="dsh" />);
  expect(screen.container.querySelector("[data-hq-dispatch]")).toBeNull();
  await typeInComposer(screen, "帮我看看这个报错");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.roomId).toBe("dsh");
  expect(harness.dispatchCalls).toHaveLength(1);
});

it("replying to a row queues steering with the row linked and clears the bar on send", async () => {
  await using screen = await renderGroupPage();
  const replyButtons = screen.container.querySelectorAll("[data-hq-reply]");
  expect(replyButtons.length).toBeGreaterThan(0);
  await userEvent.click(replyButtons[0]!);

  const steerBar = screen.container.querySelector("[data-hq-steer-bar]");
  expect(steerBar).toBeTruthy();
  expect(steerBar?.textContent).toContain("brownfield refactor done");

  await typeInComposer(screen, "请把结论同步到群里");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);
  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.replyToId).toBe("hello-from-claude");
  expect(screen.container.querySelector("[data-hq-steer-bar]")).toBeNull();
});

it("card actions file cancel, resume, reassign and add-contact intents", async () => {
  await using screen = await renderGroupPage();

  // Cancel the first card's running task (oldest task row renders first).
  await userEvent.click(screen.container.querySelector("[data-hq-task-cancel]")!);
  expect(
    intentsOf("taskAction").some(
      (intent) => intent.taskId === "task-1" && intent.status === "cancelled",
    ),
  ).toBe(true);

  // Resume the waiting-approval card: running again, no provider ref to pass.
  const approve = screen.container.querySelector("[data-hq-task-approve]");
  expect(approve).toBeTruthy();
  await userEvent.click(approve!);
  const approvals = intentsOf("taskAction").filter((intent) => intent.status === "running");
  expect(approvals).toHaveLength(1);
  expect(approvals[0]!.taskId).toBe("task-2");

  // Reassigning the running branch cancels it and retries as a new proposed task.
  await userEvent.click(screen.container.querySelector("[data-hq-task-reassign-toggle]")!);
  await userEvent.click(screen.container.querySelector("[data-hq-task-reassign-option='dsh']")!);
  expect(
    intentsOf("taskAction").some(
      (intent) => intent.taskId === "task-1" && intent.status === "cancelled",
    ),
  ).toBe(true);
  const upserts = intentsOf("upsertTask");
  const retry = upserts.find((intent) => intent.task.retryOf === "task-1");
  expect(retry?.task.agentKey).toBe("dsh");
  expect(retry?.task.status).toBe("proposed");
  expect(retry?.task.attempt).toBe(2);

  // Adding a contact files the membership intent that puts it in the room.
  await userEvent.click(screen.container.querySelector("[data-hq-task-add-toggle]")!);
  await userEvent.click(screen.container.querySelector("[data-hq-task-add-option='opencode']")!);
  const membership = intentsOf("setRoomMembership");
  expect(membership).toHaveLength(1);
  expect(membership[0]!.roomId).toBe("group");
  expect(membership[0]!.memberKeys).toContain("opencode");
});

it("open task fills the composer for a plain task and navigates to the provider run", async () => {
  await using screen = await renderGroupPage();
  const openButtons = screen.container.querySelectorAll("[data-hq-open-task]");
  expect(openButtons.length).toBe(3);

  // No provider ref: the task lands in the composer as a ready-to-send brief.
  await userEvent.click(openButtons[0]!);
  const composer = screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!;
  expect(composer.value).toContain("[Task] Ship the docs");
  expect(composer.value).toContain("#task-1");

  // With a provider ref: straight to that run's thread.
  await userEvent.click(openButtons[2]!);
  expect(screen.router?.state.location.pathname).toBe("/env-primary/thr-provider-1");
});
