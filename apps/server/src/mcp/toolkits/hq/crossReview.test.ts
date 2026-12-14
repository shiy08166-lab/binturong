import { describe, expect, it } from "@effect/vitest";
import {
  HQ_CROSS_REVIEW_ROW_PREFIX,
  HQ_MODEL_FAMILY_UNKNOWN,
  hqModelFamily,
  type HqAgentSetting,
  type HqRegistry,
  type HqReviewFinding,
  type HqRoomSetting,
  type HqTaskReview,
  type HqTaskSetting,
} from "@t3tools/contracts";
import {
  HQ_CROSS_REVIEW_MAX_ROUNDS,
  hqApplyCrossReviewVerdict,
  hqCloseCrossReviewStep,
  hqCrossReviewBaseBranch,
  hqCrossReviewDispatch,
  hqCrossReviewImplementerFamily,
  hqCrossReviewIsCrossFamily,
  hqCrossReviewItems,
  hqCrossReviewStepId,
  hqParseCrossReviewVerdict,
  hqPickCrossReviewReviewer,
  hqPlanCrossReviewStep,
  hqRefuseCrossReviewStep,
  type HqCrossReviewItem,
} from "./crossReview.ts";

const NOW = 1_700_000_000_000;

const agent = (key: string, model: string, extra: Partial<HqAgentSetting> = {}): HqAgentSetting =>
  ({
    key,
    name: key.toUpperCase(),
    shortName: key,
    seatThreadId: `seat:${key}`,
    model,
    color: "#000000",
    ...extra,
  }) as unknown as HqAgentSetting;

const codex = agent("codex", "gpt-6-astra");
const kimi = agent("kimi", "kimi-k2.6");
const sonnet = agent("sonnet", "claude-sonnet-4-5");
const newbie = agent("newbie", "gpt-5", { admission: "pending" });
const watcher = agent("watcher", "gemini-3-pro");
const odd = agent("odd", "some-internal-model");
const agents = [codex, kimi, sonnet, newbie, watcher, odd];

const room = (overrides: Partial<HqRoomSetting> = {}): HqRoomSetting =>
  ({
    id: "g1",
    name: "Ops",
    threadId: "room:g1",
    kind: "group",
    memberKeys: ["codex", "kimi", "sonnet", "newbie", "odd"],
    ownerKey: "codex",
    observerKeys: ["watcher"],
    ...overrides,
  }) as unknown as HqRoomSetting;

const group = room() as Extract<HqRoomSetting, { kind: "group" }>;

const registryWith = (
  tasks: ReadonlyArray<HqTaskSetting>,
  rooms: ReadonlyArray<HqRoomSetting> = [group],
): HqRegistry =>
  ({
    agents: [...agents],
    rooms: [...rooms],
    membershipRequests: [],
    tasks: [...tasks],
    contexts: [],
    internalMessages: [],
    events: [],
    observations: [],
    messages: [],
  }) as unknown as HqRegistry;

/** Overrides may clear a field, which `Partial` forbids under exactOptionalPropertyTypes. */
const impl = (
  overrides: ReadonlyArray<Readonly<[keyof HqTaskSetting, unknown]>> = [],
): HqTaskSetting =>
  ({
    id: "impl-1",
    title: "Fix login",
    roomId: "g1",
    agentKey: "codex",
    status: "done",
    model: "gpt-6-astra",
    branch: "hq/impl-1",
    resultRef: "run:run-1",
    statusAt: NOW,
    ...Object.fromEntries(overrides),
  }) as HqTaskSetting;

type StepKind = "review" | "fix";

const step = (
  kind: StepKind,
  round: number,
  overrides: { readonly [K in keyof HqTaskSetting]?: unknown } = {},
): HqTaskSetting =>
  ({
    id: hqCrossReviewStepId("impl-1", kind, round),
    title: `${kind} ${round}`,
    roomId: "g1",
    agentKey: kind === "review" ? "kimi" : "codex",
    status: "done",
    createdBy: "system",
    dispatchOrigin: "system",
    kind,
    reviewRound: round,
    ...(kind === "review" ? { reviewOf: "impl-1" } : { fixFor: "impl-1" }),
    providerRef: `server:hq-dispatch:impl-1:${kind}:${round}`,
    statusAt: NOW,
    ...overrides,
  }) as HqTaskSetting;

const reviewStep = (
  round: number,
  overrides: { readonly [K in keyof HqTaskSetting]?: unknown } = {},
) => step("review", round, overrides);
const fixStep = (
  round: number,
  overrides: { readonly [K in keyof HqTaskSetting]?: unknown } = {},
) => step("fix", round, overrides);

const card = (overrides: Partial<HqTaskReview> = {}): HqTaskReview =>
  ({
    verdict: "pending",
    rounds: 0,
    summary: "",
    findings: [],
    taskIds: [],
    updatedAt: NOW,
    ...overrides,
  }) as HqTaskReview;

const withCard = (task: HqTaskSetting, review: HqTaskReview): HqTaskSetting => ({
  ...task,
  review,
});

const blocker: HqReviewFinding = {
  severity: "blocker",
  title: "Off by one",
  detail: "The loop skips index 0.",
  evidence: "src/a.ts:12",
};

const approveText = (summary = "Looks good."): string =>
  '```hq-review\n{"verdict":"approve","summary":"' + summary + '","findings":[]}\n```';

const changesText = (): string =>
  [
    "I read the diff.",
    "```hq-review",
    '{"verdict":"request_changes","summary":"One blocker.","findings":[',
    '{"severity":"blocker","title":"Off by one","detail":"skips 0, see foo({a:1})","evidence":"src/a.ts:12"}]}',
    "```",
  ].join("\n");

const cardOf = (registry: HqRegistry, id = "impl-1"): HqTaskReview | undefined =>
  registry.tasks.find((task) => task.id === id)?.review;

const schedule = (items: ReadonlyArray<HqCrossReviewItem>) =>
  items.find((item) => item.type === "schedule" && item.task.id === "impl-1");

describe("hqModelFamily", () => {
  it("names the vendor behind a model slug and says unknown otherwise", () => {
    expect(hqModelFamily("gpt-6-astra")).toBe("openai");
    expect(hqModelFamily("codex-mini-latest")).toBe("openai");
    expect(hqModelFamily("o3-mini")).toBe("openai");
    expect(hqModelFamily("Claude-Sonnet-4-5")).toBe("anthropic");
    expect(hqModelFamily("kimi-k2.6")).toBe("moonshot");
    expect(hqModelFamily("k3.1-pro")).toBe("moonshot");
    expect(hqModelFamily("gemini-3-pro")).toBe("google");
    expect(hqModelFamily("deepseek-v4.1-flash-1017")).toBe("deepseek");
    expect(hqModelFamily("qwen4-max-preview")).toBe("alibaba");
    expect(hqModelFamily("glm-5.4")).toBe("zhipu");
    expect(hqModelFamily("MiniMax-M3.1-Flash")).toBe("minimax");
    expect(hqModelFamily("mimo-v2.6-flash")).toBe("xiaomi");
    expect(hqModelFamily("some-internal-model")).toBe(HQ_MODEL_FAMILY_UNKNOWN);
    expect(hqModelFamily("")).toBe(HQ_MODEL_FAMILY_UNKNOWN);
  });

  it("the implementer's family is the model its dispatch recorded, else its contact's", () => {
    const registry = registryWith([]);
    expect(hqCrossReviewImplementerFamily(registry, impl([["model", "kimi-k2"]]))).toBe("moonshot");
    expect(hqCrossReviewImplementerFamily(registry, impl([["model", undefined]]))).toBe("openai");
    expect(
      hqCrossReviewImplementerFamily(
        registry,
        impl([
          ["model", undefined],
          ["agentKey", undefined],
        ]),
      ),
    ).toBe(HQ_MODEL_FAMILY_UNKNOWN);
  });

  it("a card is cross-family only when both families are known and differ", () => {
    expect(hqCrossReviewIsCrossFamily(card({ families: ["openai", "moonshot"] }))).toBe(true);
    expect(hqCrossReviewIsCrossFamily(card({ families: ["openai", "unknown"] }))).toBe(false);
    expect(hqCrossReviewIsCrossFamily(card({ families: ["openai", "openai"] }))).toBe(false);
    expect(hqCrossReviewIsCrossFamily(card())).toBe(false);
  });
});

describe("hqPickCrossReviewReviewer", () => {
  const pick = (
    task: HqTaskSetting,
    previousReviewerKeys: ReadonlyArray<string> = [],
    at: HqRoomSetting = group,
  ) =>
    hqPickCrossReviewReviewer({
      registry: registryWith([]),
      room: at as Extract<HqRoomSetting, { kind: "group" }>,
      task,
      implementerFamily: hqCrossReviewImplementerFamily(registryWith([]), task),
      previousReviewerKeys,
    });

  it("prefers another known family, then someone who has not reviewed yet", () => {
    const first = pick(impl());
    expect(first.ok && first.reviewer.key).toBe("kimi");
    expect(first.ok && first.family).toBe("moonshot");
    expect(first.ok && first.crossFamily).toBe(true);
    const second = pick(impl(), ["kimi"]);
    expect(second.ok && second.reviewer.key).toBe("sonnet");
  });

  it("falls back to an unknown family before the implementer's own, and never refuses on it", () => {
    const third = pick(impl(), ["kimi", "sonnet"]);
    expect(third.ok && third.reviewer.key).toBe("odd");
    expect(third.ok && third.family).toBe(HQ_MODEL_FAMILY_UNKNOWN);
    expect(third.ok && third.crossFamily).toBe(false);
  });

  it("skips pending admissions and observers, and refuses when nobody else is admitted", () => {
    expect(pick(impl(), [], room({ memberKeys: ["codex"] }))).toEqual({
      ok: false,
      reason: "no_other_member",
    });
    // A pending admission and an observer are not candidates, even for a second round.
    const narrow = room({ memberKeys: ["codex", "kimi", "newbie"] });
    const onlyKimi = pick(impl(), [], narrow);
    expect(onlyKimi.ok && onlyKimi.reviewer.key).toBe("kimi");
    const secondNarrow = pick(impl(), ["kimi"], narrow);
    expect(secondNarrow.ok && secondNarrow.reviewer.key).toBe("kimi");
  });

  it("lets a previous reviewer take the next round when nobody else is left", () => {
    const again = pick(impl(), ["kimi", "sonnet", "odd"]);
    expect(again.ok && again.reviewer.key).toBe("kimi");
    expect(again.ok && again.crossFamily).toBe(true);
  });

  it("compares against the family the task actually ran on", () => {
    const byKimi = pick(impl([["model", "kimi-k2.6"]]));
    expect(byKimi.ok && byKimi.reviewer.key).toBe("sonnet");
    const mystery = pick(impl([["model", "mystery-9"]]));
    expect(mystery.ok && mystery.crossFamily).toBe(false);
  });
});

describe("hqCrossReviewItems", () => {
  it("owes a first review for work that finished after the reactor started", () => {
    const [item] = hqCrossReviewItems(registryWith([impl()]), NOW - 1);
    expect(item?.type).toBe("schedule");
    expect(item?.type === "schedule" && item.round).toBe(1);
    expect(item?.type === "schedule" && item.skip).toBeNull();
    expect(item?.type === "schedule" && item.pick?.ok).toBe(true);
  });

  it("leaves history, work without a branch and rooms that opted out alone", () => {
    expect(hqCrossReviewItems(registryWith([impl([["statusAt", NOW - 5_000]])]), NOW)).toEqual([]);
    const [noBranch] = hqCrossReviewItems(registryWith([impl([["branch", undefined]])]), NOW);
    expect(noBranch?.type === "schedule" && noBranch.skip).toBe("no_branch");
    expect(hqCrossReviewItems(registryWith([impl()], [room({ crossReview: false })]), NOW)).toEqual(
      [],
    );
  });

  it("waits while a step is in flight and resumes a step that was never dispatched", () => {
    const running = registryWith([impl(), reviewStep(1, { status: "running" })]);
    expect(hqCrossReviewItems(running, NOW)).toEqual([]);
    const [resume] = hqCrossReviewItems(
      registryWith([impl(), reviewStep(1, { status: "proposed", providerRef: undefined })]),
      NOW,
    );
    expect(resume?.type).toBe("resume");
    expect(resume?.type === "resume" && resume.step.id).toBe("impl-1:review:1");
    const [verdict] = hqCrossReviewItems(registryWith([impl(), reviewStep(1)]), NOW);
    expect(verdict?.type === "verdict" && verdict.reviewTask.id).toBe("impl-1:review:1");
  });

  it("closes a pipeline whose step stopped", () => {
    const [failed] = hqCrossReviewItems(
      registryWith([impl(), reviewStep(1, { status: "failed" })]),
      NOW,
    );
    expect(failed?.type === "failed" && failed.reason).toBe("review_failed");
    const [cancelled] = hqCrossReviewItems(
      registryWith([
        withCard(impl(), card({ verdict: "request_changes", taskIds: ["impl-1:review:1"] })),
        reviewStep(1),
        fixStep(1, { status: "cancelled" }),
      ]),
      NOW,
    );
    expect(cancelled?.type === "failed" && cancelled.reason).toBe("fix_cancelled");
  });

  it("runs another round after a folded fix and stops at the budget", () => {
    const afterFix = registryWith([
      withCard(
        impl(),
        card({ verdict: "request_changes", taskIds: ["impl-1:review:1", "impl-1:fix:1"] }),
      ),
      reviewStep(1),
      fixStep(1),
    ]);
    const again = schedule(hqCrossReviewItems(afterFix, NOW));
    expect(again?.type === "schedule" && again.round).toBe(2);
    expect(again?.type === "schedule" && again.pick?.ok).toBe(true);

    const afterSecondFix = registryWith([
      withCard(
        impl(),
        card({
          verdict: "request_changes",
          taskIds: ["impl-1:review:1", "impl-1:fix:1", "impl-1:review:2", "impl-1:fix:2"],
        }),
      ),
      reviewStep(1),
      fixStep(1),
      reviewStep(2, { agentKey: "sonnet" }),
      fixStep(2),
    ]);
    const spent = schedule(hqCrossReviewItems(afterSecondFix, NOW));
    expect(spent?.type === "schedule" && spent.skip).toBe("rounds_exhausted");
    expect(spent?.type === "schedule" && spent.round).toBe(HQ_CROSS_REVIEW_MAX_ROUNDS + 1);
  });

  it("is silent once the card is settled", () => {
    for (const verdict of ["approve", "unresolved", "skipped"] as const) {
      expect(
        hqCrossReviewItems(
          registryWith([
            withCard(impl(), card({ verdict, taskIds: ["impl-1:review:1"] })),
            reviewStep(1),
          ]),
          NOW,
        ),
      ).toEqual([]);
    }
  });
});

describe("hqPlanCrossReviewStep", () => {
  it("creates the review step and a pending card, and schedules a dispatch", () => {
    const [item] = hqCrossReviewItems(registryWith([impl()]), NOW - 1);
    if (item?.type !== "schedule") throw new Error("expected a schedule item");
    const edits = hqPlanCrossReviewStep({
      registry: registryWith([impl()]),
      task: impl(),
      item,
      now: NOW,
    });
    expect(edits.plan.type).toBe("dispatch");
    if (edits.plan.type !== "dispatch") throw new Error("expected a dispatch");
    const created = edits.registry.tasks.find((task) => task.kind === "review");
    expect(created).toMatchObject({
      id: "impl-1:review:1",
      title: "Cross-review round 1: Fix login",
      roomId: "g1",
      agentKey: "kimi",
      status: "proposed",
      createdBy: "system",
      dispatchOrigin: "system",
      dependsOn: ["impl-1"],
      kind: "review",
      reviewOf: "impl-1",
      reviewRound: 1,
      statusAt: NOW,
    });
    expect(edits.plan.step.id).toBe("impl-1:review:1");
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "pending",
      reviewerKey: "kimi",
      families: ["openai", "moonshot"],
      summary: "Round 1: KIMI is reviewing.",
    });
    expect(edits.plan.row).toMatchObject({
      id: `${HQ_CROSS_REVIEW_ROW_PREFIX}scheduled:impl-1:review:1`,
      roomId: "g1",
      attention: false,
      delivery: "sent",
    });
    expect(edits.plan.row.body).toContain("another model family");
  });

  it("closes the card when the reviewer has no dispatchable provider", () => {
    const [item] = hqCrossReviewItems(registryWith([impl()]), NOW - 1);
    if (item?.type !== "schedule") throw new Error("expected a schedule item");
    const edits = hqPlanCrossReviewStep({
      registry: registryWith([impl()]),
      task: impl(),
      item,
      unavailable: "no provider",
      now: NOW,
    });
    expect(edits.plan.type).toBe("settle");
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "skipped",
      reason: "reviewer_unavailable",
      summary: "no provider",
    });
    expect(edits.registry.tasks.some((task) => task.kind === "review")).toBe(false);
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`);
    expect(edits.plan.row.attention).toBe(false);
  });

  it("asks for a human decision when the review budget is spent", () => {
    const [item] = hqCrossReviewItems(
      registryWith([
        withCard(
          impl(),
          card({
            verdict: "request_changes",
            taskIds: ["impl-1:review:1", "impl-1:fix:1", "impl-1:review:2", "impl-1:fix:2"],
          }),
        ),
        reviewStep(1),
        fixStep(1),
        reviewStep(2),
        fixStep(2),
      ]),
      NOW,
    );
    if (item?.type !== "schedule") throw new Error("expected a schedule item");
    const edits = hqPlanCrossReviewStep({
      registry: registryWith([]),
      task: impl(),
      item,
      now: NOW,
    });
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "rounds_exhausted",
    });
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}unresolved:impl-1`);
    expect(edits.plan.row.attention).toBe(true);
    expect((edits.plan.row as { action?: string }).action).toBe("escalate");
  });
});

describe("hqParseCrossReviewVerdict", () => {
  it("reads the fenced verdict with its findings, braces inside strings included", () => {
    const parsed = hqParseCrossReviewVerdict(changesText());
    expect(parsed.verdict).toBe("request_changes");
    expect(parsed.summary).toBe("One blocker.");
    expect(parsed.findings).toEqual([
      {
        severity: "blocker",
        title: "Off by one",
        detail: "skips 0, see foo({a:1})",
        evidence: "src/a.ts:12",
      },
    ]);
    expect(hqParseCrossReviewVerdict(approveText("Ship it.")).verdict).toBe("approve");
  });

  it("accepts the usual synonyms and the last verdict when a reply has several", () => {
    expect(hqParseCrossReviewVerdict('{"verdict":"approved"}').verdict).toBe("approve");
    expect(hqParseCrossReviewVerdict('{"verdict":"changes requested"}').verdict).toBe(
      "request_changes",
    );
    expect(hqParseCrossReviewVerdict("HQ-REVIEW VERDICT: request_changes").verdict).toBe(
      "request_changes",
    );
    expect(
      hqParseCrossReviewVerdict('{"verdict":"approve"} later {"verdict":"request_changes"}')
        .verdict,
    ).toBe("request_changes");
  });

  it("says unclear instead of guessing, and repairs weak findings", () => {
    expect(hqParseCrossReviewVerdict("I could not finish.").verdict).toBe("unclear");
    expect(hqParseCrossReviewVerdict('{"verdict":"maybe"}').verdict).toBe("unclear");
    const parsed = hqParseCrossReviewVerdict(
      '{"verdict":"approve","findings":[{"severity":"huge","title":"Slow path","detail":"x"},{"detail":"no title"}]}',
    );
    expect(parsed.verdict).toBe("approve");
    expect(parsed.findings).toEqual([{ severity: "major", title: "Slow path", detail: "x" }]);
    expect(hqParseCrossReviewVerdict('{"verdict":"request_changes","summary":"   "}').summary).toBe(
      "",
    );
  });
});

describe("hqApplyCrossReviewVerdict", () => {
  const applied = (
    text: string,
    options: { round?: number; fixUnavailable?: string; agentKey?: string } = {},
  ) => {
    const round = options.round ?? 1;
    const task = withCard(
      impl(options.agentKey === undefined ? [] : [["agentKey", options.agentKey]]),
      card({ reviewerKey: "kimi", families: ["openai", "moonshot"] }),
    );
    const reviewTask = reviewStep(round);
    const edits = hqApplyCrossReviewVerdict({
      registry: registryWith([task, reviewTask]),
      task,
      reviewTask,
      parsed: hqParseCrossReviewVerdict(text),
      ...(options.fixUnavailable !== undefined ? { fixUnavailable: options.fixUnavailable } : {}),
      now: NOW,
    });
    return { edits, reviewTask };
  };

  it("approve settles the card and posts the consensus card", () => {
    const { edits, reviewTask } = applied(approveText("Checked the loop."));
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "approve",
      rounds: 1,
      summary: "Checked the loop.",
      findings: [],
      taskIds: [reviewTask.id],
      families: ["openai", "moonshot"],
    });
    expect(edits.plan.type).toBe("settle");
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}approved:impl-1`);
    expect(edits.plan.row.attention).toBe(false);
    expect(edits.plan.row.body).toContain('Consensus card: "Fix login"');
    expect(edits.plan.row.body).toContain("Reviewer: KIMI (moonshot), round 1");
    expect(edits.plan.row.body).toContain("Findings: none");
  });

  it("request_changes creates a fix for the implementer and dispatches it", () => {
    const { edits } = applied(changesText());
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "request_changes",
      // What the reviewer wrote survives the JSON round trip, braces included.
      findings: [{ ...blocker, detail: "skips 0, see foo({a:1})" }],
      taskIds: ["impl-1:review:1"],
    });
    const fix = edits.registry.tasks.find((task) => task.kind === "fix");
    expect(fix).toMatchObject({
      id: "impl-1:fix:1",
      title: "Fix after cross-review round 1: Fix login",
      agentKey: "codex",
      status: "proposed",
      kind: "fix",
      fixFor: "impl-1",
      reviewRound: 1,
    });
    expect(edits.plan.type).toBe("dispatch");
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}fix:impl-1:fix:1`);
    expect(edits.plan.row.body).toContain("1 finding: 1 blocker, 0 major, 0 minor");
  });

  it("the last round that asks for changes ends unresolved and asks the user", () => {
    const { edits } = applied(changesText(), { round: HQ_CROSS_REVIEW_MAX_ROUNDS });
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "rounds_exhausted",
    });
    expect(edits.registry.tasks.some((task) => task.kind === "fix")).toBe(false);
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}unresolved:impl-1`);
    expect(edits.plan.row.attention).toBe(true);
  });

  it("an unreadable verdict, a missing implementer or an undispatchable one all close the pipeline", () => {
    const unclear = applied("No verdict here.").edits;
    expect(cardOf(unclear.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "verdict_unreadable",
    });
    expect(unclear.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}unclear:impl-1`);
    expect(unclear.plan.row.attention).toBe(true);

    const nobody = applied(changesText(), { agentKey: "ghost" }).edits;
    expect(cardOf(nobody.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "no_implementer",
    });

    const offline = applied(changesText(), { fixUnavailable: "provider offline" }).edits;
    expect(cardOf(offline.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "fix_refused",
    });
    expect(offline.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}fix-stopped:impl-1`);
    expect(offline.plan.row.attention).toBe(true);
  });
});

describe("hqCloseCrossReviewStep and hqRefuseCrossReviewStep", () => {
  const failedItem = () => {
    const registry = registryWith([impl(), reviewStep(1, { status: "failed" })]);
    const [item] = hqCrossReviewItems(registry, NOW);
    if (item?.type !== "failed") throw new Error("expected a failed item");
    return item;
  };

  it("a failed review skips the pipeline without asking anyone", () => {
    const item = failedItem();
    const edits = hqCloseCrossReviewStep({
      registry: registryWith([impl()]),
      task: impl(),
      item,
      now: NOW,
    });
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "skipped",
      reason: "review_failed",
      reviewerKey: "kimi",
      taskIds: ["impl-1:review:1"],
    });
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}skipped:impl-1`);
    expect(edits.plan.row.attention).toBe(false);
  });

  it("a fix that stopped leaves the task unsettled and asks the user", () => {
    const registry = registryWith([
      withCard(impl(), card({ verdict: "request_changes" })),
      fixStep(1, { status: "cancelled" }),
    ]);
    const [item] = hqCrossReviewItems(
      registryWith([
        withCard(impl(), card({ verdict: "request_changes", taskIds: ["impl-1:review:1"] })),
        reviewStep(1),
        fixStep(1, { status: "cancelled" }),
      ]),
      NOW,
    );
    if (item?.type !== "failed") throw new Error("expected a failed item");
    const edits = hqCloseCrossReviewStep({ registry, task: registry.tasks[0]!, item, now: NOW });
    expect(cardOf(edits.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "fix_cancelled",
    });
    expect(edits.plan.row.id).toBe(`${HQ_CROSS_REVIEW_ROW_PREFIX}fix-stopped:impl-1`);
  });

  it("a refused dispatch takes the step back", () => {
    const registry = registryWith([
      impl(),
      reviewStep(1, { status: "proposed", providerRef: undefined }),
    ]);
    const edits = hqRefuseCrossReviewStep({
      registry,
      task: impl(),
      step: registry.tasks[1]!,
      reason: "review_refused",
      detail: "provider offline",
      now: NOW,
    });
    expect(edits.registry.tasks.find((task) => task.kind === "review")?.status).toBe("cancelled");
    expect(cardOf(edits.registry)).toMatchObject({ verdict: "skipped", reason: "review_refused" });
    expect(edits.plan.row.body).toContain("provider offline");

    const fixEdits = hqRefuseCrossReviewStep({
      registry,
      task: impl(),
      step: registry.tasks[1]!,
      reason: "fix_refused",
      now: NOW,
    });
    expect(cardOf(fixEdits.registry)).toMatchObject({
      verdict: "unresolved",
      reason: "fix_refused",
    });
  });

  it("the folded step id survives a later edit of the card", () => {
    const registry = registryWith([impl(), reviewStep(1)]);
    const edits = hqRefuseCrossReviewStep({
      registry,
      task: impl(),
      step: registry.tasks[1]!,
      reason: "review_refused",
      now: NOW,
    });
    const task = edits.registry.tasks.find((candidate) => candidate.id === "impl-1")!;
    expect(task.review?.taskIds).toEqual(["impl-1:review:1"]);
    const again = hqRefuseCrossReviewStep({
      registry: edits.registry,
      task,
      step: registry.tasks[1]!,
      reason: "review_refused",
      now: NOW,
    });
    expect(cardOf(again.registry)?.taskIds).toEqual(["impl-1:review:1"]);
  });
});

describe("hqCrossReviewBaseBranch and hqCrossReviewDispatch", () => {
  it("each step starts from the newest finished fix, never from a review's own branch", () => {
    expect(hqCrossReviewBaseBranch(registryWith([impl()]), impl())).toBe("hq/impl-1");
    // A review only reads: the branch of its worktree carries nothing new.
    const reviewed = registryWith([impl(), reviewStep(1, { branch: "hq/review-1" })]);
    expect(hqCrossReviewBaseBranch(reviewed, reviewed.tasks[0]!)).toBe("hq/impl-1");
    const first = registryWith([
      impl(),
      reviewStep(1, { branch: "hq/review-1" }),
      fixStep(1, { branch: "hq/fix-1" }),
    ]);
    expect(hqCrossReviewBaseBranch(first, first.tasks[0]!)).toBe("hq/fix-1");
    const second = registryWith([
      impl(),
      reviewStep(1, { branch: "hq/review-1" }),
      fixStep(1, { branch: "hq/fix-1" }),
      reviewStep(2, { branch: "hq/review-2" }),
      fixStep(2, { branch: "hq/fix-2" }),
    ]);
    expect(hqCrossReviewBaseBranch(second, second.tasks[0]!)).toBe("hq/fix-2");
    const unfinished = registryWith([
      impl(),
      fixStep(1, { branch: "hq/fix-1", status: "running" }),
    ]);
    expect(hqCrossReviewBaseBranch(unfinished, unfinished.tasks[0]!)).toBe("hq/impl-1");
  });

  it("the reviewer gets a read-only brief, the fixer the findings", () => {
    const registry = registryWith([
      impl([["worktreePath", "E:/wt/impl-1"]]),
      reviewStep(1, { status: "proposed", providerRef: undefined }),
    ]);
    const review = hqCrossReviewDispatch(registry, registry.tasks[1]!);
    expect(review?.agent.key).toBe("kimi");
    expect(review?.prompt).toContain('You are reviewing finished work in "Ops"');
    expect(review?.prompt).toContain('Task: "Fix login"');
    expect(review?.prompt).toContain("- Implementer's worktree: E:/wt/impl-1");
    expect(review?.prompt).toContain('created from branch "hq/impl-1"');
    expect(review?.prompt).toContain(
      "This is a read-only review. Do NOT edit files, do NOT commit, do NOT post into the room.",
    );
    expect(review?.prompt).toContain("```hq-review");

    const asked = hqApplyCrossReviewVerdict({
      registry,
      task: registry.tasks[0]!,
      reviewTask: reviewStep(1),
      parsed: hqParseCrossReviewVerdict(changesText()),
      now: NOW,
    });
    const fixTask = asked.registry.tasks.find((task) => task.kind === "fix")!;
    const fix = hqCrossReviewDispatch(asked.registry, fixTask);
    expect(fix?.agent.key).toBe("codex");
    expect(fix?.prompt).toContain(
      'Cross-review round 1 asked for changes to "Fix login" in "Ops".',
    );
    expect(fix?.prompt).toContain("Reviewer: KIMI (moonshot)");
    expect(fix?.prompt).toContain("- [blocker] Off by one: skips 0, see foo({a:1}) (src/a.ts:12)");
    expect(fix?.prompt).toContain("commit the fix on top of it");

    const gone = registryWith([impl(), reviewStep(1, { agentKey: "ghost" })]);
    expect(hqCrossReviewDispatch(gone, gone.tasks[1]!)).toBeNull();
  });
});
