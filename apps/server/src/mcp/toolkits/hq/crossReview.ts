import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  HQ_MODEL_FAMILY_UNKNOWN,
  hqModelFamily,
  hqRegistrySetTaskStatus,
  hqRegistryUpsertTask,
  hqRoomCrossReviewEnabled,
  hqRoomRole,
  type HqAgentSetting,
  type HqMessageSetting,
  type HqRegistry,
  type HqReviewFinding,
  type HqReviewStopReason,
  type HqReviewVerdict,
  type HqRoomSetting,
  type HqTaskReview,
  type HqTaskSetting,
} from "@t3tools/contracts";

/**
 * Cross-review pipeline (t31), pure planning: a finished task in a group room gets a read-only
 * review from a contact of another model family, the implementer fixes what the review asks for,
 * and at most HQ_CROSS_REVIEW_MAX_ROUNDS reviews run. Steps are ordinary tasks linked by `reviewOf`
 * / `fixFor` and the consensus card (`task.review`) lists the folded ones, so all state is derived.
 */

/** Reviews a pipeline runs at most; the last review that asks for changes ends it unresolved. */
export const HQ_CROSS_REVIEW_MAX_ROUNDS = 2;

const IN_FLIGHT_STATUSES: ReadonlyArray<HqTaskSetting["status"]> = [
  "approved",
  "running",
  "waiting_approval",
  "blocked",
];
/** Verdicts a pipeline is still open on: a review is under way, or the implementer is fixing. */
const OPEN_VERDICTS: ReadonlyArray<HqReviewVerdict> = ["pending", "request_changes"];

type GroupRoom = Extract<HqRoomSetting, { kind: "group" }>;
type StepKind = "review" | "fix";

const isImplementation = (task: HqTaskSetting): boolean =>
  task.kind === undefined || task.kind === "implementation";

/** The review and fix steps of one implementation task, oldest round first. */
const stepsOf = (registry: HqRegistry, taskId: string): ReadonlyArray<HqTaskSetting> =>
  registry.tasks
    .filter(
      (task) =>
        (task.kind === "review" && task.reviewOf === taskId) ||
        (task.kind === "fix" && task.fixFor === taskId),
    )
    .sort((left, right) => (left.reviewRound ?? 0) - (right.reviewRound ?? 0));

const latest = (steps: ReadonlyArray<HqTaskSetting>, kind: StepKind): HqTaskSetting | undefined =>
  steps.findLast((step) => step.kind === kind);

const isFolded = (task: HqTaskSetting, step: HqTaskSetting): boolean =>
  (task.review?.taskIds ?? []).includes(step.id);

/** The family an implementation task ran on: the model its dispatch recorded, else its contact's. */
export const hqCrossReviewImplementerFamily = (registry: HqRegistry, task: HqTaskSetting): string =>
  hqModelFamily(
    task.model ?? registry.agents.find((agent) => agent.key === task.agentKey)?.model ?? "",
  );

/** Whether the card compares two known, different families. */
export const hqCrossReviewIsCrossFamily = (card: HqTaskReview): boolean => {
  const [implementer, reviewer] = card.families ?? [];
  return (
    implementer !== undefined &&
    reviewer !== undefined &&
    implementer !== HQ_MODEL_FAMILY_UNKNOWN &&
    reviewer !== HQ_MODEL_FAMILY_UNKNOWN &&
    implementer !== reviewer
  );
};

export type HqCrossReviewPick =
  | {
      readonly ok: true;
      readonly reviewer: HqAgentSetting;
      readonly family: string;
      /** False when either side's family is unknown, or when both are the same. */
      readonly crossFamily: boolean;
    }
  | { readonly ok: false; readonly reason: "no_other_member" };

/**
 * The reviewer for one implementation task: an admitted owner or member of the room other than the
 * implementer. A contact that has not reviewed this task before wins; then another known family, an
 * unknown family, the implementer's own family, then registry order. An unknown family never refuses,
 * and when everyone else has already reviewed a previous reviewer takes the round again.
 */
export const hqPickCrossReviewReviewer = (input: {
  readonly registry: HqRegistry;
  readonly room: GroupRoom;
  readonly task: HqTaskSetting;
  readonly implementerFamily: string;
  readonly previousReviewerKeys: ReadonlyArray<string>;
}): HqCrossReviewPick => {
  const tier = (family: string): number =>
    family === HQ_MODEL_FAMILY_UNKNOWN ? 1 : family === input.implementerFamily ? 2 : 0;
  const ranked = input.registry.agents
    .filter((agent) => agent.key !== input.task.agentKey && agent.admission !== "pending")
    .filter((agent) => {
      const role = hqRoomRole(input.room, agent.key);
      return role === "owner" || role === "member";
    })
    .map((agent, index) => {
      const family = hqModelFamily(agent.model);
      return {
        agent,
        index,
        family,
        tier: tier(family),
        reviewed: input.previousReviewerKeys.includes(agent.key),
      };
    })
    .sort(
      (left, right) =>
        Number(left.reviewed) - Number(right.reviewed) ||
        left.tier - right.tier ||
        left.index - right.index,
    );
  const best = ranked[0];
  if (best === undefined) return { ok: false, reason: "no_other_member" };
  const unknown =
    best.family === HQ_MODEL_FAMILY_UNKNOWN || input.implementerFamily === HQ_MODEL_FAMILY_UNKNOWN;
  return { ok: true, reviewer: best.agent, family: best.family, crossFamily: !unknown };
};

export type HqCrossReviewItem =
  | {
      readonly type: "schedule";
      readonly task: HqTaskSetting;
      readonly room: GroupRoom;
      /** Round to run; above the budget only when `skip` is "rounds_exhausted". */
      readonly round: number;
      /** Why no review can be scheduled, when the pipeline has to close instead. */
      readonly skip: Extract<
        HqReviewStopReason,
        "no_other_member" | "no_branch" | "rounds_exhausted"
      > | null;
      readonly pick: HqCrossReviewPick | null;
    }
  | {
      readonly type: "verdict";
      readonly task: HqTaskSetting;
      readonly room: GroupRoom;
      readonly reviewTask: HqTaskSetting;
    }
  | {
      readonly type: "failed";
      readonly task: HqTaskSetting;
      readonly room: GroupRoom;
      readonly step: HqTaskSetting;
      readonly reason: Extract<
        HqReviewStopReason,
        "review_failed" | "review_cancelled" | "fix_failed" | "fix_cancelled"
      >;
    }
  | {
      /** A step was created but never dispatched (the server stopped in between). */
      readonly type: "resume";
      readonly task: HqTaskSetting;
      readonly room: GroupRoom;
      readonly step: HqTaskSetting;
    };

/**
 * What the next sweep owes every open pipeline, in registry order. `since` is the reactor's
 * start time: a task that finished before it belongs to an earlier session and is left alone,
 * without a card, so turning the feature on does not review a room's history.
 */
export const hqCrossReviewItems = (
  registry: HqRegistry,
  since: number,
): ReadonlyArray<HqCrossReviewItem> => {
  const items: Array<HqCrossReviewItem> = [];
  for (const task of registry.tasks) {
    if (!isImplementation(task) || task.status !== "done") continue;
    if (task.review !== undefined && !OPEN_VERDICTS.includes(task.review.verdict)) continue;
    const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
    if (room === undefined || room.kind !== "group" || !hqRoomCrossReviewEnabled(room)) continue;
    const steps = stepsOf(registry, task.id);
    if (steps.some((step) => IN_FLIGHT_STATUSES.includes(step.status))) continue;

    const undispatched = steps.find(
      (step) => step.status === "proposed" && step.providerRef === undefined,
    );
    if (undispatched !== undefined) {
      items.push({ type: "resume", task, room, step: undispatched });
      continue;
    }

    // A step that failed or was cancelled before its result was folded ends the pipeline; a
    // finished review that is not folded yet is a verdict waiting to be read, not a stop.
    const stopped = steps.find(
      (step) => (step.status === "failed" || step.status === "cancelled") && !isFolded(task, step),
    );
    if (stopped !== undefined) {
      const reason =
        stopped.kind === "review"
          ? stopped.status === "failed"
            ? "review_failed"
            : "review_cancelled"
          : stopped.status === "failed"
            ? "fix_failed"
            : "fix_cancelled";
      items.push({ type: "failed", task, room, step: stopped, reason });
      continue;
    }

    const lastReview = latest(steps, "review");
    if (lastReview !== undefined && !isFolded(task, lastReview)) {
      if (lastReview.status === "done") {
        items.push({ type: "verdict", task, room, reviewTask: lastReview });
      }
      continue;
    }

    const lastFix = latest(steps, "fix");
    const round = lastFix?.status === "done" ? (lastFix.reviewRound ?? 0) + 1 : 1;
    if (round > HQ_CROSS_REVIEW_MAX_ROUNDS) {
      items.push({ type: "schedule", task, room, round, skip: "rounds_exhausted", pick: null });
      continue;
    }
    if (lastReview === undefined) {
      // The first review is gated on freshness and on work that can be located.
      if (task.statusAt === undefined || task.statusAt < since) continue;
      if (!task.branch) {
        items.push({ type: "schedule", task, room, round, skip: "no_branch", pick: null });
        continue;
      }
    }
    const pick = hqPickCrossReviewReviewer({
      registry,
      room,
      task,
      implementerFamily: hqCrossReviewImplementerFamily(registry, task),
      previousReviewerKeys: steps
        .filter((step) => step.kind === "review")
        .map((step) => step.agentKey)
        .filter((key): key is string => key !== undefined),
    });
    items.push({ type: "schedule", task, room, round, skip: pick.ok ? null : pick.reason, pick });
  }
  return items;
};

/** Id of a pipeline step; fixed so a replayed sweep finds the step it already created. */
export const hqCrossReviewStepId = (taskId: string, kind: StepKind, round: number): string =>
  `${taskId}:${kind}:${round}`;

/**
 * The branch a step of this pipeline starts from: the branch of the newest finished fix (a fix
 * commits on top of the work it was given; a review only reads, so its own worktree branch adds
 * nothing), else the implementation's own branch. Without this the second round would review the
 * work as it was before the fix.
 */
export const hqCrossReviewBaseBranch = (
  registry: HqRegistry,
  task: HqTaskSetting,
): string | undefined => {
  const newestFix = stepsOf(registry, task.id).findLast(
    (step) => step.kind === "fix" && step.status === "done" && step.branch !== undefined,
  );
  return newestFix?.branch ?? task.branch;
};

const systemRow = (
  id: string,
  roomId: string,
  body: string,
  now: number,
  attention: boolean,
): HqMessageSetting => ({
  id,
  roomId,
  authorKey: "system",
  kind: "system",
  body,
  mentions: [],
  createdAt: now,
  delivery: "sent",
  attention,
  ...(attention ? { action: "escalate" as const } : {}),
});

/** Row id and attention for a stop; the three attention-bearing variants feed the inbox. */
const stopRow = (
  reason: HqReviewStopReason,
  key: string,
): { readonly id: string; readonly attention: boolean } => {
  const prefix = (word: string): string => `${HQ_CROSS_REVIEW_ROW_PREFIX}${word}:${key}`;
  switch (reason) {
    case "rounds_exhausted":
    case "no_implementer":
      return { id: prefix("unresolved"), attention: true };
    case "verdict_unreadable":
      return { id: prefix("unclear"), attention: true };
    case "fix_failed":
    case "fix_cancelled":
    case "fix_refused":
      return { id: prefix("fix-stopped"), attention: true };
    default:
      return { id: prefix("skipped"), attention: false };
  }
};

const findingCounts = (findings: ReadonlyArray<HqReviewFinding>): string => {
  const count = (severity: HqReviewFinding["severity"]): number =>
    findings.filter((finding) => finding.severity === severity).length;
  return `${findings.length} finding${findings.length === 1 ? "" : "s"}: ${count("blocker")} blocker, ${count("major")} major, ${count("minor")} minor`;
};

const findingLines = (findings: ReadonlyArray<HqReviewFinding>): string =>
  findings.length === 0
    ? "Findings: none"
    : `Findings:\n${findings
        .map(
          (finding) =>
            `- [${finding.severity}] ${finding.title}: ${finding.detail}` +
            (finding.evidence ? ` (${finding.evidence})` : ""),
        )
        .join("\n")}`;

/** Why a pipeline stopped without an approval; the room log keeps the full sentence. */
const stopSentence = (
  reason: HqReviewStopReason,
  task: HqTaskSetting,
  detail: string | undefined,
): string => {
  const title = `"${task.title}"`;
  const suffix = detail ? ` (${detail})` : "";
  switch (reason) {
    case "no_other_member":
      return `Cross-review skipped for ${title}: nobody else is admitted to the room, so there is no reviewer.`;
    case "reviewer_unavailable":
      return `Cross-review skipped for ${title}: the reviewer has no dispatchable provider or model right now${suffix}.`;
    case "no_branch":
      return `Cross-review skipped for ${title}: the work is not on a branch, so there is nothing to review.`;
    case "review_failed":
      return `Cross-review of ${title}: the review run failed; no verdict.`;
    case "review_cancelled":
      return `Cross-review of ${title}: the review was cancelled; no verdict.`;
    case "review_refused":
      return `Cross-review of ${title}: the review could not be dispatched${suffix}.`;
    case "verdict_unreadable":
      return `Cross-review of ${title}: the review finished, but its verdict could not be read from the review thread. Open it and decide.`;
    case "rounds_exhausted":
      return `Cross-review of ${title}: every round asked for changes until the review budget (${HQ_CROSS_REVIEW_MAX_ROUNDS} rounds) ran out. A human decision is needed.`;
    case "no_implementer":
      return `Cross-review of ${title}: the review asks for changes, but the task has no implementer to fix them.`;
    case "fix_failed":
      return `Cross-review of ${title}: the fix run failed; the task is not settled.`;
    case "fix_cancelled":
      return `Cross-review of ${title}: the fix was cancelled; the task is not settled.`;
    case "fix_refused":
      return `Cross-review of ${title}: the fix could not be dispatched${suffix}.`;
  }
};

/** What earlier rounds left on the card; who reviewed and why it stopped are set per edit. */
const carried = (card: HqTaskReview | undefined): Omit<HqTaskReview, "updatedAt"> => ({
  verdict: card?.verdict ?? "pending",
  rounds: card?.rounds ?? 0,
  summary: card?.summary ?? "",
  findings: card?.findings ?? [],
  taskIds: card?.taskIds ?? [],
  ...(card?.reviewerKey !== undefined ? { reviewerKey: card.reviewerKey } : {}),
  ...(card?.families !== undefined ? { families: card.families } : {}),
});

const fold = (card: Pick<HqTaskReview, "taskIds">, stepId: string): ReadonlyArray<string> =>
  card.taskIds.includes(stepId) ? card.taskIds : [...card.taskIds, stepId];

const withCard = (registry: HqRegistry, task: HqTaskSetting, card: HqTaskReview): HqRegistry =>
  hqRegistryUpsertTask(registry, { ...task, review: card });

/** The reviewer's family as actually run: the step's recorded model, else its contact's. */
const reviewerFamilyOf = (registry: HqRegistry, step: HqTaskSetting): string =>
  hqModelFamily(
    step.model ?? registry.agents.find((agent) => agent.key === step.agentKey)?.model ?? "",
  );

export type HqCrossReviewPlan =
  | {
      /** A step to dispatch once the write is durable. */
      readonly type: "dispatch";
      readonly step: HqTaskSetting;
      readonly row: HqMessageSetting;
    }
  | {
      /** Nothing to dispatch; the row records what the card now says. */
      readonly type: "settle";
      readonly row: HqMessageSetting;
    };

export type HqCrossReviewEdits = {
  readonly registry: HqRegistry;
  readonly plan: HqCrossReviewPlan;
};

/**
 * The edits for a `schedule` item: create the review step (the caller dispatches it after the
 * write; a later sweep resumes it if that never happened), or close the card when no review can
 * be arranged. `unavailable` is the dispatch resolution message when the reviewer has no target.
 */
export const hqPlanCrossReviewStep = (input: {
  readonly registry: HqRegistry;
  readonly task: HqTaskSetting;
  readonly item: Extract<HqCrossReviewItem, { type: "schedule" }>;
  readonly unavailable?: string;
  readonly now: number;
}): HqCrossReviewEdits => {
  const { registry, task, item, now } = input;
  const close =
    item.skip !== null || input.unavailable !== undefined || item.pick === null || !item.pick.ok;
  if (close) {
    const reason: HqReviewStopReason =
      input.unavailable !== undefined ? "reviewer_unavailable" : (item.skip ?? "no_other_member");
    const where = stopRow(reason, task.id);
    return {
      registry: withCard(registry, task, {
        ...carried(task.review),
        verdict: reason === "rounds_exhausted" ? "unresolved" : "skipped",
        reason,
        summary: input.unavailable ?? "",
        updatedAt: now,
      }),
      plan: {
        type: "settle",
        row: systemRow(
          where.id,
          task.roomId,
          stopSentence(reason, task, input.unavailable),
          now,
          where.attention,
        ),
      },
    };
  }
  const pick = item.pick;
  const step: HqTaskSetting = {
    id: hqCrossReviewStepId(task.id, "review", item.round),
    title: `Cross-review round ${item.round}: ${task.title}`,
    roomId: task.roomId,
    agentKey: pick.reviewer.key,
    status: "proposed",
    createdBy: "system",
    dispatchOrigin: "system",
    dependsOn: [task.id],
    kind: "review",
    reviewOf: task.id,
    reviewRound: item.round,
    statusAt: now,
  };
  return {
    registry: withCard(hqRegistryUpsertTask(registry, step), task, {
      ...carried(task.review),
      verdict: "pending",
      reviewerKey: pick.reviewer.key,
      families: [hqCrossReviewImplementerFamily(registry, task), pick.family],
      summary: `Round ${item.round}: ${pick.reviewer.name} is reviewing.`,
      updatedAt: now,
    }),
    plan: {
      type: "dispatch",
      step,
      row: systemRow(
        `${HQ_CROSS_REVIEW_ROW_PREFIX}scheduled:${step.id}`,
        task.roomId,
        `Cross-review round ${item.round} scheduled: "${task.title}" will be reviewed by ` +
          `${pick.reviewer.name} (${pick.family}, ${pick.crossFamily ? "another model family" : "same model family as the implementer"}).`,
        now,
        false,
      ),
    },
  };
};

const APPROVE_WORDS: ReadonlySet<string> = new Set([
  "approve",
  "approved",
  "accept",
  "accepted",
  "lgtm",
  "pass",
  "passed",
]);
const CHANGE_WORDS: ReadonlySet<string> = new Set([
  "request_changes",
  "request_change",
  "requestchanges",
  "changes_requested",
  "reject",
  "rejected",
  "needs_work",
  "needswork",
]);
const SEVERITIES: ReadonlySet<string> = new Set(["blocker", "major", "minor"]);

const normalizeVerdict = (value: unknown): "approve" | "request_changes" | null => {
  if (typeof value !== "string") return null;
  const word = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (APPROVE_WORDS.has(word)) return "approve";
  if (CHANGE_WORDS.has(word)) return "request_changes";
  return null;
};

const clampText = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const parseFindings = (value: unknown): ReadonlyArray<HqReviewFinding> => {
  if (!Array.isArray(value)) return [];
  const findings: Array<HqReviewFinding> = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const title = clampText(record.title, 200);
    if (title === "") continue;
    const evidence = clampText(record.evidence, 500);
    findings.push({
      severity:
        typeof record.severity === "string" && SEVERITIES.has(record.severity)
          ? (record.severity as HqReviewFinding["severity"])
          : "major",
      title,
      detail: clampText(record.detail, 2000),
      ...(evidence === "" ? {} : { evidence }),
    });
  }
  return findings;
};

/** Every outermost balanced JSON object in a text, braces inside strings skipped. */
const jsonObjectCandidates = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) found.push(text.slice(start, index + 1));
    }
  }
  return found;
};

export type HqCrossReviewVerdictParse = {
  readonly verdict: "approve" | "request_changes" | "unclear";
  readonly summary: string;
  readonly findings: ReadonlyArray<HqReviewFinding>;
};

/**
 * The reviewer's verdict: the last JSON object in its final message that carries a `verdict`
 * (the review prompt asks for a ```hq-review block), else a `HQ-REVIEW VERDICT:` line, else
 * "unclear". Never throws: a review that cannot be read is reported, not guessed.
 */
export const hqParseCrossReviewVerdict = (text: string): HqCrossReviewVerdictParse => {
  const unclear: HqCrossReviewVerdictParse = {
    verdict: "unclear",
    summary: text.trim().slice(0, 500),
    findings: [],
  };
  const parsed: Array<HqCrossReviewVerdictParse> = [];
  for (const raw of jsonObjectCandidates(text)) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof json !== "object" || json === null) continue;
    const record = json as Record<string, unknown>;
    const verdict = normalizeVerdict(record.verdict);
    if (verdict === null) continue;
    parsed.push({
      verdict,
      summary: clampText(record.summary, 2000),
      findings: parseFindings(record.findings),
    });
  }
  const last = parsed.at(-1);
  if (last !== undefined) return last;
  const line = text.match(/HQ-REVIEW VERDICT:\s*([a-z_\-\s]+)/i);
  const verdict = normalizeVerdict(line?.[1]);
  if (verdict !== null) return { verdict, summary: unclear.summary, findings: [] };
  return unclear;
};

/**
 * The edits for a finished review: fold its verdict into the card, record the consensus row,
 * and hand the findings back to the implementer as a fix step unless the budget is used up, the
 * task has no implementer, or the implementer cannot be dispatched (`fixUnavailable`).
 */
export const hqApplyCrossReviewVerdict = (input: {
  readonly registry: HqRegistry;
  readonly task: HqTaskSetting;
  readonly reviewTask: HqTaskSetting;
  readonly parsed: HqCrossReviewVerdictParse;
  /** Why the implementer has no dispatch target; closes the card instead of creating a fix. */
  readonly fixUnavailable?: string;
  readonly now: number;
}): HqCrossReviewEdits => {
  const { registry, task, reviewTask, parsed, now } = input;
  const round = reviewTask.reviewRound ?? 1;
  const base = carried(task.review);
  const reviewer = registry.agents.find((agent) => agent.key === reviewTask.agentKey);
  const implementer = registry.agents.find((agent) => agent.key === task.agentKey);
  const families = [
    hqCrossReviewImplementerFamily(registry, task),
    reviewerFamilyOf(registry, reviewTask),
  ];
  const reviewed: HqTaskReview = {
    ...base,
    rounds: Math.max(base.rounds, round),
    ...(reviewTask.agentKey !== undefined ? { reviewerKey: reviewTask.agentKey } : {}),
    families,
    taskIds: fold(base, reviewTask.id),
    updatedAt: now,
  };
  const reviewerName = reviewer?.name ?? reviewTask.agentKey ?? "reviewer";
  const stopWith = (
    verdict: "unresolved",
    reason: HqReviewStopReason,
    detail?: string,
  ): HqCrossReviewEdits => {
    const where = stopRow(reason, task.id);
    return {
      registry: withCard(registry, task, {
        ...reviewed,
        verdict,
        reason,
        summary: parsed.summary,
        findings: parsed.findings,
      }),
      plan: {
        type: "settle",
        row: systemRow(
          where.id,
          task.roomId,
          stopSentence(reason, task, detail),
          now,
          where.attention,
        ),
      },
    };
  };

  if (parsed.verdict === "approve") {
    return {
      registry: withCard(registry, task, {
        ...reviewed,
        verdict: "approve",
        summary: parsed.summary,
        findings: parsed.findings,
      }),
      plan: {
        type: "settle",
        row: systemRow(
          `${HQ_CROSS_REVIEW_ROW_PREFIX}approved:${task.id}`,
          task.roomId,
          `Consensus card: "${task.title}"\n` +
            `Implementer: ${implementer?.name ?? task.agentKey ?? "the room"} (${families[0]})\n` +
            `Reviewer: ${reviewerName} (${families[1]}), round ${round}\n` +
            `Verdict: approve\n${parsed.summary}\n${findingLines(parsed.findings)}`,
          now,
          false,
        ),
      },
    };
  }
  if (parsed.verdict === "unclear") return stopWith("unresolved", "verdict_unreadable");
  if (round >= HQ_CROSS_REVIEW_MAX_ROUNDS) return stopWith("unresolved", "rounds_exhausted");
  if (task.agentKey === undefined || implementer === undefined) {
    return stopWith("unresolved", "no_implementer");
  }
  if (input.fixUnavailable !== undefined) {
    return stopWith("unresolved", "fix_refused", input.fixUnavailable);
  }
  const fix: HqTaskSetting = {
    id: hqCrossReviewStepId(task.id, "fix", round),
    title: `Fix after cross-review round ${round}: ${task.title}`,
    roomId: task.roomId,
    agentKey: task.agentKey,
    status: "proposed",
    createdBy: "system",
    dispatchOrigin: "system",
    dependsOn: [task.id],
    kind: "fix",
    fixFor: task.id,
    reviewRound: round,
    statusAt: now,
  };
  return {
    registry: withCard(hqRegistryUpsertTask(registry, fix), task, {
      ...reviewed,
      verdict: "request_changes",
      summary: parsed.summary,
      findings: parsed.findings,
    }),
    plan: {
      type: "dispatch",
      step: fix,
      row: systemRow(
        `${HQ_CROSS_REVIEW_ROW_PREFIX}fix:${fix.id}`,
        task.roomId,
        `Cross-review round ${round}: ${reviewerName} asks for changes on "${task.title}" ` +
          `(${findingCounts(parsed.findings)}). Fix task created for ${implementer?.name ?? task.agentKey}.`,
        now,
        false,
      ),
    },
  };
};

/** The edits for a step that stopped without a result: a review closes the card as skipped, a fix as unresolved. */
export const hqCloseCrossReviewStep = (input: {
  readonly registry: HqRegistry;
  readonly task: HqTaskSetting;
  readonly item: Extract<HqCrossReviewItem, { type: "failed" }>;
  readonly now: number;
}): HqCrossReviewEdits => {
  const { registry, task, item, now } = input;
  const base = carried(task.review);
  const where = stopRow(item.reason, task.id);
  const reviewStopped = item.reason === "review_failed" || item.reason === "review_cancelled";
  return {
    registry: withCard(registry, task, {
      ...base,
      ...(reviewStopped
        ? {
            ...(item.step.agentKey !== undefined ? { reviewerKey: item.step.agentKey } : {}),
            families: [
              hqCrossReviewImplementerFamily(registry, task),
              reviewerFamilyOf(registry, item.step),
            ],
          }
        : {}),
      verdict: reviewStopped ? "skipped" : "unresolved",
      reason: item.reason,
      taskIds: fold(base, item.step.id),
      updatedAt: now,
    }),
    plan: {
      type: "settle",
      row: systemRow(
        where.id,
        task.roomId,
        stopSentence(item.reason, task, undefined),
        now,
        where.attention,
      ),
    },
  };
};

/**
 * The edits for a step whose dispatch was refused, or that must be taken back: the step is
 * cancelled and the card closes with the matching reason.
 */
export const hqRefuseCrossReviewStep = (input: {
  readonly registry: HqRegistry;
  readonly task: HqTaskSetting;
  readonly step: HqTaskSetting;
  readonly reason: "review_refused" | "fix_refused";
  readonly detail?: string;
  readonly now: number;
}): HqCrossReviewEdits => {
  const { registry, task, step, now } = input;
  const base = carried(task.review);
  const where = stopRow(input.reason, task.id);
  const reviewRefused = input.reason === "review_refused";
  return {
    registry: withCard(hqRegistrySetTaskStatus(registry, step.id, "cancelled", { at: now }), task, {
      ...base,
      verdict: reviewRefused ? "skipped" : "unresolved",
      reason: input.reason,
      taskIds: fold(base, step.id),
      updatedAt: now,
    }),
    plan: {
      type: "settle",
      row: systemRow(
        where.id,
        task.roomId,
        stopSentence(input.reason, task, input.detail),
        now,
        where.attention,
      ),
    },
  };
};

/** Who runs a pipeline step and with which prompt; null when the registry no longer supports it. */
export const hqCrossReviewDispatch = (
  registry: HqRegistry,
  step: HqTaskSetting,
): { readonly agent: HqAgentSetting; readonly prompt: string } | null => {
  const agent = registry.agents.find((candidate) => candidate.key === step.agentKey);
  if (agent === undefined) return null;
  const taskId = step.kind === "review" ? step.reviewOf : step.fixFor;
  const task = registry.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) return null;
  const round = step.reviewRound ?? 1;
  const room = registry.rooms.find((candidate) => candidate.id === task.roomId);
  const roomName = room?.name ?? task.roomId;
  const base = hqCrossReviewBaseBranch(registry, task);
  const where = [
    `- Branch: ${base ?? "(none)"}`,
    task.worktreePath ? `- Implementer's worktree: ${task.worktreePath}` : null,
    task.resultRef ? `- Result the implementer reported: ${task.resultRef}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  if (step.kind === "review") {
    const card = task.review;
    const crossFamily = card !== undefined && hqCrossReviewIsCrossFamily(card);
    return {
      agent,
      prompt:
        `You are reviewing finished work in "${roomName}" (cross-review round ${round} of at most ${HQ_CROSS_REVIEW_MAX_ROUNDS}).\n\n` +
        `Task: "${task.title}"\n` +
        `Implementer: ${registry.agents.find((candidate) => candidate.key === task.agentKey)?.name ?? "the room"} (${hqCrossReviewImplementerFamily(registry, task)})\n` +
        (crossFamily
          ? "You were chosen because your model family differs from the implementer's: read the work with fresh eyes.\n\n"
          : "Read the work independently; do not assume the implementer was right.\n\n") +
        "What to check, in this order:\n" +
        "1. Correctness against the task above.\n" +
        "2. Regressions and edge cases the change can break.\n" +
        "3. Tests: present, covering the change, and passing.\n" +
        "4. Security and data loss: injection, leaks, destructive operations.\n" +
        "5. Clarity: names, structure, comments that mislead.\n\n" +
        `Where the work is:\n${where}\n` +
        `Your worktree was created from branch "${base ?? "(none)"}", so the committed work is already in front of you. ` +
        "To see the change: `git log --oneline -30` and `git diff <base>...HEAD`, where <base> is the branch the work " +
        "started from (the project's default branch). Uncommitted work exists only in the implementer's worktree" +
        `${task.worktreePath ? ` at ${task.worktreePath}` : ""}; read files there when the history shows no change.\n\n` +
        "This is a read-only review. Do NOT edit files, do NOT commit, do NOT post into the room. Inspect with read-only commands; running the existing tests is fine. If the branch or worktree is missing, review what you can and say so.\n\n" +
        "When you are done, the LAST thing in your final message must be this JSON object in a ```hq-review fenced block, nothing after it:\n\n" +
        "```hq-review\n" +
        "{\n" +
        '  "verdict": "approve" | "request_changes",\n' +
        '  "summary": "one paragraph: what you checked and what you concluded",\n' +
        '  "findings": [\n' +
        '    { "severity": "blocker" | "major" | "minor", "title": "short name", "detail": "what is wrong and what to do instead", "evidence": "file, line, symbol or quote" }\n' +
        "  ]\n" +
        "}\n" +
        "```\n" +
        'Use "approve" only when nothing blocks the work; otherwise "request_changes" with findings that each name what to change.',
    };
  }

  const card = task.review;
  const reviewer = registry.agents.find((candidate) => candidate.key === card?.reviewerKey);
  return {
    agent,
    prompt:
      `Cross-review round ${round} asked for changes to "${task.title}" in "${roomName}".\n\n` +
      `Reviewer: ${reviewer?.name ?? card?.reviewerKey ?? "the reviewer"}${card?.families?.[1] ? ` (${card.families[1]})` : ""}\n` +
      `Reviewer's summary:\n${card?.summary ?? "(none)"}\n\n` +
      `Findings (${card?.findings.length ?? 0}):\n${
        (card?.findings ?? [])
          .map(
            (finding) =>
              `- [${finding.severity}] ${finding.title}: ${finding.detail}` +
              (finding.evidence ? ` (${finding.evidence})` : ""),
          )
          .join("\n") || "- (none listed)"
      }\n\n` +
      `Where your work is:\n${where}\n` +
      `Your worktree was created from branch "${base ?? "(none)"}", so the previous work is already in front of you; commit the fix on top of it.\n\n` +
      "Fix every blocker and major finding; fix minor ones unless they are wrong, and say why for each you skip. Then run the relevant checks and tests, commit, and summarize what you changed and why.",
  };
};
