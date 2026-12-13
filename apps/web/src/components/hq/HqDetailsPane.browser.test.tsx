import { ThreadId, type HqMessageSetting, type HqTaskSetting } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render, type Screen } from "../../../test/render";
import type { HqAgent, HqRegistryView, HqRoom } from "../../hq/registry";
import { HqDetailsPane } from "./HqDetailsPane";

const NOW = new Date("2026-12-07T15:30:00.000Z").getTime();

const agents: readonly HqAgent[] = [
  {
    key: "dsh",
    name: "DeepSeek Harness",
    shortName: "DSH",
    seatThreadId: ThreadId.make("mcp:seat-dsh"),
    model: "deepseek-v4",
    color: "#4356ff",
  },
  {
    key: "claude",
    name: "Claude Code",
    shortName: "Claude",
    seatThreadId: ThreadId.make("mcp:seat-claude"),
    model: "claude-opus",
    color: "#d97706",
  },
];

const room: HqRoom = {
  id: "group",
  kind: "group",
  name: "Ops",
  threadId: ThreadId.make("hq:room-group"),
  memberKeys: ["dsh", "claude"],
};

const FULL_CONTEXT_MARKER = "FULL-AGENT-CONTEXT-MARKER";

function message(
  partial: Partial<HqMessageSetting> & Pick<HqMessageSetting, "id" | "body">,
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
  partial: Partial<HqTaskSetting> & Pick<HqTaskSetting, "id" | "title">,
): HqTaskSetting {
  return { roomId: "group", status: "running", ...partial };
}

const tasks: readonly HqTaskSetting[] = [
  task({ id: "t-build", title: "Build the thing", agentKey: "dsh" }),
  task({
    id: "t-test",
    title: "Test the thing",
    dependsOn: ["t-build"],
    agentKey: "claude",
    status: "proposed",
  }),
  task({ id: "t0", title: "First try", agentKey: "dsh", status: "failed" }),
  task({
    id: "t-retry",
    title: "Retry build",
    retryOf: "t0",
    attempt: 2,
    agentKey: "dsh",
    branch: "feat/retry",
    worktreePath: "/tmp/wt/retry",
  }),
  task({ id: "t-done", title: "Done thing", agentKey: "claude", status: "done" }),
];

const messages: readonly HqMessageSetting[] = [
  message({
    id: "m-record",
    kind: "system",
    action: "retry",
    targetKey: "claude",
    body: "",
    createdAt: NOW - 5 * 60_000,
  }),
  message({ id: "m1", authorKey: "claude", body: "Fixed the login retry loop last night" }),
  message({ id: "m2", authorKey: "user", body: "please check the retry loop again" }),
  // A row carrying what would be an agent's full context; the pane must never dump it.
  message({
    id: "m3",
    authorKey: "dsh",
    body: `${"context padding ".repeat(20)}${FULL_CONTEXT_MARKER} system prompt tool definitions`,
    createdAt: NOW - 2 * 60_000,
  }),
  // A row whose body names a task, so the archive hit can link back to it.
  message({ id: "m4", authorKey: "dsh", body: "Build the thing", createdAt: NOW - 3 * 60_000 }),
];

function registry(partial: Partial<HqRegistryView> = {}): HqRegistryView {
  return {
    agents,
    rooms: [room],
    membershipRequests: [],
    tasks,
    contexts: [],
    internalMessages: [],
    events: [],
    observations: [],
    messages,
    readMarks: {},
    joinPolicy: "open",
    whitelist: [],
    ...partial,
  };
}

type PaneHandlers = Partial<
  Pick<
    Parameters<typeof HqDetailsPane>[0],
    "onPickTask" | "onRetryTask" | "onReassignTask" | "onEscalateTask" | "onCancelTask"
  >
>;

async function renderPane(
  overrides: {
    tab?: "members" | "tasks" | "records";
    registry?: HqRegistryView;
    handlers?: PaneHandlers;
  } = {},
): Promise<Screen> {
  return render(
    <HqDetailsPane
      registry={overrides.registry ?? registry()}
      room={room}
      onlineKeys={new Set(["dsh"])}
      tab={overrides.tab ?? "tasks"}
      onTabChange={() => {}}
      onPickTask={() => {}}
      onOpenBranch={() => {}}
      onRetract={() => {}}
      onRenameRoom={() => {}}
      onSetRoomOwner={() => {}}
      onSetJoinPolicy={() => {}}
      onLeaveRoom={() => {}}
      {...overrides.handlers}
    />,
    { router: false },
  );
}

it("renders the dependency tree with attempt lineage and the isolated badge", async () => {
  await using screen = await renderPane();
  const container = screen.container;

  const child = container.querySelector('[data-hq-task="t-test"]');
  expect(child?.getAttribute("data-hq-task-depth")).toBe("1");
  expect(child?.querySelector("[data-hq-task-depends-on]")?.textContent).toContain(
    "Build the thing",
  );

  const retry = container.querySelector('[data-hq-task="t-retry"]');
  expect(retry?.getAttribute("data-hq-task-depth")).toBe("0");
  expect(retry?.querySelector('[data-hq-task-attempt="2"]')).toBeTruthy();
  expect(retry?.querySelector('[data-hq-task-retry-of="t0"]')?.textContent).toContain("First try");
  expect(retry?.querySelector("[data-hq-task-depends-on]")).toBeNull();
  // A branch/worktree task is explicitly marked as isolated and shows its worktree path.
  expect(retry?.querySelector("[data-hq-task-isolated]")).toBeTruthy();
  expect(retry?.querySelector("[data-hq-task-worktree]")?.textContent).toContain("/tmp/wt/retry");
  // A task without a branch or worktree carries no isolated badge.
  expect(container.querySelector('[data-hq-task="t-build"] [data-hq-task-isolated]')).toBeNull();
});

it("shows the two-layer notice and never renders an agent's full context", async () => {
  await using screen = await renderPane({ tab: "tasks" });
  expect(screen.container.querySelector("[data-hq-two-layer-note]")?.textContent).toContain(
    "bulletin board",
  );
  // The full-context blob sits in the room log; the tasks view must not surface it.
  expect(screen.container.textContent).not.toContain(FULL_CONTEXT_MARKER);

  await using recordsScreen = await renderPane({ tab: "records" });
  expect(recordsScreen.container.querySelector("[data-hq-records]")).toBeTruthy();
  expect(recordsScreen.container.textContent).not.toContain(FULL_CONTEXT_MARKER);
});

it("offers retry and escalate on failed tasks without a cancel", async () => {
  await using screen = await renderPane();
  const failed = screen.container.querySelector('[data-hq-task="t0"]');
  expect(failed?.querySelector("[data-hq-retry-task]")).toBeNull();
  expect(failed?.querySelector("[data-hq-escalate-task]")).toBeNull();
  expect(failed?.querySelector("[data-hq-cancel-task]")).toBeNull();

  await using wired = await renderPane({
    handlers: {
      onRetryTask: () => {},
      onEscalateTask: () => {},
    },
  });
  const row = wired.container.querySelector('[data-hq-task="t0"]');
  expect(row?.querySelector("[data-hq-retry-task]")).toBeTruthy();
  expect(row?.querySelector("[data-hq-escalate-task]")).toBeTruthy();
  expect(row?.querySelector("[data-hq-cancel-task]")).toBeNull();
});

it("cancels a running task only after its confirm dialog", async () => {
  const cancelled: string[] = [];
  await using screen = await renderPane({
    handlers: { onCancelTask: (task) => cancelled.push(task.id) },
  });

  await userEvent.click(
    screen.container.querySelector<HTMLButtonElement>(
      '[data-hq-task="t-build"] [data-hq-cancel-task]',
    )!,
  );
  const dialog = document.querySelector("[data-hq-task-confirm]");
  expect(dialog?.textContent).toContain("Build the thing");

  await userEvent.click(
    document.querySelector<HTMLButtonElement>("[data-hq-task-confirm-accept]")!,
  );
  expect(cancelled).toEqual(["t-build"]);
  // The retained popup keeps the last content mounted while closed; the single
  // handler call above is the observable proof the dialog resolved.
  expect(cancelled).toHaveLength(1);
});

it("reassigns a task to a picked member and requires the pick first", async () => {
  const reassigned: Array<{ taskId: string; agentKey: string }> = [];
  await using screen = await renderPane({
    handlers: {
      onReassignTask: (task, agentKey) => reassigned.push({ taskId: task.id, agentKey }),
    },
  });

  await userEvent.click(
    screen.container.querySelector<HTMLButtonElement>(
      '[data-hq-task="t-test"] [data-hq-reassign-task]',
    )!,
  );
  const accept = () => document.querySelector<HTMLButtonElement>("[data-hq-task-confirm-accept]")!;
  expect(accept().disabled).toBe(true);

  await userEvent.click(
    document.querySelector<HTMLButtonElement>('[data-hq-reassign-agent="dsh"]')!,
  );
  expect(accept().disabled).toBe(false);
  await userEvent.click(accept());
  expect(reassigned).toEqual([{ taskId: "t-test", agentKey: "dsh" }]);
});

it("renders no task actions when their handlers are absent", async () => {
  await using screen = await renderPane();
  expect(screen.container.querySelector("[data-hq-retry-task]")).toBeNull();
  expect(screen.container.querySelector("[data-hq-escalate-task]")).toBeNull();
  expect(screen.container.querySelector("[data-hq-reassign-task]")).toBeNull();
  expect(screen.container.querySelector("[data-hq-cancel-task]")).toBeNull();
});

it("searches the room log from the archive entry and links hits back to tasks", async () => {
  const picked: string[] = [];
  await using screen = await renderPane({
    tab: "records",
    handlers: { onPickTask: (task) => picked.push(task.id) },
  });
  const container = screen.container;
  expect(container.querySelector("[data-hq-archive-results]")).toBeNull();

  const input = container.querySelector<HTMLInputElement>("[data-hq-archive-search]")!;
  await userEvent.type(input, "retry loop");
  const hits = container.querySelectorAll("[data-hq-archive-hit]");
  expect(hits.length).toBe(2);

  await userEvent.clear(input);
  await userEvent.type(input, "Build");
  expect(container.querySelector('[data-hq-archive-hit="m4"]')).toBeTruthy();
  await userEvent.click(container.querySelector<HTMLButtonElement>("[data-hq-archive-open-task]")!);
  expect(picked).toEqual(["t-build"]);
});

it("reports archive misses instead of staying silent", async () => {
  await using screen = await renderPane({ tab: "records" });
  const input = screen.container.querySelector<HTMLInputElement>("[data-hq-archive-search]")!;
  await userEvent.type(input, "nonexistent topic");
  expect(screen.container.querySelector("[data-hq-archive-empty]")?.textContent).toContain(
    "No matching rows",
  );
  expect(screen.container.querySelectorAll("[data-hq-archive-hit]").length).toBe(0);
});
