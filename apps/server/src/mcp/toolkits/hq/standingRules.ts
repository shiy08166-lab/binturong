/**
 * Standing rules appended server-side to every HQ prompt, so they hold whatever the
 * dispatching moderator wrote into a scoped prompt. They are part of the prompt the seat
 * receives, which keeps the dispatch audit row honest: it shows the whole text.
 */

export const HQ_STANDING_RULES: readonly string[] = [
  "Speak only when it changes what the room does next: a decision you need, a result, a risk.",
  "Lead with the conclusion in one or two lines and name the next step; the work itself stays in your thread.",
  "Do not post to acknowledge, to confirm, or to repeat what another seat already said.",
  "When a human decision blocks you, ask one question card with the choices you need (t3_hq_ask), then wait.",
  "Hand a task to a contact only through t3_hq_dispatch. When it is refused, post the refusal and what you need, then wait. Never do the work yourself, and never hand it to a subagent of your own.",
];

const HQ_STANDING_RULES_BLOCK = [
  "",
  "## Standing rules",
  ...HQ_STANDING_RULES.map((rule, index) => `${index + 1}. ${rule}`),
].join("\n");

/** The prompt with the standing rules appended once. */
export function withHqStandingRules(prompt: string): string {
  const trimmed = prompt.trimEnd();
  return trimmed.endsWith(HQ_STANDING_RULES_BLOCK.trimEnd())
    ? trimmed
    : `${trimmed}\n${HQ_STANDING_RULES_BLOCK}`;
}
