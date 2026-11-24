import * as Effect from "effect/Effect";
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

/**
 * A task is a branch of work owned by one identity inside one room: the room stays the
 * place where it is discussed, the branch is where it is executed.
 */
export const HqTaskStatus = Schema.Literals(["open", "in_progress", "done"]);
export type HqTaskStatus = typeof HqTaskStatus.Type;

export const HqTaskSetting = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  roomId: TrimmedNonEmptyString,
  /** Omitted means the room itself owns the task, e.g. a group task. */
  agentKey: Schema.optionalKey(TrimmedNonEmptyString),
  status: HqTaskStatus,
  /** Execution branch or worktree path, free-form so HQ never guesses git state. */
  branch: Schema.optionalKey(TrimmedString),
});
export type HqTaskSetting = typeof HqTaskSetting.Type;

export const HqRegistry = Schema.Struct({
  agents: Schema.Array(HqAgentSetting),
  rooms: Schema.Array(HqRoomSetting),
  tasks: Schema.Array(HqTaskSetting).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type HqRegistry = typeof HqRegistry.Type;

export const EMPTY_HQ_REGISTRY: HqRegistry = { agents: [], rooms: [], tasks: [] };
