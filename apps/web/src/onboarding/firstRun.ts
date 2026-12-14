import type { HqMode } from "@t3tools/contracts";

import { ensureClientSettingsHydrated, persistClientSettingsUpdate } from "../hooks/useSettings";

/**
 * Marks setup as done. The rooms choice rides along when the user made one; a gate that skips
 * setup passes nothing and leaves the mode at whatever the install already has.
 */
export async function completeOnboarding(hqMode?: HqMode): Promise<void> {
  await ensureClientSettingsHydrated();
  const onboardingCompletedAt = new Date().toISOString();
  await persistClientSettingsUpdate((current) => ({
    ...current,
    onboardingCompletedAt,
    ...(hqMode === undefined ? {} : { hqMode }),
  }));
}
