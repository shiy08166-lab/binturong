import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type HqMessageSetting,
  type HqRegistry,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as HqHandlers from "./handlers.ts";
import { HqDispatchService, type HqCancelInput, type HqDispatchInput } from "./dispatch.ts";
import { HqToolkit } from "./tools.ts";
import {
  BRAINSTORM_ROUND_OBS_ID_PREFIX,
  BRAINSTORM_ROUND_OBS_PREFIX,
  HQ_BRAINSTORM_MAX_ROUNDS,
  HQ_SCOOP_MAX_CHARS,
  HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT,
  brainstormNextRound,
  brainstormRoundExhausted,
  brainstormRoundsRecorded,
  scoopForRound,
} from "./brainstorm.ts";

/**
 * KD4 scoop boundary and isolation tests (C11): the pure spoon algebra plus the
 * t3_hq_scoop handler against a real registry write path (C3). Covers AC-07 (round 1
 * scoops nothing), AC-08 (selected-only, signed, auditable), AC-09 (round caps), B1
 * (a finished dependency's result row is just another selected row) and server bounds.
 */

const environmentId = EnvironmentId.make("environment:hq");
const DSH_SEAT = ThreadId.make("mcp:seat-dsh");
const CLAUDE_SEAT = ThreadId.make("mcp:seat-claude");

/** Group room g1: dsh moderates (owner), dsh/claude/codex all take part as members. */
const baseRegistry: HqRegistry = {
  agents: [
    {
      key: "dsh",
      name: "DeepSeek Harness",
      shortName: "DSH",
      seatThreadId: DSH_SEAT,
      model: "deepseek-v4",
      color: "#4356ff",
    },
    {
      key: "claude",
      name: "Claude Code",
      shortName: "Claude",
      seatThreadId: CLAUDE_SEAT,
      model: "claude-opus",
      color: "#d97706",
    },
    {
      key: "codex",
      name: "Codex",
      shortName: "Codex",
      seatThreadId: ThreadId.make("mcp:seat-codex"),
      model: "gpt-6.1-sol",
      color: "#0ea5e9",
    },
  ],
  rooms: [
    {
      id: "g1",
      kind: "group",
      name: "Group One",
      threadId: ThreadId.make("mcp:room-g1"),
      memberKeys: ["dsh", "claude", "codex"],
      ownerKey: "dsh",
      observerKeys: [],
    },
  ],
  membershipRequests: [],
  tasks: [],
  contexts: [
    {
      id: "ctx-dsh-1",
      agentKey: "dsh",
      roomId: "g1",
      threadId: ThreadId.make("mcp:ctx-dsh-1"),
      status: "idle",
    },
  ],
  internalMessages: [],
  events: [],
  observations: [],
};

const textRow = (
  id: string,
  authorKey: string,
  body: string,
  createdAt: number,
  extra: Partial<HqMessageSetting> = {},
): HqMessageSetting => ({
  id,
  roomId: "g1",
  kind: "text",
  authorKey,
  body,
  mentions: [],
  createdAt,
  delivery: "sent",
  attention: false,
  ...extra,
});

/** The room log used by the spoon tests: two ideas per participant plus one task result. */
const loggedRegistry = (overrides: Partial<HqRegistry> = {}): HqRegistry => ({
  ...baseRegistry,
  messages: [
    textRow("msg-dsh-1", "dsh", "dsh idea one", 100),
    textRow("msg-dsh-2", "dsh", "dsh idea two", 110),
    textRow("msg-claude-1", "claude", "claude idea one", 120),
    textRow("msg-claude-2", "claude", "claude idea two", 130),
    textRow("msg-codex-1", "codex", "codex idea one", 140),
    // The result row of a finished dependency: scoopable like any other selected row (B1/AC-04).
    textRow("msg-codex-result", "codex", "task A result", 150, { kind: "result" }),
  ],
  ...overrides,
});

/** One seeded scooped-round observation, as the handler books it. */
const roundObs = (roomId: string, round: number) => ({
  id: `${BRAINSTORM_ROUND_OBS_ID_PREFIX}${roomId}:${round}:seed`,
  threadId: "mcp:room-g1",
  authorKey: "dsh",
  summary: `${BRAINSTORM_ROUND_OBS_PREFIX}${roomId}:${round} scooped 2 excerpt(s) for 3 participant(s)`,
  ts: round,
});

it("scoop round 1 returns nothing even when rows were selected", () => {
  const registry = loggedRegistry();
  expect(
    scoopForRound({
      registry,
      roomId: "g1",
      round: 1,
      participantKeys: ["dsh", "claude", "codex"],
      selectedRowIds: ["msg-claude-1"],
    }),
  ).toEqual([]);
});

it("scoop round 2 returns only the selected rows, signed with author and row id", () => {
  const registry = loggedRegistry();
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["dsh", "claude", "codex"],
    selectedRowIds: ["msg-claude-1", "msg-codex-1"],
  });
  // AC-08: exactly the moderator's selection, in selection order, nothing else.
  expect(excerpts).toEqual([
    { agentKey: "claude", rowId: "msg-claude-1", excerpt: "claude idea one" },
    { agentKey: "codex", rowId: "msg-codex-1", excerpt: "codex idea one" },
  ]);
});

it("scoop keeps a participant's own prior ideas scoopable (NC2)", () => {
  const registry = loggedRegistry();
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["dsh", "claude", "codex"],
    selectedRowIds: ["msg-dsh-1"],
  });
  // Every round runs in a fresh context, so feeding an agent its own last-round idea is
  // the only memory it gets; the spoon must not refuse it as "someone else's row".
  expect(excerpts).toEqual([{ agentKey: "dsh", rowId: "msg-dsh-1", excerpt: "dsh idea one" }]);
});

it("scoop feeds a finished dependency's result row like any other selection (B1/AC-04)", () => {
  const registry = loggedRegistry();
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["dsh", "claude", "codex"],
    selectedRowIds: ["msg-codex-result"],
  });
  // No special dependency channel: the moderator selects the done task's result row and
  // the same spoon carries it into the dependent's next-round prompt.
  expect(excerpts).toEqual([
    { agentKey: "codex", rowId: "msg-codex-result", excerpt: "task A result" },
  ]);
});

it("scoop drops unknown row ids and rows by non-participants", () => {
  const registry = loggedRegistry({
    messages: [
      ...loggedRegistry().messages!,
      textRow("msg-stranger-1", "stranger", "stranger idea", 160),
    ],
  });
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["dsh"],
    selectedRowIds: ["msg-dsh-1", "msg-claude-1", "msg-stranger-1", "msg-does-not-exist"],
  });
  expect(excerpts).toEqual([{ agentKey: "dsh", rowId: "msg-dsh-1", excerpt: "dsh idea one" }]);
});

it("scoop takes 4, 5 and capped-5 rows for 4, 5 and 6 selected rows of one participant", () => {
  const manyRows = (count: number): HqRegistry =>
    loggedRegistry({
      messages: Array.from({ length: count }, (_, index) =>
        textRow(`msg-bulk-${index}`, "dsh", `dsh bulk idea ${index}`, 100 + index),
      ),
    });
  const scoop = (count: number, rows: number) =>
    scoopForRound({
      registry: manyRows(count),
      roomId: "g1",
      round: 2,
      participantKeys: ["dsh"],
      selectedRowIds: Array.from({ length: count }, (_, index) => `msg-bulk-${index}`),
      maxRowsPerParticipant: rows,
    });
  expect(scoop(4, 4)).toHaveLength(4);
  expect(scoop(5, 5)).toHaveLength(5);
  // Six selected rows still yield five: the server cap beats the caller's request.
  expect(scoop(6, 6)).toHaveLength(5);
  expect(scoop(6, HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT)).toHaveLength(
    HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT,
  );
});

it("scoop keeps an excerpt at exactly maxChars and truncates beyond it", () => {
  const registry = loggedRegistry({
    messages: [
      textRow("msg-exact", "claude", "1234567890", 100),
      textRow("msg-over", "claude", "1234567890abcde", 110),
    ],
  });
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["claude"],
    selectedRowIds: ["msg-exact", "msg-over"],
    maxChars: 10,
  });
  expect(excerpts.map((entry) => entry.excerpt)).toEqual(["1234567890", "1234567890"]);
});

it("scoop clamps caller bounds back to the server caps", () => {
  const long = "x".repeat(HQ_SCOOP_MAX_CHARS + 500);
  const registry = loggedRegistry({
    messages: Array.from({ length: 8 }, (_, index) =>
      textRow(`msg-wide-${index}`, "dsh", long, 100 + index),
    ),
  });
  const excerpts = scoopForRound({
    registry,
    roomId: "g1",
    round: 2,
    participantKeys: ["dsh"],
    selectedRowIds: registry.messages!.map((row) => row.id),
    maxRowsPerParticipant: 50,
    maxChars: 999_999,
  });
  // The caller may narrow but never widen: 8 rows collapse to 5, and every excerpt is
  // truncated to the 4000-char cap regardless of the requested bound.
  expect(excerpts).toHaveLength(HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT);
  for (const entry of excerpts) {
    expect(entry.excerpt).toHaveLength(HQ_SCOOP_MAX_CHARS);
  }
});

it("scoop rounds past the cap stay closed in the pure layer too", () => {
  const registry = loggedRegistry();
  expect(
    scoopForRound({
      registry,
      roomId: "g1",
      round: HQ_BRAINSTORM_MAX_ROUNDS + 1,
      participantKeys: ["dsh"],
      selectedRowIds: ["msg-dsh-1"],
    }),
  ).toEqual([]);
});

it("the round ledger parses booked rounds, next round and exhaustion", () => {
  const empty = loggedRegistry();
  expect(brainstormRoundsRecorded(empty, "g1")).toBe(0);
  expect(brainstormNextRound(empty, "g1")).toBe(1);
  expect(brainstormRoundExhausted(empty, "g1")).toBe(false);

  const five = loggedRegistry({
    observations: [1, 2, 3, 4, 5].map((round) => roundObs("g1", round)),
  });
  // N-1 booked: one round left, the brainstorm may continue.
  expect(brainstormRoundsRecorded(five, "g1")).toBe(5);
  expect(brainstormNextRound(five, "g1")).toBe(6);
  expect(brainstormRoundExhausted(five, "g1")).toBe(false);

  const six = loggedRegistry({
    observations: [1, 2, 3, 4, 5, 6].map((round) => roundObs("g1", round)),
  });
  // N booked: round MAX closed the brainstorm, MAX+1 is refused.
  expect(brainstormRoundsRecorded(six, "g1")).toBe(6);
  expect(brainstormNextRound(six, "g1")).toBe(7);
  expect(brainstormRoundExhausted(six, "g1")).toBe(true);

  // Another room's ledger never leaks into this room's count.
  const other = loggedRegistry({ observations: [roundObs("g2", 1)] });
  expect(brainstormRoundsRecorded(other, "g1")).toBe(0);

  // Append-order tolerance: the highest booked round wins even out of order.
  const jumbled = loggedRegistry({ observations: [roundObs("g1", 3), roundObs("g1", 2)] });
  expect(brainstormRoundsRecorded(jumbled, "g1")).toBe(3);
});

// t3_hq_scoop handler: the spoon through the real registry write path (C3).

const makeLayer = (registry: HqRegistry, callerThread: ThreadId) => {
  const written: Array<ServerSettingsPatch> = [];
  let current: HqRegistry = registry;
  // Scoop never dispatches; the stub satisfies the toolkit's declared dependency without
  // spawning anything.
  const dispatchStub = Layer.succeed(HqDispatchService, {
    dispatchTask: (input: HqDispatchInput) =>
      Effect.sync(() => ({
        childThreadId: ThreadId.make(`server:hq-dispatch:${input.task.id}:${input.agent.key}`),
        runId: RunId.make(`run-${input.task.id}`),
        worktreePath: null,
        branch: null,
      })),
    cancel: (input: HqCancelInput) =>
      Effect.sync(() => ({
        childThreadId: ThreadId.make(`server:hq-dispatch:${input.task.id}:${input.agent.key}`),
        terminated: true,
      })),
  });
  return {
    written,
    layer: Layer.mergeAll(
      ThreadCommandExecutor.layer,
      dispatchStub,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:hq",
        projectId: ProjectId.make("project:hq"),
        thread: {
          threadId: callerThread,
          providerSessionId: "provider:hq",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(callerThread)),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.sync(() => ({ hqRegistry: current }) as unknown as ServerSettings),
        updateSettings: (patch: ServerSettingsPatch) =>
          Effect.sync(() => {
            written.push(patch);
            if (patch.hqRegistry !== undefined) current = patch.hqRegistry;
            return { hqRegistry: current } as unknown as ServerSettings;
          }),
      }),
    ),
  };
};

// Server services the write path resolves: crypto for ids and the state dir the archive
// helper reads (the fixture stays far below the room cap, so nothing is archived).
const hqServerLayer = Layer.mergeAll(
  NodeCrypto.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-brainstorm-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

const provideBrainstorm = <R, E, RX>(layer: Layer.Layer<R, E, RX>) =>
  Effect.provide(
    McpToolAccess.HandlersLayer.layer(HqHandlers.layer).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(hqServerLayer),
    ),
  );

type ScoopOverrides = {
  roomId?: string;
  round?: number;
  participantKeys?: string[];
  selectedRowIds?: string[];
  maxRowsPerParticipant?: number;
  maxChars?: number;
};

const scoopParams = (overrides: ScoopOverrides = {}) => ({
  environmentId,
  roomId: overrides.roomId ?? "g1",
  round: overrides.round ?? 1,
  participantKeys: overrides.participantKeys ?? ["dsh", "claude", "codex"],
  ...(overrides.selectedRowIds === undefined ? {} : { selectedRowIds: overrides.selectedRowIds }),
  ...(overrides.maxRowsPerParticipant === undefined
    ? {}
    : { maxRowsPerParticipant: overrides.maxRowsPerParticipant }),
  ...(overrides.maxChars === undefined ? {} : { maxChars: overrides.maxChars }),
});

const bookedRounds = (written: Array<ServerSettingsPatch>, roomId: string): number[] => {
  const rounds: number[] = [];
  for (const patch of written) {
    for (const observation of patch.hqRegistry?.observations ?? []) {
      const head = observation.summary.slice(BRAINSTORM_ROUND_OBS_PREFIX.length);
      const separator = head.indexOf(":");
      if (separator > 0 && head.slice(0, separator) === roomId) {
        rounds.push(Number(head.slice(separator + 1).split(" ")[0]));
      }
    }
  }
  return rounds;
};

it.effect("scoop round 1 books the round, keeps the spoon empty and rides the internal bus", () =>
  Effect.gen(function* () {
    const { written, layer } = makeLayer(loggedRegistry(), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams());
      // AC-07: no peer ideas exist before the first round.
      expect(result).toMatchObject({
        accepted: true,
        agentKey: "dsh",
        roomId: "g1",
        round: 1,
        excerpts: [],
        nextRound: 2,
      });
      // D4: the round ledger row landed, attributed to the moderator, plus the identity's
      // own internal bookkeeping (the fixture gives dsh a context instance to send from).
      const patch = written[0]?.hqRegistry;
      expect(bookedRounds(written, "g1")).toEqual([1]);
      expect(
        patch?.observations.some(
          (row) => row.id.startsWith(BRAINSTORM_ROUND_OBS_ID_PREFIX) && row.authorKey === "dsh",
        ),
      ).toBe(true);
      expect(
        patch?.internalMessages?.some(
          (row) =>
            row.agentKey === "dsh" &&
            row.fromContextId === "ctx-dsh-1" &&
            row.kind === "message" &&
            row.body.includes("scoop round 1 of g1"),
        ),
      ).toBe(true);
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses a caller that is not the room moderator", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(loggedRegistry(), CLAUDE_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams());
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("not the moderator"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses an out-of-order round", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(loggedRegistry(), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      // Nothing booked yet: round 2 skips round 1 and is refused.
      const result = yield* call(scoopParams({ round: 2 }));
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("out of order"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses selected rows on round 1", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(loggedRegistry(), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      // AC-07, handler side: a round-1 spoon must never smuggle a prior idea in.
      const result = yield* call(scoopParams({ round: 1, selectedRowIds: ["msg-claude-1"] }));
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("round 1 scoops nothing"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses selected row ids that are not in the room log", () =>
  Effect.gen(function* () {
    // One round already booked, so the round-order guard passes and the audit guard fires.
    const seeded = loggedRegistry({ observations: [roundObs("g1", 1)] });
    const { layer } = makeLayer(seeded, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams({ round: 2, selectedRowIds: ["msg-ghost"] }));
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("not in the room log"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses participants outside the room's membership", () =>
  Effect.gen(function* () {
    const { layer } = makeLayer(loggedRegistry(), DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams({ participantKeys: ["stranger"] }));
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("must be members"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop round 2 returns exactly the moderator's selection and books round 2", () =>
  Effect.gen(function* () {
    // Round 1 is booked first (a brainstorm opens at round 1); round 2 then scoops.
    const { written, layer } = makeLayer(
      loggedRegistry({ observations: [roundObs("g1", 1)] }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(
        scoopParams({ round: 2, selectedRowIds: ["msg-claude-1", "msg-codex-1"] }),
      );
      expect(result).toMatchObject({
        accepted: true,
        round: 2,
        nextRound: 3,
        excerpts: [
          { agentKey: "claude", rowId: "msg-claude-1", excerpt: "claude idea one" },
          { agentKey: "codex", rowId: "msg-codex-1", excerpt: "codex idea one" },
        ],
      });
      // Two rounds booked now: the patch carries the whole registry, so the ledger shows
      // the seeded round 1 plus the round just scooped — exactly one persist.
      expect(written).toHaveLength(1);
      expect(bookedRounds(written, "g1")).toEqual([1, 2]);
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop keeps accepting until the cap: round 6, the last one, still opens", () =>
  Effect.gen(function* () {
    // N-1 booked (5 rounds): round 6 — the last one — still opens.
    const { layer } = makeLayer(
      loggedRegistry({ observations: [1, 2, 3, 4, 5].map((round) => roundObs("g1", round)) }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams({ round: 6, selectedRowIds: ["msg-claude-1"] }));
      expect(result).toMatchObject({ accepted: true, round: 6, nextRound: 7 });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop refuses the round after the cap (AC-09 N+1)", () =>
  Effect.gen(function* () {
    // N booked (6 rounds): the brainstorm is closed, round 7 is refused.
    const { layer } = makeLayer(
      loggedRegistry({
        observations: [1, 2, 3, 4, 5, 6].map((round) => roundObs("g1", round)),
      }),
      DSH_SEAT,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(scoopParams({ round: 7 }));
      expect(result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("already ran its 6 rounds"),
      });
    }).pipe(provideBrainstorm(layer));
  }),
);

it.effect("scoop enforces the server bounds through the handler", () =>
  Effect.gen(function* () {
    const long = "y".repeat(HQ_SCOOP_MAX_CHARS + 500);
    const wide = loggedRegistry({
      messages: [
        textRow("msg-h-wide-1", "claude", long, 100),
        textRow("msg-h-wide-2", "claude", long, 110),
        textRow("msg-h-wide-3", "claude", long, 120),
        textRow("msg-h-wide-4", "claude", long, 130),
        textRow("msg-h-wide-5", "claude", long, 140),
        textRow("msg-h-wide-6", "claude", long, 150),
      ],
      observations: [roundObs("g1", 1)],
    });
    const { written, layer } = makeLayer(wide, DSH_SEAT);
    yield* Effect.gen(function* () {
      const toolkit = yield* HqToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"t3_hq_scoop">>[1]) =>
        toolkit.handle("t3_hq_scoop", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const result = yield* call(
        scoopParams({
          round: 2,
          participantKeys: ["claude"],
          selectedRowIds: wide.messages!.map((row) => row.id),
          maxRowsPerParticipant: 50,
          maxChars: 99_999,
        }),
      );
      // A failure would surface as an OrchestratorMcpFailure tag with no excerpts at all,
      // which fails the length assertion below. The handle() result's declared type is the
      // protocol envelope; at runtime the last part's result is the decoded success JSON.
      const excerpts =
        (result as unknown as { excerpts?: ReadonlyArray<{ excerpt: string }> }).excerpts ?? [];
      expect(excerpts).toHaveLength(HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT);
      for (const entry of excerpts) {
        expect(entry.excerpt).toHaveLength(HQ_SCOOP_MAX_CHARS);
      }
      expect(bookedRounds(written, "g1")).toEqual([1, 2]);
      expect(written).toHaveLength(1);
    }).pipe(provideBrainstorm(layer));
  }),
);
