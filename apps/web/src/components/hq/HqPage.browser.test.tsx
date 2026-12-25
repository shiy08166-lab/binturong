import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  OrchestrationDispatchCommandError,
  ThreadId,
  type HqMessageSetting,
  type HqRegistry,
  type HqRegistryIntent,
  type HqTaskSetting,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { hqRegistryToEditable } from "../../hq/registry";
import { m } from "../../i18n/messages";
import { DEFAULT_INTERACTION_MODE } from "../../types";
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
    launchTarget: { current: null as unknown },
    /** One command failure, handed to the next command and then cleared. */
    nextFailure: { current: null as unknown },
    submitIntent: (intent: unknown) => {
      intents.push(intent);
    },
    submitMarkRead: () => {},
    submitRestartRoomSession: () => {},
    dispatchCommand: async (input: unknown) => {
      dispatchCalls.push(input);
      const failure = harness.nextFailure.current;
      if (failure) {
        harness.nextFailure.current = null;
        return failure;
      }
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

// The launch target is resolved from projects, providers and settings; the page only needs
// to know whether one exists, so the resolution lives in roomLaunch.test.ts.
vi.mock("../../hooks/useHqRoomLaunchTarget", () => ({
  useHqRoomLaunchTarget: () => harness.launchTarget.current,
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

/** The server has no thread under the room's id, which is also the state before the first message. */
function missingThreadState(): EnvironmentThreadState {
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "deleted",
    data: Option.none(),
  } as EnvironmentThreadState;
}

/** The seat's latest run failed just now and nothing has replied since: health reads "offline". */
function failedRunThreadState(): EnvironmentThreadState {
  const projection = {
    messages: [],
    runs: [],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-room-1",
        sourceItemId: "item-error-1",
        item: {
          itemId: "item-error-1",
          // Just before the mocked clock, so the failure sits inside health's six-hour window.
          updatedAt: DateTime.makeUnsafe(NOW - 60_000),
          type: "error",
          failure: { class: "provider", code: "modelNotFound", message: "Provider error" },
        },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(projection),
  } as EnvironmentThreadState;
}

const LAUNCH_TARGET = {
  projectId: "project-1",
  modelSelection: { instanceId: "provider-a", model: "model-a" },
  runtimeMode: "full-access",
};

function deletedBootstrapFailure() {
  return {
    _tag: "Failure",
    cause: Cause.fail(
      new OrchestrationDispatchCommandError({
        message: "Thread was deleted",
        bootstrapThreadDisposition: "deleted",
      }),
    ),
  };
}

function resetHarness() {
  harness.intents.length = 0;
  harness.dispatchCalls.length = 0;
  harness.editable.current = buildEditable();
  harness.threadState.current = liveThreadState();
  harness.launchTarget.current = undefined;
  harness.nextFailure.current = null;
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

it("a group room without a session yet starts one in the launch project with the first message", async () => {
  resetHarness();
  harness.threadState.current = missingThreadState();
  harness.launchTarget.current = LAUNCH_TARGET;
  await using screen = await render(<HqPage roomId="group" />);
  const room = hqRegistryToEditable(null).rooms[0]!;

  // Nothing is wrong with the room, so nothing is offered to fix and the composer is open.
  expect(screen.container.querySelector("[data-hq-unavailable]")).toBeNull();
  expect(screen.container.querySelector("[data-hq-unbound]")).toBeNull();
  expect(screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!.disabled).toBe(
    false,
  );

  await typeInComposer(screen, "今天天气不错");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  // The room's id is the session's id, so the message creates the session instead of
  // addressing an existing one.
  expect(harness.dispatchCalls).toHaveLength(1);
  const input = (harness.dispatchCalls[0] as { input: Record<string, unknown> }).input;
  expect(input.threadId).toBe(room.threadId);
  expect(input.modelSelection).toBe(LAUNCH_TARGET.modelSelection);
  expect(input.runtimeMode).toBe("full-access");
  expect(input.bootstrap).toEqual({
    createThread: {
      projectId: "project-1",
      title: room.name,
      modelSelection: LAUNCH_TARGET.modelSelection,
      runtimeMode: "full-access",
      interactionMode: DEFAULT_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      createdAt: expect.any(String),
    },
  });
  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.body).toBe("今天天气不错");
  await vi.waitFor(() => {
    expect(intentsOf("setMessageDelivery").some((intent) => intent.delivery === "sent")).toBe(true);
  });
});

it("a failed run shows the failure but leaves the composer open for the next message", async () => {
  // Regression (0.1.12): a failed seat run read as "offline" and closed the composer for the
  // six-hour failure window, so the room could never recover: a reply needs a message first.
  resetHarness();
  harness.threadState.current = failedRunThreadState();
  await using screen = await render(<HqPage roomId="group" />);

  expect(screen.container.querySelector("[data-hq-offline]")).toBeTruthy();
  expect(screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!.disabled).toBe(
    false,
  );

  await typeInComposer(screen, "换个模型再试一次");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  expect(intentsOf("postUserMessage")).toHaveLength(1);
  expect(harness.dispatchCalls).toHaveLength(1);
});

it("a group room with nothing to launch into explains that instead of sending", async () => {
  resetHarness();
  harness.threadState.current = missingThreadState();
  await using screen = await render(<HqPage roomId="group" />);

  await typeInComposer(screen, "启动");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  expect(harness.dispatchCalls).toHaveLength(0);
  const error = await vi.waitFor(() => {
    const alert = screen.container.querySelector("[data-hq-send-error]");
    expect(alert?.textContent).toContain(
      m(
        msg(
          "This room has no session and cannot start one: add a project and configure a model first.",
        ),
      ),
    );
    return alert;
  });
  expect(error).toBeTruthy();
});

it("a session lost under the room closes the composer and offers a new session, not a relaunch", async () => {
  resetHarness();
  harness.threadState.current = missingThreadState();
  harness.launchTarget.current = LAUNCH_TARGET;
  harness.nextFailure.current = deletedBootstrapFailure();
  await using screen = await render(<HqPage roomId="group" />);

  await typeInComposer(screen, "启动");
  await userEvent.click(screen.container.querySelector("[data-hq-send]")!);

  await vi.waitFor(() => {
    expect(screen.container.querySelector("[data-hq-unavailable]")).toBeTruthy();
  });
  expect(screen.container.querySelector("[data-hq-restart]")).toBeTruthy();
  expect(screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!.disabled).toBe(
    true,
  );
  // The offer is the only way on: a retry would address the same deleted session again.
  expect(harness.dispatchCalls).toHaveLength(1);
});

it("a direct room whose contact has no session yet says so and stays closed", async () => {
  resetHarness();
  harness.threadState.current = missingThreadState();
  await using screen = await render(<HqPage roomId="dsh" />);

  const notice = screen.container.querySelector("[data-hq-unbound]");
  expect(notice?.textContent).toContain(m(msg("Contact not connected yet")));
  expect(screen.container.querySelector("[data-hq-unavailable]")).toBeNull();
  expect(screen.container.querySelector("[data-hq-restart]")).toBeNull();
  expect(screen.container.querySelector<HTMLTextAreaElement>("[data-hq-composer]")!.disabled).toBe(
    true,
  );
});

it("the cross-review switch in Manage files setRoomCrossReview for its group room, without a confirm", async () => {
  await using screen = await renderGroupPage();
  const manage = Array.from(screen.container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === m(msg("Manage")),
  );
  expect(manage).toBeTruthy();
  await userEvent.click(manage!);

  const toggle = screen.container.querySelector<HTMLInputElement>(
    '[data-hq-cross-review-room="group"]',
  );
  // Omitted means on.
  expect(toggle?.checked).toBe(true);
  await userEvent.click(toggle!);
  expect(intentsOf("setRoomCrossReview")).toEqual([
    { type: "setRoomCrossReview", roomId: "group", enabled: false },
  ]);
  // No dialog: turning it off is immediate.
  expect(screen.container.querySelector("[data-hq-task-confirm]")).toBeNull();
});

it("a moderator-round failure shows its reason in the inbox and task row, and retry re-dispatches", async () => {
  resetHarness();
  const reason = "Agentic moderator round failed: provider quota exceeded";
  const base = harness.editable.current as HqRegistry;
  harness.editable.current = {
    ...base,
    messages: [
      ...(base.messages ?? []),
      ledgerRow({
        id: "hq-mod-failure:group:trigger-row-3:task-4",
        authorKey: "system",
        kind: "system",
        body: reason,
        mentions: [],
        createdAt: NOW - 5_000,
        attention: true,
      }),
    ],
    tasks: [
      ...base.tasks,
      {
        id: "task-4",
        title: "Retry moderator round",
        roomId: "group",
        agentKey: "claude",
        status: "proposed",
        statusAt: NOW - 15_000,
      },
    ],
  };
  await using screen = await render(<HqPage roomId="group" />);

  const inboxItem = screen.container.querySelector('[data-hq-inbox-kind="moderator_failed"]');
  expect(inboxItem?.textContent).toContain(reason);
  const tasksTab = Array.from(screen.container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === m(msg("Tasks")),
  );
  expect(tasksTab).toBeTruthy();
  await userEvent.click(tasksTab!);
  const failure = screen.container.querySelector('[data-hq-task-failure-reason="task-4"]');
  expect(failure?.textContent).toContain(reason);

  const retry = screen.container.querySelector('[data-hq-retry-task="task-4"]');
  expect(retry).toBeTruthy();
  await userEvent.click(retry!);

  const upserts = intentsOf("upsertTask");
  expect(upserts).toHaveLength(1);
  expect(upserts[0]!.task.retryOf).toBe("task-4");
  expect(upserts[0]!.task.status).toBe("proposed");
  const posted = intentsOf("postUserMessage");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.message.kind).toBe("task");
  expect(posted[0]!.message.body).toContain(upserts[0]!.task.id);
});

it("a host-moderated room thread ending without a task shows a lightweight inbox reminder", async () => {
  resetHarness();
  const base = harness.editable.current as HqRegistry;
  harness.editable.current = {
    ...base,
    rooms: base.rooms.map((room, index) =>
      index === 0 ? { ...room, ownerKey: undefined as unknown as string } : room,
    ),
    messages: [
      ...(base.messages ?? []),
      ledgerRow({
        id: "hq-mod-host-reminder:group:trigger-row-2",
        authorKey: "system",
        kind: "system",
        body: "Host room thread ended without a task",
        mentions: [],
        createdAt: NOW - 5_000,
        attention: true,
      }),
    ],
  };
  await using screen = await render(<HqPage roomId="group" />);
  expect(
    screen.container.querySelector('[data-hq-inbox-kind="host_reminder"]')?.textContent,
  ).toContain("Host room thread ended without a task");
});
