import { describe, expect, it } from "vite-plus/test";

import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts";

import { hqRegistryToEditable, resolveHqRegistry } from "../../hq/registry";
import {
  hqCodingThreadInboxItems,
  hqCodingThreadSources,
  type HqCodingThreadSource,
} from "./HqInboxCodingThreads";

const approval = (requestId: string, detail: string, createdAt: string): ThreadPendingApproval => ({
  requestId: RuntimeRequestId.make(requestId),
  requestKind: "command",
  createdAt,
  detail,
  responseCapability: "live",
});

const userInput = (
  requestId: string,
  question: string,
  createdAt: string,
): ThreadPendingUserInput => ({
  requestId: RuntimeRequestId.make(requestId),
  createdAt,
  responseCapability: "live",
  dismissible: false,
  questions: [
    {
      id: `q-${requestId}`,
      header: "Decision",
      question,
      options: [
        { label: "Yes", description: "Go ahead" },
        { label: "No", description: "Stop" },
      ],
      multiSelect: false,
    },
  ],
});

const pending = (
  approvals: PendingThreadRequests["approvals"] = [],
  userInputs: PendingThreadRequests["userInputs"] = [],
): PendingThreadRequests => ({ approvals, userInputs });

describe("hqCodingThreadInboxItems", () => {
  it("dedupes by (threadId, requestId) and collapses approvals/questions per room", () => {
    const sources: HqCodingThreadSource[] = [
      { environmentId: "env-primary", threadId: "thr-room", roomId: "group" },
      { environmentId: "env-seat", threadId: "thr-seat", roomId: "group" },
      { environmentId: "env-primary", threadId: "thr-task", roomId: "group", taskId: "task-1" },
    ];
    const items = hqCodingThreadInboxItems(sources, {
      "thr-room": pending(
        [approval("a1", "run npm test", "2026-12-14T06:00:00.000Z")],
        [userInput("q1", "Ship it?", "2026-12-14T06:01:00.000Z")],
      ),
      "thr-seat": pending([approval("a1", "run npm test", "2026-12-14T06:00:00.000Z")]),
      "thr-task": pending(
        [approval("a2", "delete temp dir", "2026-12-14T06:02:00.000Z")],
        [userInput("q2", "Which model?", "2026-12-14T06:03:00.000Z")],
      ),
    });
    expect(items.map((item) => item.id)).toEqual([
      "coding-approval:group",
      "coding-question:group",
    ]);
    expect(items[0]?.count).toBe(2);
    expect(items[0]?.targets).toHaveLength(2);
    expect(items[0]?.previews).toEqual(["delete temp dir", "run npm test"]);
    expect(items[1]?.count).toBe(2);
    expect(items[1]?.previews).toEqual(["Which model?", "Ship it?"]);
  });

  it("groups unassigned thread requests by taskId when no room is known", () => {
    const sources: HqCodingThreadSource[] = [
      { environmentId: "env-primary", threadId: "thr-1", taskId: "task-9" },
    ];
    const items = hqCodingThreadInboxItems(sources, {
      "thr-1": pending([approval("a1", "write file", "2026-12-14T06:00:00.000Z")]),
    });
    expect(items.map((item) => item.id)).toEqual(["coding-approval:task-9"]);
    expect(items[0]?.roomId).toBe("task-9");
    expect(items[0]?.targets).toEqual([
      { environmentId: "env-primary", threadId: "thr-1", requestId: "a1" },
    ]);
  });

  it("skips tasks already surfaced as HQ approvals or failures", () => {
    const base = hqRegistryToEditable(null);
    const view = resolveHqRegistry({
      ...base,
      tasks: [
        {
          id: "task-proposed",
          title: "Proposed",
          roomId: "group",
          status: "proposed",
          providerRef: "thr-proposed",
        },
        {
          id: "task-waiting",
          title: "Waiting approval",
          roomId: "group",
          status: "waiting_approval",
          providerRef: "thr-waiting",
        },
        {
          id: "task-failed",
          title: "Failed",
          roomId: "group",
          status: "failed",
          providerRef: "thr-failed",
        },
        {
          id: "task-running",
          title: "Running",
          roomId: "group",
          status: "running",
          providerRef: "thr-running",
        },
      ],
    });
    const sources = hqCodingThreadSources(view, "env-primary");
    const threadIds = sources.map((source) => source.threadId);
    expect(threadIds).not.toContain("thr-proposed");
    expect(threadIds).not.toContain("thr-waiting");
    expect(threadIds).not.toContain("thr-failed");
    expect(threadIds).toContain("thr-running");
  });
});
