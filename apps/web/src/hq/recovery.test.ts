import { describe, expect, it } from "vite-plus/test";

import { hqRecoveryBanner, hqRoomRecovery } from "./recovery";

const base = { hasConnectionError: false, historyError: null } as const;

describe("HQ room recovery", () => {
  it("treats a live, consistent room as needing no banner", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "live" });
    expect(snapshot.phase).toBe("live");
    expect(snapshot.needsResync).toBe(false);
    const banner = hqRecoveryBanner(snapshot);
    expect(banner.label).toBe(null);
    expect(banner.actionLabel).toBe(null);
  });

  it("shows catching-up without asking for a manual refetch", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "synchronizing" });
    expect(snapshot.phase).toBe("catching-up");
    expect(snapshot.needsResync).toBe(false);
    const banner = hqRecoveryBanner(snapshot);
    expect(banner.label).not.toBe(null);
    expect(banner.actionLabel).toBe(null);
  });

  it("marks a cached snapshot as stale and offers a refetch", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "cached" });
    expect(snapshot.phase).toBe("cached");
    expect(snapshot.needsResync).toBe(true);
    expect(snapshot.reason).toBe("cached");
    expect(hqRecoveryBanner(snapshot).actionLabel).not.toBe(null);
  });

  it("reports an interrupted connection and an unavailable room", () => {
    const offline = hqRoomRecovery({ ...base, status: "live", hasConnectionError: true });
    expect(offline.phase).toBe("offline");
    expect(offline.needsResync).toBe(true);
    const unavailable = hqRoomRecovery({ ...base, status: "deleted" });
    expect(unavailable.phase).toBe("unavailable");
  });

  it("surfaces a history load error as a resynced-able view", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "live", historyError: "boom" });
    expect(snapshot.needsResync).toBe(true);
    expect(snapshot.reason).toBe("history-error");
    expect(hqRecoveryBanner(snapshot).actionLabel).not.toBe(null);
  });
});
