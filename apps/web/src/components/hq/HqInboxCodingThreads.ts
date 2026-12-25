import {
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Option from "effect/Option";
import { ThreadId, hqAgentEnvironmentId } from "@t3tools/contracts";

import { type HqCodingThreadTarget, type HqInboxItem, type HqInboxKind } from "../../hq/inbox";
import type { HqRegistryView } from "../../hq/registry";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentThreadStates } from "../../state/threads";

const PREVIEW_LIMIT = 3;
const SNIPPET_LENGTH = 80;

/** A coding or seat thread whose pending requests the inbox can surface. */
export interface HqCodingThreadSource {
  readonly environmentId: string;
  readonly threadId: string;
  readonly roomId?: string;
  readonly taskId?: string;
}

/**
 * Room session threads, contact seat threads and task coding threads. Threads already represented
 * as HQ task approvals (proposed / waiting_approval / failed) are skipped so one cause is not
 * counted twice.
 */
export function hqCodingThreadSources(
  registry: HqRegistryView,
  primaryEnvironmentId: string,
): readonly HqCodingThreadSource[] {
  const sources: HqCodingThreadSource[] = [];
  const seen = new Set<string>();
  const add = (source: HqCodingThreadSource): void => {
    const key = `${source.environmentId}\u0000${source.threadId}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push(source);
  };
  for (const room of registry.rooms) {
    add({
      environmentId: primaryEnvironmentId,
      threadId: room.threadId,
      roomId: room.id,
    });
  }
  for (const agent of registry.agents) {
    const direct = registry.rooms.find(
      (room) => room.kind === "direct" && room.agentKey === agent.key,
    );
    add({
      environmentId: hqAgentEnvironmentId(agent, primaryEnvironmentId),
      threadId: agent.seatThreadId,
      ...(direct === undefined ? {} : { roomId: direct.id }),
    });
  }
  for (const task of registry.tasks) {
    if (task.providerRef === undefined) continue;
    if (
      task.status === "proposed" ||
      task.status === "waiting_approval" ||
      task.status === "failed"
    )
      continue;
    add({
      environmentId: primaryEnvironmentId,
      threadId: task.providerRef,
      roomId: task.roomId,
      taskId: task.id,
    });
  }
  return sources;
}

interface CodingRequest {
  readonly kind: "approval" | "question";
  readonly group: string;
  readonly roomId: string;
  readonly target: HqCodingThreadTarget;
  readonly title: string;
  readonly createdAt: number;
}

const snippet = (body: string): string =>
  body.length > SNIPPET_LENGTH ? `${body.slice(0, SNIPPET_LENGTH)}…` : body;

const parseCreatedAt = (iso: string): number => {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Fold pending approvals and questions from coding threads into grouped "Needs you" items,
 * deduplicated by (group, kind, requestId) and collapsed by (roomId ?? taskId, kind), so
 * many threads waiting on the same room produce one card with a count and previews.
 */
export function hqCodingThreadInboxItems(
  sources: readonly HqCodingThreadSource[],
  pendingByThread: Readonly<Record<string, PendingThreadRequests | null>>,
): readonly HqInboxItem[] {
  const requests: CodingRequest[] = [];
  const seen = new Set<string>();
  const add = (request: CodingRequest): void => {
    // One logical request can be mirrored on a room thread and its seat thread; the same
    // (group, kind, requestId) therefore counts once and keeps the first source's target.
    const key = `${request.group}\u0000${request.kind}\u0000${request.target.requestId}`;
    if (seen.has(key)) return;
    seen.add(key);
    requests.push(request);
  };
  for (const source of sources) {
    const pending = pendingByThread[source.threadId];
    if (pending === undefined || pending === null) continue;
    const group = source.roomId ?? source.taskId ?? "unassigned";
    for (const approval of pending.approvals) {
      add({
        kind: "approval",
        group,
        roomId: source.roomId ?? group,
        target: {
          environmentId: source.environmentId,
          threadId: source.threadId,
          requestId: approval.requestId,
        },
        title: snippet(approval.detail?.trim() || approval.requestKind),
        createdAt: parseCreatedAt(approval.createdAt),
      });
    }
    for (const input of pending.userInputs) {
      add({
        kind: "question",
        group,
        roomId: source.roomId ?? group,
        target: {
          environmentId: source.environmentId,
          threadId: source.threadId,
          requestId: input.requestId,
        },
        title: snippet(input.questions.map((question) => question.question).join(" · ")),
        createdAt: parseCreatedAt(input.createdAt),
      });
    }
  }
  const groups = new Map<string, CodingRequest[]>();
  for (const request of requests) {
    const key = `${request.group}\u0000${request.kind}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [request]);
    else bucket.push(request);
  }
  const items: HqInboxItem[] = [];
  for (const bucket of groups.values()) {
    const ordered = [...bucket].sort((left, right) => right.createdAt - left.createdAt);
    const kind: HqInboxKind = ordered[0]!.kind;
    const previews = ordered.slice(0, PREVIEW_LIMIT).map((request) => request.title);
    items.push({
      id: `coding-${kind}:${ordered[0]!.group}`,
      kind,
      roomId: ordered[0]!.roomId,
      title: previews.join(" · "),
      createdAt: Math.min(...ordered.map((request) => request.createdAt)),
      count: ordered.length,
      previews,
      targets: ordered.map((request) => request.target),
    });
  }
  return items;
}

/** Live pending requests for every coding/seat thread visible in the HQ registry. */
export function useHqCodingThreadInboxItems(registry: HqRegistryView): readonly HqInboxItem[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const sources =
    primaryEnvironmentId === null ? [] : hqCodingThreadSources(registry, primaryEnvironmentId);
  const states = useEnvironmentThreadStates(
    primaryEnvironmentId,
    sources.map((source) => ThreadId.make(source.threadId)),
  );
  const pendingByThread = Object.fromEntries(
    sources.map((source) => {
      const state = states[source.threadId];
      const projection =
        state === undefined || !Option.isSome(state.data) ? null : state.data.value;
      return [
        source.threadId,
        projection === null
          ? null
          : derivePendingThreadRequests({
              runtimeRequests: projection.runtimeRequests,
              turnItems: projection.turnItems,
            }),
      ];
    }),
  );
  return hqCodingThreadInboxItems(sources, pendingByThread);
}
