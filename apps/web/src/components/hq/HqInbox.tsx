import { useEffect, useState } from "react";
import { Inbox } from "lucide-react";
import { msg, T } from "gt-react";

import { m } from "../../i18n/messages";
import { hqWaitedLabel, type HqInboxItem, type HqInboxKind } from "../../hq/inbox";
import type { HqRegistryView } from "../../hq/registry";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const KIND_LABELS: Record<HqInboxKind, string> = {
  mention: msg("Mention"),
  attention: msg("Escalation"),
  approval: msg("Needs approval"),
  failed: msg("Failed"),
  join: msg("Join request"),
  review: msg("Cross-review"),
  question: msg("Question"),
};

const WAITED_TICK_MS = 60_000;

/** The clock behind the waited labels: re-read once a minute while something waits. */
function useWaitedClock(waiting: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- minute timer that moves the waited labels forward while something waits
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), WAITED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);
  return now;
}

/**
 * Everything that waits for the user across rooms, above the room list. An item opens
 * its room, where the cause is settled; settled items leave on their own. The number on
 * the right is how long it has waited, so the oldest nag is the one to take first.
 */
export function HqInbox(props: {
  readonly items: readonly HqInboxItem[];
  readonly registry: HqRegistryView;
  readonly onSelectRoom: (roomId: string) => void;
}) {
  const { items, registry, onSelectRoom } = props;
  const now = useWaitedClock(items.length > 0);
  if (items.length === 0) return null;
  const roomName = (roomId: string): string =>
    registry.rooms.find((room) => room.id === roomId)?.name ?? roomId;
  return (
    <details
      open
      data-hq-inbox
      data-hq-inbox-count={items.length}
      className="mx-2 mb-1 rounded-lg border border-warning/40 bg-warning-surface"
    >
      <summary
        className="flex cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium"
        data-hq-inbox-summary
      >
        <Inbox className="size-4" aria-hidden="true" />
        <T>Needs you</T>
        <Badge size="sm" variant="warning" className="ml-auto" data-hq-inbox-badge>
          {items.length}
        </Badge>
      </summary>
      <ul className="max-h-64 overflow-y-auto px-1 pb-1">
        {items.map((item) => {
          const waited = hqWaitedLabel(item.createdAt, now);
          return (
            <li key={item.id}>
              <button
                type="button"
                data-hq-inbox-item={item.id}
                data-hq-inbox-kind={item.kind}
                data-hq-inbox-waited={waited}
                onClick={() => onSelectRoom(item.roomId)}
                className="hover:bg-muted flex w-full items-start gap-2 rounded-md px-2 py-1 text-left"
              >
                <Badge size="sm" variant="outline" className="shrink-0">
                  {m(KIND_LABELS[item.kind])}
                </Badge>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{roomName(item.roomId)}</span>
                  <span className="text-muted-foreground block truncate text-xs">{item.title}</span>
                </span>
                {waited === "" ? null : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          className="text-muted-foreground shrink-0 text-xs tabular-nums"
                          data-hq-inbox-waited={waited}
                        />
                      }
                    >
                      {waited}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      <T>Waiting time</T>
                    </TooltipPopup>
                  </Tooltip>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
