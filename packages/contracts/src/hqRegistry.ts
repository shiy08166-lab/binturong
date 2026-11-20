import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

/**
 * HQ owns identity and organization only: messages stay in the native thread the
 * `threadId` points at, so a seat can outlive any single provider process.
 */
export const HqAgentSetting = Schema.Struct({
  key: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: TrimmedString,
  seatThreadId: ThreadId,
  model: TrimmedString,
  color: TrimmedString,
});
export type HqAgentSetting = typeof HqAgentSetting.Type;

const HqRoomBase = {
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** Rooms form a tree; omitted means a top-level room. */
  parentRoomId: Schema.optionalKey(TrimmedNonEmptyString),
} as const;

export const HqRoomSetting = Schema.Union([
  Schema.Struct({
    ...HqRoomBase,
    kind: Schema.Literal("group"),
    memberKeys: Schema.Array(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    ...HqRoomBase,
    kind: Schema.Literal("direct"),
    agentKey: TrimmedNonEmptyString,
  }),
]);
export type HqRoomSetting = typeof HqRoomSetting.Type;

export const HqRegistry = Schema.Struct({
  agents: Schema.Array(HqAgentSetting),
  rooms: Schema.Array(HqRoomSetting),
});
export type HqRegistry = typeof HqRegistry.Type;

export const EMPTY_HQ_REGISTRY: HqRegistry = { agents: [], rooms: [] };
