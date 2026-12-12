import { ThreadId, type HqMessageSetting, type HqTaskSetting } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { HqAgent } from "../../hq/registry";
import { HqMessageRow } from "./HqMessageRow";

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

/** A row a contact wrote into the room. */
function row(partial: Partial<HqMessageSetting> & Pick<HqMessageSetting, "id">): HqMessageSetting {
  return {
    roomId: "group",
    authorKey: "dsh",
    kind: "text",
    body: "",
    mentions: [],
    createdAt: NOW - 60_000,
    delivery: "sent",
    attention: false,
    ...partial,
  };
}

const tasks: readonly HqTaskSetting[] = [
  {
    id: "t1",
    title: "Ship it",
    roomId: "group",
    status: "running",
    attempt: 2,
    retryOf: "t0",
  },
  {
    id: "t0",
    title: "First try",
    roomId: "group",
    status: "failed",
  },
];

/** Renders one row and returns its wrapper element in the live document. */
async function renderRow(props: Partial<Parameters<typeof HqMessageRow>[0]>): Promise<HTMLElement> {
  const { row } = props;
  if (row === undefined) throw new Error("renderRow requires a row");
  const screen = await render(
    <HqMessageRow
      row={row}
      agents={props.agents ?? []}
      task={props.task}
      tasks={props.tasks}
      reassignCandidates={props.reassignCandidates}
      addCandidates={props.addCandidates}
      replyPreview={props.replyPreview}
      retractable={props.retractable}
      onResend={props.onResend}
      onOpenTask={props.onOpenTask}
      onReply={props.onReply}
      onTaskAction={props.onTaskAction}
      onRetract={props.onRetract}
      onMarkRead={props.onMarkRead}
    />,
    { router: false },
  );
  return screen.container;
}

it("renders a moderator record as a compact system row with its action text", async () => {
  const container = await renderRow({
    row: row({ id: "s1", authorKey: "user", kind: "system", action: "retry", targetKey: "claude" }),
    agents,
    task: undefined,
    tasks: undefined,
    replyPreview: undefined,
    retractable: undefined,
    onResend: undefined,
    onOpenTask: undefined,
    onRetract: undefined,
    onMarkRead: undefined,
  });

  const systemRow = container.querySelector("[data-hq-system-row]");
  expect(systemRow).toBeTruthy();
  // Compact: a system row carries no agent avatar and no name header.
  expect(systemRow?.querySelector("img")).toBeNull();
  // The action and target are the text; the record itself carries no body.
  expect(systemRow?.textContent).toContain("retried");
  expect(systemRow?.textContent).toContain("Claude Code");
});

it("marks an attention system escalation with the needs-you badge", async () => {
  const container = await renderRow({
    row: row({
      id: "s2",
      authorKey: "dsh",
      kind: "system",
      body: "Waiting for your approval",
      attention: true,
    }),
    agents,
    task: undefined,
    tasks: undefined,
    replyPreview: undefined,
    retractable: undefined,
    onResend: undefined,
    onOpenTask: undefined,
    onRetract: undefined,
    onMarkRead: undefined,
  });

  expect(container.querySelector("[data-hq-attention-badge]")).toBeTruthy();
  expect(container.querySelector("[data-hq-system-row]")?.textContent).toContain(
    "Waiting for your approval",
  );
});

it("renders an activity row in a distinct bubble", async () => {
  const container = await renderRow({
    row: row({ id: "a1", authorKey: "claude", kind: "activity", body: "npm test -- --run" }),
    agents,
    task: undefined,
    tasks: undefined,
    replyPreview: undefined,
    retractable: undefined,
    onResend: undefined,
    onOpenTask: undefined,
    onRetract: undefined,
    onMarkRead: undefined,
  });

  const activity = container.querySelector("[data-hq-activity-row]");
  expect(activity).toBeTruthy();
  expect(activity?.textContent).toBe("npm test -- --run");
});

it("renders a task card with retry meta and opens the task from the button", async () => {
  let openedId: string | undefined;
  const container = await renderRow({
    row: row({ id: "m1", authorKey: "claude", kind: "task", body: "Ship it" }),
    agents,
    task: {
      id: "t1",
      status: "running",
      attempt: 2,
      retryOf: "t0",
    },
    tasks,
    replyPreview: undefined,
    retractable: undefined,
    onResend: undefined,
    onOpenTask: () => {
      openedId = "t1";
    },
    onRetract: undefined,
    onMarkRead: undefined,
  });

  const meta = container.querySelector("[data-hq-task-meta]");
  expect(meta).toBeTruthy();
  // Retry chains render as titles, not raw ids.
  expect(meta?.textContent).toContain("Attempt 2");
  expect(meta?.textContent).toContain("Retry of First try");
  const openButton = container.querySelector("[data-hq-open-task]");
  expect(openButton).toBeTruthy();
  await userEvent.click(openButton!);
  expect(openedId).toBe("t1");
});

it("offers in-stream Undo for a retractable moderator record", async () => {
  let retractedId: string | undefined;
  const container = await renderRow({
    row: row({ id: "s3", authorKey: "user", kind: "system", action: "mute", targetKey: "claude" }),
    agents,
    task: undefined,
    tasks: undefined,
    replyPreview: undefined,
    retractable: true,
    onResend: undefined,
    onOpenTask: undefined,
    onRetract: (record) => {
      retractedId = record.id;
    },
    onMarkRead: undefined,
  });

  const undo = container.querySelector("[data-hq-retract]");
  expect(undo).toBeTruthy();
  await userEvent.click(undo!);
  expect(retractedId).toBe("s3");
});

it("highlights an @mention of a contact in a text row", async () => {
  const container = await renderRow({
    row: row({
      id: "m2",
      authorKey: "claude",
      kind: "text",
      body: "ping @user please review",
      mentions: ["user"],
    }),
    agents,
    task: undefined,
    tasks: undefined,
    replyPreview: undefined,
    retractable: undefined,
    onResend: undefined,
    onOpenTask: undefined,
    onRetract: undefined,
    onMarkRead: undefined,
  });

  expect(container.querySelector("[data-hq-mention='user']")?.textContent).toBe("@user");
});
