import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/**
 * Origin of a claude-mem worker (`http://127.0.0.1:37721`). Set it to turn the read-only
 * memory bridge on. Unset, the bridge is `off` and never makes a request.
 */
const CLAUDE_MEM_URL_ENV = "T3_CLAUDE_MEM_URL";

/** A seat orienting itself must not wait on a memory service that is down. */
const DEFAULT_TIMEOUT: Duration.Input = "1500 millis";

export const MemoryBridgeState = Schema.Literals(["off", "unreachable", "ok"]);
export type MemoryBridgeState = typeof MemoryBridgeState.Type;

export type MemoryBridgeStatus =
  | { readonly status: "off" }
  | { readonly status: "unreachable"; readonly reason: string }
  | { readonly status: "ok" };

/** One harness session claude-mem holds memory for. */
export interface MemorySession {
  readonly contentSessionId: string;
  readonly source: string;
  readonly project: string;
  readonly title: string;
  readonly count: number;
}

export type MemorySessionsRead =
  | Exclude<MemoryBridgeStatus, { status: "ok" }>
  | { readonly status: "ok"; readonly sessions: ReadonlyArray<MemorySession> };

/** One observer summary, as claude-mem filed it. */
export interface MemoryObservation {
  readonly id: string;
  readonly at: string;
  readonly source: string;
  readonly type: string;
  readonly title: string;
  readonly subtitle: string;
  readonly narrative: string;
  readonly facts: ReadonlyArray<string>;
}

export type MemoryObservationsRead =
  | Exclude<MemoryBridgeStatus, { status: "ok" }>
  | { readonly status: "ok"; readonly observations: ReadonlyArray<MemoryObservation> };

/** The part of a thread that the panorama shows without reading the memory. */
export interface MemoryBadge {
  readonly contentSessionId: string;
  readonly source: string;
  readonly title: string;
  readonly count: number;
}

export interface ClaudeMemClientShape {
  /** Decided without a request: whether this server points at a memory service. */
  readonly status: MemoryBridgeStatus;
  /** Every session claude-mem holds memory for. */
  readonly sessions: () => Effect.Effect<MemorySessionsRead>;
  /** The newest observations claude-mem filed under one content session. */
  readonly session: (
    contentSessionId: string,
    limit: number,
  ) => Effect.Effect<MemoryObservationsRead>;
}

export class ClaudeMemClient extends Context.Service<ClaudeMemClient, ClaudeMemClientShape>()(
  "t3/mcp/toolkits/hq/ClaudeMemClient",
) {}

/**
 * The harness's own session id inside a provider thread id, which `deriveProviderThread`
 * in @t3tools/provider-core builds from encoded parts around a `native-thread` separator.
 * A thread that has not started a turn is filed as `pending:...` and has none.
 */
export const nativeSessionOfProviderThread = (providerThreadId: string): string | null => {
  const parts = providerThreadId.split(":");
  const index = parts.indexOf("native-thread");
  const encoded = index < 0 ? undefined : parts[index + 1];
  if (encoded === undefined || encoded === "") return null;
  try {
    const native = decodeURIComponent(encoded);
    return native.startsWith("pending:") ? null : native;
  } catch {
    return null;
  }
};

/** claude-mem files a session under the id its hook or watcher saw; some add `session-`. */
export const contentSessionCandidates = (nativeSessionId: string): ReadonlyArray<string> =>
  nativeSessionId.startsWith("session-")
    ? [nativeSessionId]
    : [nativeSessionId, `session-${nativeSessionId}`];

/**
 * The session with the most memory stands for a thread that has had several.
 * Each harness session is looked up under both spellings claude-mem may have filed it.
 */
export const memoryByThread = (
  sessionsByThread: ReadonlyMap<string, ReadonlyArray<string>>,
  sessions: ReadonlyArray<MemorySession>,
): Map<string, MemoryBadge> => {
  const byContentSession = new Map(
    sessions.map((session) => [session.contentSessionId, session] as const),
  );
  const badges = new Map<string, MemoryBadge>();
  for (const [threadId, nativeSessionIds] of sessionsByThread) {
    let best: MemorySession | undefined;
    for (const candidate of nativeSessionIds.flatMap(contentSessionCandidates)) {
      const session = byContentSession.get(candidate);
      if (
        session !== undefined &&
        session.count > 0 &&
        (best === undefined || session.count > best.count)
      ) {
        best = session;
      }
    }
    if (best !== undefined) {
      badges.set(threadId, {
        contentSessionId: best.contentSessionId,
        source: best.source,
        title: best.title,
        count: best.count,
      });
    }
  }
  return badges;
};

// claude-mem writes null for text it has no value for; an absent field reads the same.
const OptionalText = Schema.optional(Schema.NullOr(Schema.String));

const ApiSessionsPage = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      content_session_id: Schema.String,
      platform_source: OptionalText,
      project: OptionalText,
      summary_title: OptionalText,
      item_count: Schema.Number,
    }),
  ),
});

const ApiObservation = Schema.Struct({
  id: Schema.Number,
  platform_source: OptionalText,
  type: Schema.String,
  title: Schema.String,
  subtitle: OptionalText,
  narrative: OptionalText,
  facts: OptionalText,
  created_at_epoch: Schema.Number,
});

// Rows are decoded one by one so a field claude-mem adds or drops never blanks the page.
const ApiObservationsPage = Schema.Struct({ items: Schema.Array(Schema.Unknown) });
const decodeObservation = Schema.decodeUnknownExit(ApiObservation);

const factsOf = (facts: string | null | undefined): ReadonlyArray<string> => {
  if (facts === null || facts === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(facts);
    return Array.isArray(parsed)
      ? parsed.filter((fact): fact is string => typeof fact === "string")
      : [];
  } catch {
    return [];
  }
};

const observationOf = (row: typeof ApiObservation.Type): MemoryObservation => ({
  id: String(row.id),
  at: DateTime.formatIso(DateTime.makeUnsafe(row.created_at_epoch)),
  source: row.platform_source ?? "",
  type: row.type,
  title: row.title,
  subtitle: row.subtitle ?? "",
  narrative: row.narrative ?? "",
  facts: factsOf(row.facts),
});

/** A category, never the URL or the body: memory is not this server's to leak. */
const tagOf = (error: unknown): unknown => (error as { _tag?: unknown } | null)?._tag;

const reasonOf = (error: unknown): string => {
  // `Effect.timeout` fails with the `TimeoutError` cause.
  if (tagOf(error) === "TimeoutError") return "timed out";
  if (tagOf(error) === "SchemaError") return "invalid response";
  if (HttpClientError.isHttpClientError(error)) {
    if (error.reason._tag === "TransportError") return "connection failed";
    if (error.reason._tag === "StatusCodeError") return `http ${error.reason.response.status}`;
    return "invalid response";
  }
  return "request failed";
};

export interface ClaudeMemClientOptions {
  /** How long one request may take, body read included, before the bridge reports `unreachable`. */
  readonly timeout?: Duration.Input;
}

const unreachable = (reason: string): ClaudeMemClientShape => ({
  status: { status: "unreachable", reason },
  sessions: () => Effect.succeed({ status: "unreachable", reason }),
  session: () => Effect.succeed({ status: "unreachable", reason }),
});

/** The bridge with no memory service behind it: `off`, and no request made. */
export const bridgeOff: ClaudeMemClientShape = {
  status: { status: "off" },
  sessions: () => Effect.succeed({ status: "off" }),
  session: () => Effect.succeed({ status: "off" }),
};

export const make = (
  http: HttpClient.HttpClient,
  baseUrl: string | undefined,
  options: ClaudeMemClientOptions = {},
): ClaudeMemClientShape => {
  const trimmed = baseUrl?.trim() ?? "";
  if (trimmed === "") return bridgeOff;
  let root: string;
  try {
    root = new URL(trimmed).toString().replace(/\/+$/, "");
  } catch {
    return unreachable("invalid base url");
  }
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const target = (path: string, params: Readonly<Record<string, string>>): string => {
    const url = new URL(`${root}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
  };
  // One bound covers the request and its body: a seat orienting itself never waits on a
  // worker that is down, slow, or stalled mid-answer. It answers `unreachable` instead.
  const client = HttpClient.filterStatusOk(http);
  const read = <A>(
    url: string,
    schema: Schema.Codec<A, unknown, never>,
  ): Effect.Effect<A, string> =>
    Effect.scoped(
      client
        .get(url)
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.timeout(timeout),
          Effect.mapError(reasonOf),
        ),
    );
  return {
    status: { status: "ok" },
    sessions: () =>
      read(target("/api/sessions", { limit: "200" }), ApiSessionsPage).pipe(
        Effect.map((page) => ({
          status: "ok" as const,
          sessions: page.sessions.flatMap((session) =>
            session.content_session_id === ""
              ? []
              : [
                  {
                    contentSessionId: session.content_session_id,
                    source: session.platform_source ?? "",
                    project: session.project ?? "",
                    title: session.summary_title ?? "",
                    count: session.item_count,
                  },
                ],
          ),
        })),
        Effect.orElseSucceed((reason: string) => ({ status: "unreachable" as const, reason })),
      ),
    session: (contentSessionId, limit) =>
      read(
        target("/api/observations", { contentSessionId, offset: "0", limit: String(limit) }),
        ApiObservationsPage,
      ).pipe(
        Effect.map((page) => {
          const observations: Array<MemoryObservation> = [];
          for (const item of page.items) {
            // A row claude-mem changes shape on is skipped; the rest of the page still reads.
            const row = decodeObservation(item);
            if (Exit.isSuccess(row)) observations.push(observationOf(row.value));
          }
          return { status: "ok" as const, observations };
        }),
        Effect.orElseSucceed((reason: string) => ({ status: "unreachable" as const, reason })),
      ),
  };
};

// The caller supplies the HttpClient; the server wires the fetch-backed one.
export const layer: Layer.Layer<ClaudeMemClient, never, HttpClient.HttpClient> = Layer.effect(
  ClaudeMemClient,
  Effect.map(HttpClient.HttpClient, (http) => make(http, process.env[CLAUDE_MEM_URL_ENV])),
);
