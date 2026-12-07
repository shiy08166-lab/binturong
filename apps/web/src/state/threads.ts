import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
);
const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("web-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
  return state;
}

const THREAD_STATES_KEY_SEPARATOR = "\u0000";

/**
 * Several seat threads of one environment in a single atom, keyed by thread id. The HQ
 * contact list watches every seat this way, so one change re-renders the list once
 * instead of once per seat, and the family key stays a string (atoms are memoized
 * by key equality, so a fresh object per call would mount a fresh atom per render).
 */
const environmentThreadStatesAtom = Atom.family((key: string) => {
  const [environmentId, ...threadIds] = key.split(THREAD_STATES_KEY_SEPARATOR) as [
    EnvironmentId,
    ...ThreadId[],
  ];
  const atoms = threadIds.map((threadId) => environmentThreads.stateAtom(environmentId, threadId));
  return Atom.make((get) =>
    Object.fromEntries(
      atoms.map((atom, index) => [
        threadIds[index]!,
        AsyncResult.getOrElse(get(atom), () => EMPTY_ENVIRONMENT_THREAD_STATE),
      ]),
    ),
  ).pipe(Atom.withLabel(`web-environment-thread-states:${environmentId}`));
});

const EMPTY_THREAD_STATES_ATOM = Atom.make<Readonly<Record<string, EnvironmentThreadState>>>(
  {},
).pipe(Atom.withLabel("web-environment-thread-states:empty"));

/** The live state of each listed seat thread, by thread id; unknown ids are absent. */
export function useEnvironmentThreadStates(
  environmentId: EnvironmentId | null,
  threadIds: ReadonlyArray<ThreadId>,
): Readonly<Record<string, EnvironmentThreadState>> {
  const key =
    environmentId === null || threadIds.length === 0
      ? null
      : [environmentId, ...threadIds].join(THREAD_STATES_KEY_SEPARATOR);
  return useAtomValue(key === null ? EMPTY_THREAD_STATES_ATOM : environmentThreadStatesAtom(key));
}

const SEAT_KEY_SEPARATOR = "\u0001";

/** Seat threads that may live on different machines, each on the machine its contact is bound to. */
export interface SeatThread {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
}

const seatThreadStatesAtom = Atom.family((key: string) => {
  const seats = key.split(SEAT_KEY_SEPARATOR).map((entry) => {
    const [environmentId, threadId] = entry.split(THREAD_STATES_KEY_SEPARATOR) as [
      EnvironmentId,
      ThreadId,
    ];
    return { environmentId, threadId };
  });
  const atoms = seats.map((seat) =>
    environmentThreads.stateAtom(seat.environmentId, seat.threadId),
  );
  return Atom.make((get) =>
    Object.fromEntries(
      atoms.map((atom, index) => [
        seats[index]!.threadId,
        AsyncResult.getOrElse(get(atom), () => EMPTY_ENVIRONMENT_THREAD_STATE),
      ]),
    ),
  ).pipe(Atom.withLabel("web-seat-thread-states"));
});

/**
 * The live state of seat threads spread over several environments in one atom, by thread id.
 * Seats whose environment is not known yet are skipped.
 */
export function useSeatThreadStates(
  seats: ReadonlyArray<SeatThread>,
): Readonly<Record<string, EnvironmentThreadState>> {
  const known = seats.filter((seat) => seat.environmentId !== null);
  const key =
    known.length === 0
      ? null
      : known
          .map((seat) => [seat.environmentId, seat.threadId].join(THREAD_STATES_KEY_SEPARATOR))
          .join(SEAT_KEY_SEPARATOR);
  return useAtomValue(key === null ? EMPTY_THREAD_STATES_ATOM : seatThreadStatesAtom(key));
}

const isRunning = (status: string) =>
  status === "preparing" || status === "queued" || status === "starting" || status === "running";

type KeptThreads = ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>;

function isDetailDone<E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>): boolean {
  if (!AsyncResult.isSuccess(result)) return true;
  const { status, data, error } = result.value;
  if (status === "deleted" || Option.isSome(error)) return true;
  return (
    status === "live" &&
    !Option.exists(data, (thread) => thread.runs.some((run) => isRunning(run.status)))
  );
}

/** Keeps stopped threads mounted until their independent detail stream is live and also reports stopped. */
export function createRunningThreadKeepAliveAtom<E>(input: {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly threadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
}) {
  const runningThreadIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ThreadId> = [];
    return Atom.make((get) => {
      const running = get(input.threadsAtom(environmentId)).flatMap((thread) =>
        isRunning(thread.status) ? [thread.id] : [],
      );
      if (arrayElementsEqual(previous, running)) return previous;
      previous = running;
      return running;
    }).pipe(Atom.withLabel(`web-running-thread-ids:${environmentId}`));
  });

  return Atom.make((get): KeptThreads => {
    const previous = Option.getOrUndefined(get.self<KeptThreads>());
    const kept = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
    for (const environmentId of get(input.environmentIdsAtom)) {
      const threadIds = new Set(get(runningThreadIdsAtom(environmentId)));
      for (const threadId of previous?.get(environmentId) ?? []) {
        if (threadIds.has(threadId)) continue;
        const stateAtom = input.stateAtom(environmentId, threadId);
        // A get dependency would hold stopped streams open until another change rebuilds this atom.
        if (isDetailDone(get.once(stateAtom))) continue;
        threadIds.add(threadId);
        get.subscribe(stateAtom, (state) => {
          if (isDetailDone(state)) get.refreshSelf();
        });
      }
      for (const threadId of threadIds) get.mount(input.stateAtom(environmentId, threadId));
      kept.set(environmentId, threadIds);
    }
    return kept;
  }).pipe(Atom.withLabel("web-running-thread-keep-alive"));
}

export const runningThreadKeepAliveAtom = createRunningThreadKeepAliveAtom({
  environmentIdsAtom: Atom.map(environmentCatalog.catalogValueAtom, (catalog) => [
    ...enabledEnvironmentIds(catalog),
  ]),
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  stateAtom: environmentThreads.stateAtom,
});
