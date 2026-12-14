import type {
  HqAgentSetting,
  HqReviewFinding,
  HqReviewVerdict,
  HqTaskKind,
  HqTaskSetting,
} from "@t3tools/contracts";

import type { HqRegistryView } from "./registry";

/** Shown for a party whose model family the registry does not record. */
const UNKNOWN_FAMILY = "unknown";

/** Pipeline kind of a task; tasks without a kind are plain implementation tasks. */
export function hqTaskKind(task: HqTaskSetting): HqTaskKind {
  return task.kind ?? "implementation";
}

export interface HqCrossReviewParty {
  name: string;
  family: string;
}

export interface HqCrossReviewCard {
  taskId: string;
  verdict: HqReviewVerdict;
  rounds: number;
  implementer: HqCrossReviewParty;
  reviewer: HqCrossReviewParty | null;
  sameFamily: boolean;
  summary: string;
  findings: readonly HqReviewFinding[];
  /** Review and fix tasks spawned for this task, sorted by round then creation order. */
  linked: readonly HqTaskSetting[];
}

/** Optional model family a registry may record on a contact; absent on older rows. */
function agentFamily(agent: HqAgentSetting): string | undefined {
  return "family" in agent && typeof agent.family === "string" ? agent.family : undefined;
}

function familyOrUnknown(family: string | undefined): string {
  return family === undefined || family.length === 0 ? UNKNOWN_FAMILY : family;
}

function contactName(registry: HqRegistryView, key: string | undefined, fallback: string): string {
  if (key === undefined) return fallback;
  return registry.agents.find((agent) => agent.key === key)?.name ?? key;
}

/**
 * Resolve the implementer and reviewer shown on a consensus card.
 *
 * Families come from `review.families` (implementer first, reviewer second) and fall
 * back to the contacts' own family when the card does not carry one.
 */
function hqCrossReviewParties(
  task: HqTaskSetting,
  registry: HqRegistryView,
): { implementer: HqCrossReviewParty; reviewer: HqCrossReviewParty | null; sameFamily: boolean } {
  const families = task.review?.families ?? [];
  const implementerAgent = registry.agents.find((agent) => agent.key === task.agentKey);
  const reviewer = registry.agents.find((agent) => agent.key === task.review?.reviewerKey);
  const implementer = {
    name:
      task.agentKey === undefined
        ? (task.model ?? task.createdBy ?? UNKNOWN_FAMILY)
        : contactName(registry, task.agentKey, task.model ?? UNKNOWN_FAMILY),
    family: familyOrUnknown(families[0] ?? (implementerAgent && agentFamily(implementerAgent))),
  };
  const reviewerParty =
    reviewer === undefined
      ? null
      : {
          name: reviewer.name.length > 0 ? reviewer.name : reviewer.key,
          family: familyOrUnknown(families[1] ?? agentFamily(reviewer)),
        };
  return {
    implementer,
    reviewer: reviewerParty,
    // Two unknown families are not evidence of a same-family review, so that is not flagged.
    sameFamily:
      reviewerParty !== null &&
      implementer.family !== UNKNOWN_FAMILY &&
      implementer.family === reviewerParty.family,
  };
}

/** Review/fix tasks spawned for an implementation task, ordered by round then creation order. */
function hqCrossReviewLinkedTasks(
  implementationTaskId: string,
  tasks: readonly HqTaskSetting[],
): HqTaskSetting[] {
  return tasks
    .map((task, order) => ({ task, order, round: task.reviewRound ?? 0 }))
    .filter(
      ({ task }) => task.reviewOf === implementationTaskId || task.fixFor === implementationTaskId,
    )
    .sort((a, b) => (a.round === b.round ? a.order - b.order : a.round - b.round))
    .map((entry) => entry.task);
}

/** View model for the consensus card stored on an implementation task, or null when it has none. */
export function hqCrossReviewCard(
  task: HqTaskSetting,
  registry: HqRegistryView,
): HqCrossReviewCard | null {
  const review = task.review;
  if (review === undefined) return null;
  const parties = hqCrossReviewParties(task, registry);
  return {
    taskId: task.id,
    verdict: review.verdict,
    rounds: review.rounds,
    implementer: parties.implementer,
    reviewer: parties.reviewer,
    sameFamily: parties.sameFamily,
    summary: review.summary,
    findings: review.findings,
    linked: hqCrossReviewLinkedTasks(task.id, registry.tasks),
  };
}
