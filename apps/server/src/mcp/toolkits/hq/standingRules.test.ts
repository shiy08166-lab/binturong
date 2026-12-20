import { describe, expect, it } from "@effect/vitest";

import { HQ_STANDING_RULES, withHqStandingRules } from "./standingRules.ts";

describe("HqStandingRules", () => {
  it("appends the rules once, as a numbered block after the prompt", () => {
    const prompt = withHqStandingRules("Fix the parser.\n");
    expect(prompt).toBe(
      [
        "Fix the parser.",
        "",
        "## Standing rules",
        ...HQ_STANDING_RULES.map((rule, index) => `${index + 1}. ${rule}`),
      ].join("\n"),
    );
  });

  it("a prompt that already carries the rules is returned unchanged", () => {
    const once = withHqStandingRules("Fix the parser.");
    expect(withHqStandingRules(once)).toBe(once);
  });

  it("the scoped prompt always comes first", () => {
    const prompt = withHqStandingRules("Task: add the inbox.\nContext: apps/web/src/hq/inbox.ts");
    expect(prompt.startsWith("Task: add the inbox.\nContext: apps/web/src/hq/inbox.ts\n")).toBe(
      true,
    );
    expect(prompt).toContain(
      "ask one question card with the choices you need (t3_hq_ask), then wait.",
    );
  });
});
