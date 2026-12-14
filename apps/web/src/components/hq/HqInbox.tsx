import { Inbox } from "lucide-react";
import { msg, T } from "gt-react";

import { m } from "../../i18n/messages";
import type { HqInboxItem, HqInboxKind } from "../../hq/inbox";
import type { HqRegistryView } from "../../hq/registry";
import { Badge } from "../ui/badge";

const KIND_LABELS: Record<HqInboxKind, string> = {
  mention: msg("Mention"),
  attention: msg("Escalation"),
  approval: msg("Needs approval"),
  failed: msg("Failed"),
  join: msg("Join request"),
};

/**
 * Everything that waits for the user across rooms, above the room list. An item opens
 * its room, where the cause is settled; settled items leave on their own.
 */
export function HqInbox(props: {
  readonly items: readonly HqInboxItem[];
  readonly registry: HqRegistryView;
  readonly onSelectRoom: (roomId: string) => void;
}) {
  const { items, registry, onSelectRoom } = props;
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
        {items.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              data-hq-inbox-item={item.id}
              data-hq-inbox-kind={item.kind}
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
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
