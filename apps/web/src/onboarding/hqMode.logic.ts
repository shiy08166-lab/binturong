import type { HqMode } from "@t3tools/contracts";

/** Setup pre-selects the classic coding flow; rooms are the explicit second choice. */
export const DEFAULT_ONBOARDING_HQ_MODE: HqMode = "coding";

/**
 * Whether the rooms entry belongs in the sidebar. Only an explicit "coding" hides it, so an
 * install that never chose keeps the entry it already has.
 */
export function hqEntryEnabled(hqMode: HqMode | undefined): boolean {
  return hqMode !== "coding";
}

export type OnboardingLanding<P> =
  | { readonly kind: "rooms" }
  | { readonly kind: "thread"; readonly projectRef: P }
  | { readonly kind: "home" };

/**
 * Where setup lands. Rooms open the room list even when a project was picked, because the
 * project is only a context there; coding opens the picked project's thread or the home.
 */
export function resolveOnboardingLanding<P>(
  hqMode: HqMode | undefined,
  projectRef: P | undefined,
): OnboardingLanding<P> {
  if (hqMode === "rooms") return { kind: "rooms" };
  if (projectRef !== undefined) return { kind: "thread", projectRef };
  return { kind: "home" };
}
