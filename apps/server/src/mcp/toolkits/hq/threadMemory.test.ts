import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { bridgeOff, type ClaudeMemClientShape } from "./ClaudeMemClient.ts";
import { hqMemoryBadgesRead, hqThreadMemoryRead } from "./threadMemory.ts";

const DSH_NATIVE = "11111111-2222-4333-8444-555555555555";
const CLAUDE_NATIVE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const sessionRow = (threadId: string, provider: string, native: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at)
      VALUES (
        ${`provider-thread:provider:${provider}:native-thread:${native}`},
        ${threadId}, ${provider}, 'idle', '2026-01-02T00:00:00.000Z'
      )`;
  });

const providerThreadsFixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_projection_provider_threads (
    provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT, status TEXT, updated_at TEXT
  )`;
  yield* sessionRow("t-two", "dsh", DSH_NATIVE);
  yield* sessionRow("t-two", "claudeAgent", CLAUDE_NATIVE);
  yield* sessionRow("t-other", "dsh", OTHER_NATIVE);
  // It holds memory, but no page asked about it.
  yield* sessionRow("t-unlisted", "dsh", UNLISTED_NATIVE);
});

const OTHER_NATIVE = "cccccccc-dddd-4eee-8fff-000000000000";
const UNLISTED_NATIVE = "dddddddd-eeee-4fff-8000-000000000000";

const listingClient = (
  sessions: ReadonlyArray<{ contentSessionId: string; title: string; count: number }>,
  log: { listings: number; asked: Array<[string, number]> },
): ClaudeMemClientShape => ({
  status: { status: "ok" },
  sessions: () =>
    Effect.sync(() => {
      log.listings += 1;
      return {
        status: "ok" as const,
        sessions: sessions.map((session) => ({
          ...session,
          source: "dsh",
          project: "baic-agent",
        })),
      };
    }),
  session: (contentSessionId, limit) =>
    Effect.sync(() => {
      log.asked.push([contentSessionId, limit]);
      return { status: "ok" as const, observations: [] };
    }),
});

it.effect("badges cover the threads a page lists and ask the memory service once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* providerThreadsFixture;
    const log = { listings: 0, asked: [] as Array<[string, number]> };
    const client = listingClient(
      [
        { contentSessionId: `session-${DSH_NATIVE}`, title: "DSH work", count: 9 },
        { contentSessionId: CLAUDE_NATIVE, title: "Claude work", count: 7 },
        { contentSessionId: OTHER_NATIVE, title: "", count: 50 },
        { contentSessionId: `session-${UNLISTED_NATIVE}`, title: "Unlisted", count: 3 },
      ],
      log,
    );
    const result = yield* hqMemoryBadgesRead(sql, client, {
      threadIds: ["t-two", "t-none", "t-two", "t-other"],
    });
    // A thread with memory under two harnesses wears the session that holds the most, whichever spelling filed it.
    expect(result).toEqual({
      memoryBridge: "ok",
      badges: [
        {
          threadId: "t-two",
          contentSessionId: `session-${DSH_NATIVE}`,
          source: "dsh",
          title: "DSH work",
          count: 9,
        },
        {
          threadId: "t-other",
          contentSessionId: OTHER_NATIVE,
          source: "dsh",
          title: "",
          count: 50,
        },
      ],
    });
    expect(log).toEqual({ listings: 1, asked: [] });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("a page asking about more threads than the cap gets the first cap only", () =>
  Effect.gen(function* () {
    const captured: unknown[] = [];
    const fakeSql = Object.assign(
      (_strings: TemplateStringsArray, ...values: unknown[]) => {
        captured.push(...values);
        return Effect.succeed([]);
      },
      { in: (values: ReadonlyArray<unknown>) => ({ in: values }) },
    ) as unknown as SqlClient.SqlClient;
    const threadIds = Array.from({ length: 205 }, (_, index) => `t-${index}`);
    const log = { listings: 0, asked: [] as Array<[string, number]> };
    const result = yield* hqMemoryBadgesRead(fakeSql, listingClient([], log), {
      threadIds: [...threadIds, "t-0"],
    });
    expect(result).toEqual({ memoryBridge: "ok", badges: [] });
    // One query per page, bounded so a long list never becomes a long statement.
    expect(captured).toEqual([{ in: threadIds.slice(0, 200) }]);
  }),
);

it.effect("no listed thread and an off bridge ask nothing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = { listings: 0, asked: [] as Array<[string, number]> };
    const client = listingClient([], log);
    const empty = yield* hqMemoryBadgesRead(sql, client, { threadIds: [] });
    const off = yield* hqMemoryBadgesRead(sql, bridgeOff, { threadIds: ["t-two"] });
    expect(empty).toEqual({ memoryBridge: "ok", badges: [] });
    expect(off).toEqual({ memoryBridge: "off", badges: [] });
    expect(log).toEqual({ listings: 0, asked: [] });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("a memory service that does not answer leaves no badges and says why", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* providerThreadsFixture;
    const client: ClaudeMemClientShape = {
      ...bridgeOff,
      status: { status: "ok" },
      sessions: () => Effect.succeed({ status: "unreachable" as const, reason: "timed out" }),
    };
    const result = yield* hqMemoryBadgesRead(sql, client, { threadIds: ["t-two"] });
    expect(result).toEqual({ memoryBridge: "unreachable", memoryReason: "timed out", badges: [] });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("one thread's memory is read from every harness session behind it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* providerThreadsFixture;
    const asked: Array<[string, number]> = [];
    const client: ClaudeMemClientShape = {
      status: { status: "ok" },
      sessions: () => Effect.die("a thread read lists no sessions"),
      session: (contentSessionId, limit) =>
        Effect.sync(() => {
          asked.push([contentSessionId, limit]);
          return { status: "ok" as const, observations: [] };
        }),
    };
    const result = yield* hqThreadMemoryRead(sql, client, { threadId: "t-two", limit: 5 });
    expect(result).toEqual({
      threadId: "t-two",
      memoryBridge: "ok",
      sessions: [DSH_NATIVE, `session-${DSH_NATIVE}`, CLAUDE_NATIVE, `session-${CLAUDE_NATIVE}`],
      observations: [],
    });
    // Both spellings of each harness session are asked, with the cap the page chose.
    expect(asked).toEqual([
      [DSH_NATIVE, 5],
      [`session-${DSH_NATIVE}`, 5],
      [CLAUDE_NATIVE, 5],
      [`session-${CLAUDE_NATIVE}`, 5],
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
