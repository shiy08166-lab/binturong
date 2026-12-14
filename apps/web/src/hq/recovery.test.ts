import { describe, expect, it } from "vite-plus/test";

import { hqRecoveryBanner, hqRoomRecovery } from "./recovery";

const base = {
  roomKind: "group",
  hasConnectionError: false,
  historyError: null,
} as const;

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
    const unavailable = hqRoomRecovery({ ...base, status: "deleted", sessionLost: true });
    expect(unavailable.phase).toBe("unavailable");
  });

  // The server answers "not found" both for a thread that was never created and for one that
  // was deleted; what it means depends on the room, not on the status.
  it("reads a missing thread as a room waiting for its first message", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "deleted" });
    expect(snapshot.phase).toBe("new");
    expect(snapshot.needsResync).toBe(false);
    const banner = hqRecoveryBanner(snapshot);
    expect(banner.label).toBe(null);
    expect(banner.actionLabel).toBe(null);
  });

  it("reads a missing thread in a direct room as a contact that is not connected yet", () => {
    const snapshot = hqRoomRecovery({ ...base, roomKind: "direct", status: "deleted" });
    expect(snapshot.phase).toBe("unbound");
    expect(snapshot.needsResync).toBe(false);
    const banner = hqRecoveryBanner(snapshot);
    expect(banner.label).not.toBe(null);
    expect(banner.detail).not.toBe(null);
    expect(banner.actionLabel).toBe(null);
  });

  it("treats a lost session as unavailable whichever kind of room it is", () => {
    expect(
      hqRoomRecovery({ ...base, roomKind: "direct", status: "deleted", sessionLost: true }).phase,
    ).toBe("unavailable");
  });

  it("surfaces a history load error as a resynced-able view", () => {
    const snapshot = hqRoomRecovery({ ...base, status: "live", historyError: "boom" });
    expect(snapshot.needsResync).toBe(true);
    expect(snapshot.reason).toBe("history-error");
    expect(hqRecoveryBanner(snapshot).actionLabel).not.toBe(null);
  });
});
