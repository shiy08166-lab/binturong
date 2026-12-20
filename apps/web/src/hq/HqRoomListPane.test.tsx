import { renderToStaticMarkup } from "react-dom/server";
import { GTProvider, initializeGT } from "gt-react";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  hqRegistryAppendMessage,
  hqRegistryMarkRead,
  type HqMessageSetting,
  type HqRegistry,
} from "@t3tools/contracts";

import { HqRoomListPane } from "../components/hq/HqRoomListPane";
import { HqStreamPane } from "../components/hq/HqStreamPane";
import { offlineDeliveryHint } from "./chat";
import type { HqRecoverySnapshot } from "./recovery";
import {
  HQ_AGENTS,
  HQ_GROUP_ROOM,
  hqRegistryToEditable,
  resolveHqRegistry,
  type HqRegistryView,
} from "./registry";

const NOW = new Date("2026-12-07T15:30:00.000Z").getTime();

/** A row a contact wrote into the group room. */
function contactRow(
  partial: Pick<HqMessageSetting, "id" | "body"> & Partial<HqMessageSetting>,
): HqMessageSetting {
  return {
    roomId: "group",
    authorKey: "dsh",
    kind: "text",
    mentions: [],
    createdAt: NOW - 60_000,
    delivery: "sent",
    attention: false,
    ...partial,
  };
}

function registryWith(rows: readonly HqMessageSetting[]): HqRegistryView {
  let registry: HqRegistry = hqRegistryToEditable(null);
  for (const row of rows) registry = hqRegistryAppendMessage(registry, row);
  return resolveHqRegistry(registry);
}

function renderList(
  registry: HqRegistryView,
  initialTab: "messages" | "contacts" = "messages",
): string {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <HqRoomListPane
        registry={registry}
        onlineKeys={new Set()}
        selectedRoomId="group"
        pinnedRoomIds={new Set()}
        machineLabels={new Map<string, string>()}
        onTogglePin={() => undefined}
        onSelectRoom={() => undefined}
        onOpenDirectRoom={() => undefined}
        onCreateGroup={() => undefined}
        management={null}
        now={NOW}
        initialTab={initialTab}
      />
    </GTProvider>,
  );
}

const LIVE_RECOVERY = {
  phase: "live",
  needsResync: false,
  reason: null,
} as unknown as HqRecoverySnapshot;

// `<T>` reads GT's config singleton; English is the source text, so no catalog is loaded.
beforeAll(() => {
  initializeGT({ defaultLocale: "en", locales: ["en"], loadTranslations: async () => ({}) });
});

describe("HqRoomListPane", () => {
  it("shows an unread badge that clears once the room is marked read", () => {
    const first = contactRow({ id: "a1", body: "first" });
    const second = contactRow({ id: "a2", body: "second", createdAt: NOW - 30_000 });
    expect(renderList(registryWith([first, second]))).toContain('data-hq-unread="2"');

    let registry: HqRegistry = hqRegistryAppendMessage(hqRegistryToEditable(null), first);
    registry = hqRegistryAppendMessage(registry, second);
    registry = hqRegistryMarkRead(registry, "group", second.id);
    const html = renderList(resolveHqRegistry(registry));
    expect(html).not.toContain("data-hq-unread=");
    expect(html).toContain("second");
  });

  it("marks a room with unread mentions of the user", () => {
    const row = contactRow({
      id: "m1",
      body: "@user please review",
      kind: "mention",
      mentions: ["user"],
    });
    expect(renderList(registryWith([row]))).toContain("data-hq-unread-mentions");
  });

  it("lists what waits for the user above the rooms", () => {
    const mention = contactRow({
      id: "m2",
      body: "@user please review",
      kind: "mention",
      mentions: ["user"],
    });
    let registry: HqRegistry = hqRegistryAppendMessage(hqRegistryToEditable(null), mention);
    registry = {
      ...registry,
      tasks: [{ id: "t1", title: "Fix the flaky test", roomId: "group", status: "failed" }],
    };
    const html = renderList(resolveHqRegistry(registry));
    expect(html).toContain('data-hq-inbox-count="2"');
    expect(html).toContain('data-hq-inbox-kind="mention"');
    expect(html).toContain('data-hq-inbox-kind="failed"');
    expect(html.indexOf("data-hq-inbox")).toBeLessThan(html.indexOf('data-hq-room="group"'));
  });

  it("shows who is working from the task board, apart from who is online", () => {
    let registry: HqRegistry = hqRegistryToEditable(null);
    registry = {
      ...registry,
      tasks: [
        {
          id: "t1",
          title: "Fix the flaky test",
          roomId: "group",
          status: "running",
          agentKey: "dsh",
        },
        { id: "t2", title: "Add the inbox", roomId: "group", status: "running", agentKey: "dsh" },
        {
          id: "t3",
          title: "Write the notes",
          roomId: "group",
          status: "running",
          agentKey: "claude",
        },
        { id: "t4", title: "Review", roomId: "group", status: "proposed", agentKey: "codex" },
      ],
    };
    const view = resolveHqRegistry(registry);

    const rooms = renderList(view);
    expect(rooms).toContain('data-hq-running-total="3"');
    expect(rooms).toContain('data-hq-running="3"');

    // Nobody is online here, so "working" can only come from the running tasks.
    const contacts = renderList(view, "contacts");
    expect(contacts).toMatch(/data-hq-contact="dsh"(?: [^>]*)* data-hq-working="2"/);
    expect(contacts).toMatch(/data-hq-contact="claude"(?: [^>]*)* data-hq-working="1"/);
    expect(contacts).toMatch(/data-hq-contact="codex"(?![^>]*data-hq-working)/);
    expect(contacts).toContain("Working ×2");

    expect(renderList(registryWith([]))).not.toContain("data-hq-running");
  });

  it("shows no inbox while nothing waits for the user", () => {
    expect(renderList(registryWith([]))).not.toContain("data-hq-inbox");
  });
});

describe("HqStreamPane header", () => {
  it("tells how many members are offline instead of blocking the composer", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <HqStreamPane
          room={HQ_GROUP_ROOM}
          agent={undefined}
          memberCount={4}
          moderatorName="Binturong"
          health={{ kind: "online", label: "online" }}
          recovery={LIVE_RECOVERY}
          onResync={() => undefined}
          onRestartSession={() => undefined}
          offlineHint={offlineDeliveryHint(HQ_GROUP_ROOM, new Set())}
          typingKeys={new Set()}
          items={[]}
          agents={HQ_AGENTS}
          attentionBanner={undefined}
          retractableIds={new Set()}
          tasks={[]}
          replyPreviewFor={() => undefined}
          onMarkAttentionRead={() => undefined}
          onRetract={() => undefined}
          onResend={() => undefined}
          onOpenTask={() => undefined}
          onTaskAction={undefined}
          reassignCandidates={undefined}
          addCandidates={undefined}
          onReply={undefined}
          questionAnswers={undefined}
          onAnswerQuestion={undefined}
          replyTo={undefined}
          onCancelReply={undefined}
          dispatchLabel={undefined}
          draft=""
          onDraftChange={() => undefined}
          onSend={() => undefined}
          sending={false}
          sendError={undefined}
          sendBlocked={false}
          blockedPlaceholder=""
          detailsToggle={null}
          backToggle={null}
          onOpenPanorama={() => undefined}
          streamRef={{ current: null }}
          onStreamScroll={() => undefined}
          locale="en-US"
          now={NOW}
        />
      </GTProvider>,
    );
    expect(html).toContain("4 members offline, delivered when they are back");
    expect(html).toContain("data-hq-member-count");
    expect(html).toContain("data-hq-composer");
  });
});
