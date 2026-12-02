import {
  HqMemoryReadError,
  type HqMemoryBadgesInput,
  type HqThreadMemoryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  contentSessionCandidates,
  memoryByThread,
  nativeSessionOfProviderThread,
  type ClaudeMemClientShape,
  type MemoryBadge,
  type MemoryBridgeStatus,
  type MemorySessionsRead,
} from "./ClaudeMemClient.ts";

/** More threads than one panorama lists; a longer request is answered for these only. */
const MAX_BADGE_THREADS = 200;
/** Observations one thread read returns unless it asks for fewer or more. */
const DEFAULT_MEMORY_LIMIT = 20;
const MAX_MEMORY_LIMIT = 100;

interface ProviderThreadRow {
  readonly threadId?: unknown;
  readonly providerThreadId?: unknown;
}

/** Harness session ids behind each thread; a thread that never started a turn has none. */
const nativeSessionsByThread = (rows: ReadonlyArray<ProviderThreadRow>) => {
  const byThread = new Map<string, ReadonlyArray<string>>();
  for (const row of rows) {
    const native = nativeSessionOfProviderThread(String(row.providerThreadId ?? ""));
    if (native === null) continue;
    const threadKey = String(row.threadId);
    const existing = byThread.get(threadKey) ?? [];
    if (!existing.includes(native)) byThread.set(threadKey, [...existing, native]);
  }
  return byThread;
};

/** The bridge's state as a result states it; the reason travels only with `unreachable`. */
export const bridgeOf = (status: MemoryBridgeStatus) => ({
  memoryBridge: status.status,
  ...("reason" in status ? { memoryReason: status.reason } : {}),
});

/** One listing of the memory service's sessions answers every thread at once. */
export const threadMemoryBadges = Effect.fn("HqThreadMemory.badges")(function* (
  memory: ClaudeMemClientShape,
  rows: ReadonlyArray<ProviderThreadRow>,
) {
  const memoryRead: MemorySessionsRead =
    memory.status.status === "ok" ? yield* memory.sessions() : memory.status;
  const badges =
    memoryRead.status === "ok"
      ? memoryByThread(nativeSessionsByThread(rows), memoryRead.sessions)
      : new Map<string, MemoryBadge>();
  return { memoryBridge: memoryRead, badges };
});

/** One thread's past across every session that ran it, newest first. */
export const readThreadMemory = Effect.fn("HqThreadMemory.read")(function* (
  memory: ClaudeMemClientShape,
  rows: ReadonlyArray<ProviderThreadRow>,
  cap: number,
) {
  const candidates = [
    ...new Set(
      rows.flatMap((row) => {
        const native = nativeSessionOfProviderThread(String(row.providerThreadId ?? ""));
        return native === null ? [] : contentSessionCandidates(native);
      }),
    ),
  ];
  const reads = yield* Effect.forEach(candidates, (candidate) => memory.session(candidate, cap));
  // Sessions are merged newest first so one thread reads as one past, whatever ran it.
  const observations = reads
    .flatMap((read) => (read.status === "ok" ? [...read.observations] : []))
    .sort(
      (left, right) =>
        right.at.localeCompare(left.at) || (Number(right.id) || 0) - (Number(left.id) || 0),
    )
    .slice(0, cap);
  // A worker that answers nothing is reported as down, not as a thread without a past.
  const unreachableRead = reads.find(
    (read): read is { readonly status: "unreachable"; readonly reason: string } =>
      read.status === "unreachable",
  );
  // A thread that never ran keeps the bridge's own state: nothing was asked of the worker.
  const memoryBridge: MemoryBridgeStatus =
    unreachableRead !== undefined && reads.every((read) => read.status !== "ok")
      ? unreachableRead
      : memory.status;
  return { memoryBridge, sessions: candidates, observations };
});

/** Badges for the listed threads; no ids asks neither the database nor the memory service. */
export const hqMemoryBadgesRead = Effect.fn("HqThreadMemory.badgesRead")(function* (
  sql: SqlClient.SqlClient,
  memory: ClaudeMemClientShape,
  input: HqMemoryBadgesInput,
) {
  if (memory.status.status !== "ok") return { ...bridgeOf(memory.status), badges: [] };
  const threadIds = [...new Set(input.threadIds.map(String))].slice(0, MAX_BADGE_THREADS);
  if (threadIds.length === 0) return { memoryBridge: "ok" as const, badges: [] };
  const rows = yield* sql`
      SELECT thread_id AS "threadId", provider_thread_id AS "providerThreadId"
      FROM orchestration_v2_projection_provider_threads
      WHERE thread_id IN ${sql.in(threadIds)}
    `.pipe(Effect.mapError(() => new HqMemoryReadError()));
  const read = yield* threadMemoryBadges(memory, rows);
  return {
    ...bridgeOf(read.memoryBridge),
    badges: [...read.badges].map(([threadId, badge]) => ({ threadId, ...badge })),
  };
});

/** One thread's memory for a page that reads it; a thread that never ran has none. */
export const hqThreadMemoryRead = Effect.fn("HqThreadMemory.threadRead")(function* (
  sql: SqlClient.SqlClient,
  memory: ClaudeMemClientShape,
  input: HqThreadMemoryInput,
) {
  const cap =
    input.limit === undefined || input.limit <= 0
      ? DEFAULT_MEMORY_LIMIT
      : Math.min(Math.floor(input.limit), MAX_MEMORY_LIMIT);
  const rows = yield* sql`
      SELECT provider_thread_id AS "providerThreadId"
      FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${input.threadId}
    `.pipe(Effect.mapError(() => new HqMemoryReadError()));
  const read = yield* readThreadMemory(memory, rows, cap);
  return {
    threadId: input.threadId,
    ...bridgeOf(read.memoryBridge),
    sessions: read.sessions,
    observations: read.observations,
  };
});
