import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import * as Schema from "effect/Schema";
import * as NodeNet from "node:net";
import {
  bridgeOff,
  contentSessionCandidates,
  make,
  memoryByThread,
  nativeSessionOfProviderThread,
  type MemorySession,
} from "./ClaudeMemClient.ts";

const driver = Schema.decodeSync(ProviderDriverKind)("dsh");

const providerThread = (nativeThreadId: string): string =>
  String(IdAllocator.deriveProviderThread({ driver, nativeThreadId }));

const ORIGIN = "http://127.0.0.1:37721";

/** A worker that answers each path from a table and records every request it saw. */
const fakeWorker = (
  routes: Readonly<Record<string, (request: HttpClientRequest.HttpClientRequest) => Response>>,
) => {
  const seen: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      seen.push(`${url.pathname}${url.search}`);
      const route = routes[url.pathname];
      return HttpClientResponse.fromWeb(
        request,
        route === undefined ? new Response("", { status: 404 }) : route(request),
      );
    }),
  );
  return { http, seen };
};

/** A TCP listener that keeps every connection open and sends what `onConnect` says, once. */
const stalledWorker = (onConnect: (socket: NodeNet.Socket) => void) =>
  Effect.gen(function* () {
    const sockets: Array<NodeNet.Socket> = [];
    const listening = NodeNet.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      onConnect(socket);
    });
    const server: NodeNet.Server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve) =>
            listening.listen(0, "127.0.0.1", () => resolve(listening)),
          ),
      ),
      (open) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              for (const socket of sockets) socket.destroy();
              open.close(() => resolve());
            }),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the worker has no port");
    return `http://127.0.0.1:${address.port}`;
  });

const OBSERVATION = {
  id: 27,
  platform_source: "dsh",
  project: "baic-agent",
  type: "decision",
  title: "Bridge reads memory",
  subtitle: "Slice one",
  narrative: "Read side only.",
  facts: '["t3_hq_thread_memory","no writes"]',
  created_at_epoch: 1796220940000,
};

it("recovers the harness session id from the shapes a provider thread id takes", () => {
  for (const native of [
    "ses_01ABC",
    "f06eb7d4-b6f7-4d57-9a1c-000000000001",
    "a:b%c",
    "a:native-thread:b",
    "中文 会话",
  ]) {
    expect(nativeSessionOfProviderThread(providerThread(native))).toBe(native);
  }
  // A thread that has not started a turn is filed as pending and has no session to ask about.
  expect(
    nativeSessionOfProviderThread(providerThread("pending:run:thread:mcp%3Ax:ordinal:1")),
  ).toBeNull();
  expect(nativeSessionOfProviderThread("mcp:plain-thread-id")).toBeNull();
  expect(nativeSessionOfProviderThread("x:native-thread:%E0%A4%A")).toBeNull();
  expect(contentSessionCandidates("ses_1")).toEqual(["ses_1", "session-ses_1"]);
  expect(contentSessionCandidates("session-ses_1")).toEqual(["session-ses_1"]);
});

it("badges each thread with the session that holds the most memory", () => {
  const sessions: ReadonlyArray<MemorySession> = [
    { contentSessionId: "a", source: "dsh", project: "p", title: "First", count: 2 },
    { contentSessionId: "session-b", source: "dsh", project: "p", title: "Second", count: 7 },
    { contentSessionId: "c", source: "opencode", project: "p", title: "", count: 0 },
  ];
  const badges = memoryByThread(
    new Map([
      // Harness session ids as a provider thread states them: "b" was filed as "session-b".
      ["t-two", ["a", "b"]],
      ["t-empty", ["c"]],
      ["t-unknown", ["zzz"]],
    ]),
    sessions,
  );
  expect([...badges.keys()]).toEqual(["t-two"]);
  expect(badges.get("t-two")).toEqual({
    contentSessionId: "session-b",
    source: "dsh",
    title: "Second",
    count: 7,
  });
});

it.effect("bridge is off and makes no request until an origin is configured", () =>
  Effect.gen(function* () {
    const { http, seen } = fakeWorker({});
    const client = make(http, undefined);
    expect(client.status).toEqual({ status: "off" });
    expect(yield* client.sessions()).toEqual({ status: "off" });
    expect(yield* client.session("a", 5)).toEqual({ status: "off" });
    expect(yield* bridgeOff.sessions()).toEqual({ status: "off" });
    const broken = make(http, "not a url");
    expect(yield* broken.sessions()).toEqual({ status: "unreachable", reason: "invalid base url" });
    expect(seen).toHaveLength(0);
  }),
);

it.effect("reads sessions and the observations of one content session", () =>
  Effect.gen(function* () {
    const { http, seen } = fakeWorker({
      "/api/sessions": () =>
        Response.json({
          sessions: [
            {
              content_session_id: "session-dsh-1",
              platform_source: "dsh",
              project: "baic-agent",
              summary_title: "HQ bridge",
              item_count: 22,
            },
            {
              content_session_id: "ses_2",
              platform_source: null,
              project: null,
              summary_title: null,
              item_count: 3,
            },
            {
              content_session_id: "",
              platform_source: "dsh",
              project: null,
              summary_title: null,
              item_count: 9,
            },
          ],
          hasMore: false,
        }),
      "/api/observations": () =>
        Response.json({
          items: [
            OBSERVATION,
            { id: "not-an-id" },
            { ...OBSERVATION, id: 26, created_at_epoch: "yesterday" },
          ],
          hasMore: false,
          offset: 0,
          limit: 20,
        }),
    });
    const client = make(http, `${ORIGIN}/`);
    expect(client.status).toEqual({ status: "ok" });
    const sessions = yield* client.sessions();
    expect(sessions.status).toBe("ok");
    if (sessions.status !== "ok") return;
    expect(sessions.sessions).toEqual([
      {
        contentSessionId: "session-dsh-1",
        source: "dsh",
        project: "baic-agent",
        title: "HQ bridge",
        count: 22,
      },
      { contentSessionId: "ses_2", source: "", project: "", title: "", count: 3 },
    ]);
    const read = yield* client.session("session-dsh-1", 20);
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    // A row claude-mem changes shape on is skipped; the rest of the page still reads.
    expect(read.observations).toEqual([
      {
        id: "27",
        at: "2026-12-02T14:15:40.000Z",
        source: "dsh",
        type: "decision",
        title: "Bridge reads memory",
        subtitle: "Slice one",
        narrative: "Read side only.",
        facts: ["t3_hq_thread_memory", "no writes"],
      },
    ]);
    expect(seen).toEqual([
      "/api/sessions?limit=200",
      "/api/observations?contentSessionId=session-dsh-1&offset=0&limit=20",
    ]);
  }),
);

it.effect("a worker that fails answers unreachable with a category, never a failure", () =>
  Effect.gen(function* () {
    const refused = fakeWorker({ "/api/sessions": () => new Response("nope", { status: 503 }) });
    expect(yield* make(refused.http, ORIGIN).sessions()).toEqual({
      status: "unreachable",
      reason: "http 503",
    });
    const dropped = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause: new Error("ECONNREFUSED") }),
        }),
      ),
    );
    expect(yield* make(dropped, ORIGIN).sessions()).toEqual({
      status: "unreachable",
      reason: "connection failed",
    });
    const lying = fakeWorker({ "/api/sessions": () => Response.json({ sessions: "not-a-list" }) });
    expect(yield* make(lying.http, ORIGIN).sessions()).toEqual({
      status: "unreachable",
      reason: "invalid response",
    });
    expect(yield* make(fakeWorker({}).http, ORIGIN).session("a", 5)).toEqual({
      status: "unreachable",
      reason: "http 404",
    });
  }),
);

// A stall is bounded in real time, so these run on the live clock; `it.effect` starts a
// test clock that never advances and the timeout would never fire. Both use the fetch
// client the server ships with, against a worker that keeps the connection open.
it.live("stops a worker that accepts the connection and never answers", () =>
  Effect.gen(function* () {
    const origin = yield* stalledWorker(() => {});
    const http = yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);
    expect(yield* make(http, origin, { timeout: "200 millis" }).sessions()).toEqual({
      status: "unreachable",
      reason: "timed out",
    });
  }),
);

it.live("stops a worker that sends its headers and never finishes the body", () =>
  Effect.gen(function* () {
    const origin = yield* stalledWorker((socket) =>
      socket.write(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n" +
          '{"sessions":[{"content_session_id":"a"',
      ),
    );
    const http = yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);
    expect(yield* make(http, origin, { timeout: "200 millis" }).sessions()).toEqual({
      status: "unreachable",
      reason: "timed out",
    });
  }),
);
