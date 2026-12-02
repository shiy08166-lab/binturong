import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

/** Badges for the conversations a page lists; the server asks the memory service once. */
export const hqMemoryBadges = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:hq:memory-badges",
  tag: WS_METHODS.hqMemoryBadges,
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
});

export const hqThreadMemory = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:hq:thread-memory",
  tag: WS_METHODS.hqThreadMemory,
  staleTimeMs: 60_000,
  idleTtlMs: 5 * 60_000,
});
