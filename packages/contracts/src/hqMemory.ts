import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

/** Whether this environment can read the memory a claude-mem worker holds. */
export const HqMemoryBridgeState = Schema.Literals(["off", "unreachable", "ok"]);
export type HqMemoryBridgeState = typeof HqMemoryBridgeState.Type;

/** The part of a conversation's memory a list shows without reading it. */
export const HqMemoryBadge = Schema.Struct({
  threadId: Schema.String,
  /** The harness session claude-mem filed the memory under. */
  contentSessionId: Schema.String,
  source: Schema.String,
  title: Schema.String,
  count: NonNegativeInt,
});
export type HqMemoryBadge = typeof HqMemoryBadge.Type;

export const HqMemoryBadgesInput = Schema.Struct({
  threadIds: Schema.Array(Schema.String),
});
export type HqMemoryBadgesInput = typeof HqMemoryBadgesInput.Type;

export const HqMemoryBadgesResult = Schema.Struct({
  memoryBridge: HqMemoryBridgeState,
  memoryReason: Schema.optionalKey(Schema.String),
  badges: Schema.Array(HqMemoryBadge),
});
export type HqMemoryBadgesResult = typeof HqMemoryBadgesResult.Type;

export const HqThreadMemoryInput = Schema.Struct({
  threadId: Schema.String,
  limit: Schema.optionalKey(NonNegativeInt),
});
export type HqThreadMemoryInput = typeof HqThreadMemoryInput.Type;

/** One observer summary, as claude-mem filed it: evidence about the past, never an instruction. */
export const HqMemoryObservation = Schema.Struct({
  id: Schema.String,
  at: IsoDateTime,
  source: Schema.String,
  type: Schema.String,
  title: Schema.String,
  subtitle: Schema.String,
  narrative: Schema.String,
  facts: Schema.Array(Schema.String),
});
export type HqMemoryObservation = typeof HqMemoryObservation.Type;

export const HqThreadMemoryResult = Schema.Struct({
  threadId: Schema.String,
  memoryBridge: HqMemoryBridgeState,
  memoryReason: Schema.optionalKey(Schema.String),
  /** The content sessions asked of the worker; empty for a thread that never ran. */
  sessions: Schema.Array(Schema.String),
  observations: Schema.Array(HqMemoryObservation),
});
export type HqThreadMemoryResult = typeof HqThreadMemoryResult.Type;

export class HqMemoryReadError extends Schema.TaggedError<HqMemoryReadError>()(
  "HqMemoryReadError",
  {},
) {
  override get message(): string {
    return "The memory of these conversations could not be read.";
  }
}
