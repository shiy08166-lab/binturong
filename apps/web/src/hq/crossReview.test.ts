import { describe, expect, it } from "vite-plus/test";

import {
  hqRegistryAddAgent,
  type HqRegistry,
  type HqTaskReview,
  type HqTaskSetting,
} from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";

import { hqCrossReviewCard, hqTaskKind } from "./crossReview";
import { hqRegistryToEditable, resolveHqRegistry, type HqRegistryView } from "./registry";

function task(
  partial: Pick<HqTaskSetting, "id" | "title"> & Partial<HqTaskSetting>,
): HqTaskSetting {
  return { roomId: "group", status: "done", ...partial };
}

function review(partial: Partial<HqTaskReview> = {}): HqTaskReview {
  return {
    verdict: "approve",
    rounds: 1,
    reviewerKey: "claude",
    families: ["zhipu", "anthropic"],
    summary: "Looks good.",
    findings: [],
    taskIds: ["r1"],
    updatedAt: 1,
    ...partial,
  };
}

/** The same review with its reviewer left out, as a skipped review is stored. */
function hqReviewWithoutReviewer(partial: Partial<HqTaskReview>): HqTaskReview {
  const { reviewerKey: _reviewerKey, ...rest } = review(partial);
  void _reviewerKey;
  return rest;
}

function view(tasks: readonly HqTaskSetting[]): HqRegistryView {
  let registry: HqRegistry = hqRegistryToEditable(null);
  registry = hqRegistryAddAgent(registry, {
    key: "glm",
    name: "GLM",
    shortName: "GLM",
    seatThreadId: ThreadId.make("hq:seat-glm"),
    model: "glm-5",
    color: "#000000",
  });
  registry = hqRegistryAddAgent(registry, {
    key: "claude",
    name: "Claude Code",
    shortName: "Claude",
    seatThreadId: ThreadId.make("hq:seat-claude"),
    model: "claude-opus",
    color: "#ffffff",
  });
  return resolveHqRegistry({ ...registry, tasks: [...tasks] });
}

const tasks = [
  task({
    id: "a",
    title: "A",
    agentKey: "glm",
    review: review({
      findings: [{ severity: "major", title: "Leak", detail: "Handle is never closed" }],
    }),
  }),
  task({ id: "f1", title: "Fix A", kind: "fix", fixFor: "a", reviewRound: 1 }),
  task({ id: "r1", title: "Review A", kind: "review", reviewOf: "a", reviewRound: 1 }),
  task({ id: "r2", title: "Review A again", kind: "review", reviewOf: "a", reviewRound: 2 }),
  task({ id: "other", title: "Other" }),
];

describe("hqTaskKind", () => {
  it("defaults to implementation", () => {
    expect(hqTaskKind(tasks[4]!)).toBe("implementation");
    expect(hqTaskKind(tasks[2]!)).toBe("review");
    expect(hqTaskKind(tasks[1]!)).toBe("fix");
  });
});

describe("hqCrossReviewCard", () => {
  it("is null without a review", () => {
    expect(hqCrossReviewCard(tasks[4]!, view(tasks))).toBeNull();
  });

  it("carries verdict, rounds, summary, findings and the two parties", () => {
    const card = hqCrossReviewCard(tasks[0]!, view(tasks));
    expect(card?.verdict).toBe("approve");
    expect(card?.rounds).toBe(1);
    expect(card?.summary).toBe("Looks good.");
    expect(card?.findings).toEqual([
      { severity: "major", title: "Leak", detail: "Handle is never closed" },
    ]);
    // Families come from the card, implementer first; parties are named after their contacts.
    expect(card?.implementer).toEqual({ name: "GLM", family: "zhipu" });
    expect(card?.reviewer).toEqual({ name: "Claude Code", family: "anthropic" });
    expect(card?.sameFamily).toBe(false);
  });

  it("flags a same-family review", () => {
    const card = hqCrossReviewCard(
      task({
        id: "s",
        title: "S",
        agentKey: "glm",
        review: review({ families: ["anthropic", "anthropic"] }),
      }),
      view(tasks),
    );
    expect(card?.sameFamily).toBe(true);
  });

  it("does not call two unknown families a same-family review", () => {
    const card = hqCrossReviewCard(
      task({
        id: "u",
        title: "U",
        agentKey: "glm",
        review: review({ families: ["unknown", "unknown"] }),
      }),
      view(tasks),
    );
    expect(card?.sameFamily).toBe(false);
  });

  it("has no reviewer when none was arranged and falls back to unknown families", () => {
    const card = hqCrossReviewCard(
      task({
        id: "n",
        title: "N",
        agentKey: "claude",
        review: hqReviewWithoutReviewer({ verdict: "skipped", families: [] }),
      }),
      view(tasks),
    );
    expect(card?.verdict).toBe("skipped");
    expect(card?.reviewer).toBeNull();
    expect(card?.sameFamily).toBe(false);
    // No model on the task: the contact's name stands in, and no family anywhere means unknown.
    expect(card?.implementer).toEqual({ name: "Claude Code", family: "unknown" });
  });

  it("links the review and fix tasks by round, then by creation order", () => {
    expect(hqCrossReviewCard(tasks[0]!, view(tasks))?.linked.map((linked) => linked.id)).toEqual([
      "f1",
      "r1",
      "r2",
    ]);
    const lone = hqCrossReviewCard(
      task({ id: "lone", title: "Lone", review: review() }),
      view(tasks),
    );
    expect(lone?.linked).toEqual([]);
  });
});
