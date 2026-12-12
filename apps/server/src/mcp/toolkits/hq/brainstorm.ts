import {
  hqMessagesForRoom,
  type HqInternalMessageSetting,
  type HqMessageSetting,
  type HqRegistry,
} from "@t3tools/contracts";

/**
 * KD4 brainstorm scoop (C6): the moderator-mediated context spoon for idea-merging
 * rounds. Pure registry algebra, no Effect, so every handler shares one mechanism (B2).
 * A finished dependency's result row rides the same path: just another selected row (B1).
 * Rounds run in brand-new contexts (NC2): only what the moderator selects survives.
 */

/** Round runaway guard (R2): a brainstorm may open at most this many scooped rounds. */
export const HQ_BRAINSTORM_MAX_ROUNDS = 6;

/**
 * Server-enforced scoop bounds. The caller may narrow a scoop but never widen it:
 * undefined takes the cap and larger values clamp back down. Deliberately constants,
 * not configuration, matching the flagship's other bounds.
 */
export const HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT = 5;
export const HQ_SCOOP_MAX_CHARS = 4000;

/** Observation summary prefix of a scooped-round bookkeeping row (D4). */
export const BRAINSTORM_ROUND_OBS_PREFIX = "hq-brainstorm-round:";

/** Observation id prefix of a scooped-round bookkeeping row. */
export const BRAINSTORM_ROUND_OBS_ID_PREFIX = "hq-brainstorm-round-obs:";

export interface HqScoopExcerpt {
  /** The contact the row is attributed to: never anonymous, never paraphrased away. */
  readonly agentKey: string;
  /** The room-log row the excerpt came from, so every spoon stays auditable (AC-08). */
  readonly rowId: string;
  readonly excerpt: string;
}

export interface HqScoopRequest {
  readonly registry: HqRegistry;
  readonly roomId: string;
  /**
   * The brainstorm round being opened, 1-based. Round 1 scoops nothing — there are no
   * prior ideas yet (AC-07) — and any selected rows are ignored defensively. Round N>1
   * returns only the moderator-selected rows, unselected rows never enter the spoon.
   */
  readonly round: number;
  /** Contacts taking part in this round; rows by anyone else are never scooped. */
  readonly participantKeys: ReadonlyArray<string>;
  /** Room-log row ids the moderator selected as the prior ideas for this round. */
  readonly selectedRowIds?: ReadonlyArray<string> | undefined;
  readonly maxRowsPerParticipant?: number | undefined;
  readonly maxChars?: number | undefined;
}

/** Clamp to [1, cap] on the integer grid; undefined takes the cap (the default IS the cap). */
const clampBound = (value: number | undefined, cap: number): number => {
  if (value === undefined) return cap;
  if (!Number.isFinite(value)) return cap;
  return Math.min(Math.max(1, Math.floor(value)), cap);
};

/** A row is scoopable when a named participant wrote it in this room's log. */
const scoopableRow = (
  row: HqMessageSetting,
  roomId: string,
  participants: ReadonlySet<string>,
): boolean => row.roomId === roomId && participants.has(row.authorKey);

/**
 * The one context spoon every round flows through. Attribution and bounds are
 * structural: each excerpt carries its author and its source row id, and no caller
 * input can raise a bound past the caps above.
 */
export const scoopForRound = (request: HqScoopRequest): ReadonlyArray<HqScoopExcerpt> => {
  const { registry, roomId, round, participantKeys } = request;
  // Round 1 has no prior ideas (AC-07), and rounds past the cap scoop nothing — the
  // handler refuses them; the pure layer just stays closed.
  if (round < 2 || round > HQ_BRAINSTORM_MAX_ROUNDS) return [];
  const participants = new Set(participantKeys);
  if (participants.size === 0) return [];
  const maxRows = clampBound(request.maxRowsPerParticipant, HQ_SCOOP_MAX_ROWS_PER_PARTICIPANT);
  const maxChars = clampBound(request.maxChars, HQ_SCOOP_MAX_CHARS);
  const rowsById = new Map(
    hqMessagesForRoom(registry.messages, roomId).map((row) => [row.id, row] as const),
  );
  const excerpts: HqScoopExcerpt[] = [];
  const takenPerAgent = new Map<string, number>();
  // Moderator's selection order is preserved, so the spoon reads like the moderator
  // composed it; unknown ids are dropped here (the handler refuses them for audit).
  for (const rowId of request.selectedRowIds ?? []) {
    const row = rowsById.get(rowId);
    if (row === undefined || !scoopableRow(row, roomId, participants)) continue;
    const taken = takenPerAgent.get(row.authorKey) ?? 0;
    if (taken >= maxRows) continue;
    takenPerAgent.set(row.authorKey, taken + 1);
    excerpts.push({
      agentKey: row.authorKey,
      rowId: row.id,
      excerpt: row.body.length > maxChars ? row.body.slice(0, maxChars) : row.body,
    });
  }
  return excerpts;
};

/** The human- and machine-readable summary stamped on a scooped-round observation. */
const brainstormRoundSummary = (
  roomId: string,
  round: number,
  participantCount: number,
  excerptCount: number,
): string =>
  `${BRAINSTORM_ROUND_OBS_PREFIX}${roomId}:${round} scooped ${excerptCount} excerpt(s) for ${participantCount} participant(s)`;

/**
 * The highest scooped round already booked for a room, from its round observations.
 * Rounds are appended in order, so a max parse also tolerates a hand-edited ledger.
 */
export const brainstormRoundsRecorded = (registry: HqRegistry, roomId: string): number => {
  let highest = 0;
  for (const observation of registry.observations) {
    if (!observation.summary.startsWith(BRAINSTORM_ROUND_OBS_PREFIX)) continue;
    const head = observation.summary.slice(BRAINSTORM_ROUND_OBS_PREFIX.length);
    const separator = head.indexOf(":");
    // Parsing takes the segment right after the FIRST colon, so this ledger only
    // matches colon-free room ids — true of every id HQ mints today ("group" and
    // agent keys); a future colon-bearing room id would need a new format here.
    if (separator < 0) continue;
    if (head.slice(0, separator) !== roomId) continue;
    const round = Number(head.slice(separator + 1).split(" ")[0]);
    if (Number.isInteger(round) && round > highest) highest = round;
  }
  return highest;
};

/** The round the room's brainstorm would open next. */
export const brainstormNextRound = (registry: HqRegistry, roomId: string): number =>
  brainstormRoundsRecorded(registry, roomId) + 1;

/**
 * Whether the room's brainstorm has spent its round budget: true once MAX_ROUNDS rounds
 * are booked, so round MAX-1 may still continue, round MAX closes the brainstorm and
 * MAX+1 is refused (AC-09's N-1/N/N+1 boundary).
 */
export const brainstormRoundExhausted = (registry: HqRegistry, roomId: string): boolean =>
  brainstormRoundsRecorded(registry, roomId) >= HQ_BRAINSTORM_MAX_ROUNDS;

/** One scooped-round observation row: the round ledger entry (D4), attributed to the moderator. */
export const brainstormRoundObservation = (
  roomId: string,
  round: number,
  observationId: string,
  threadId: string,
  authorKey: string,
  ts: number,
  participantCount: number,
  excerptCount: number,
) => ({
  id: observationId,
  threadId,
  authorKey,
  summary: brainstormRoundSummary(roomId, round, participantCount, excerptCount),
  ts,
});

/** The moderator identity's internal bookkeeping row for a scooped round (D4). */
export const brainstormRoundInternalMessage = (
  message: Omit<HqInternalMessageSetting, "kind">,
): HqInternalMessageSetting => ({ ...message, kind: "message" });
