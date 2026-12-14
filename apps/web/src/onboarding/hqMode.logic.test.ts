import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_ONBOARDING_HQ_MODE,
  hqEntryEnabled,
  resolveOnboardingLanding,
} from "./hqMode.logic";

describe("hqMode.logic", () => {
  it("pre-selects the coding flow for setup", () => {
    expect(DEFAULT_ONBOARDING_HQ_MODE).toBe("coding");
  });

  it("hides the rooms entry only for an explicit coding choice", () => {
    expect(hqEntryEnabled("coding")).toBe(false);
    expect(hqEntryEnabled("rooms")).toBe(true);
    // An install that never chose keeps the entry it already has.
    expect(hqEntryEnabled(undefined)).toBe(true);
  });

  it("lands on rooms when rooms were chosen, even with a picked project", () => {
    expect(resolveOnboardingLanding("rooms", { projectId: "p1" })).toEqual({ kind: "rooms" });
    expect(resolveOnboardingLanding("rooms", undefined)).toEqual({ kind: "rooms" });
  });

  it("lands on the picked project's thread in coding mode", () => {
    expect(resolveOnboardingLanding("coding", { projectId: "p1" })).toEqual({
      kind: "thread",
      projectRef: { projectId: "p1" },
    });
  });

  it("lands on home without a project", () => {
    expect(resolveOnboardingLanding("coding", undefined)).toEqual({ kind: "home" });
    expect(resolveOnboardingLanding(undefined, undefined)).toEqual({ kind: "home" });
  });
});
