import { Pin, Search, UsersRound, X } from "lucide-react";
import { msg, T, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import { useState, type ReactNode } from "react";

import { hqMessagesForRoom, hqUnreadCount, hqUnreadMentions } from "@t3tools/contracts";

import { formatRelativeTime } from "../../hq/chat";
import { hqInboxItems } from "../../hq/inbox";
import { hqDirectRoom, hqRoomTree, type HqRegistryView, type HqRoom } from "../../hq/registry";
import { hqRunningSummary } from "../../hq/running";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { HqAgentAvatar, HqRoomAvatar } from "./HqAvatar";
import { HqInbox } from "./HqInbox";

export type HqListTab = "messages" | "contacts" | "manage";

export function HqRoomListPane(props: {
  readonly registry: HqRegistryView;
  readonly onlineKeys: ReadonlySet<string>;
  readonly selectedRoomId: string | undefined;
  readonly pinnedRoomIds: ReadonlySet<string>;
  readonly onTogglePin: (roomId: string) => void;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onOpenDirectRoom: (agentKey: string) => void;
  readonly onCreateGroup: (memberKeys: readonly string[]) => void;
  /** Display names of the machines a contact may be bound to, by environment id. */
  readonly machineLabels: ReadonlyMap<string, string>;
  readonly management: ReactNode;
  readonly now: number;
  /** The section shown first; the list of rooms unless a caller needs another. */
  readonly initialTab?: HqListTab;
}) {
  const {
    registry,
    onlineKeys,
    selectedRoomId,
    pinnedRoomIds,
    onTogglePin,
    onSelectRoom,
    onOpenDirectRoom,
    onCreateGroup,
    machineLabels,
    management,
    now,
    initialTab = "messages",
  } = props;
  const [tab, setTab] = useState<HqListTab>(initialTab);
  const [query, setQuery] = useState("");
  const [selectedContacts, setSelectedContacts] = useState<ReadonlySet<string>>(new Set());
  const gt = useGT();

  const tree = hqRoomTree(registry.rooms);
  const needle = query.trim().toLowerCase();
  const inbox = hqInboxItems(registry, now);
  // "Working" comes from the task board, not from presence: a contact with a running
  // task is working even while its session shows offline.
  const running = hqRunningSummary(registry.tasks);
  const runningLabel = (count: number) =>
    gt("{count, plural, one {# task running} other {# tasks running}}", { count });

  const roomMatches = (room: HqRoom): boolean => {
    if (needle.length === 0) return true;
    if (room.name.toLowerCase().includes(needle)) return true;
    const direct =
      room.kind === "direct" ? registry.agents.find((a) => a.key === room.agentKey) : undefined;
    if (direct?.name.toLowerCase().includes(needle)) return true;
    return hqMessagesForRoom(registry.messages, room.id).some((row) =>
      row.body.toLowerCase().includes(needle),
    );
  };

  const lastActivity = (roomId: string): number =>
    hqMessagesForRoom(registry.messages, roomId).at(-1)?.createdAt ?? 0;
  const visible = tree.filter(({ room }) => roomMatches(room));
  const ordered = [
    ...visible.filter(({ room }) => pinnedRoomIds.has(room.id)),
    ...visible
      .filter(({ room }) => !pinnedRoomIds.has(room.id))
      .sort((left, right) => lastActivity(right.room.id) - lastActivity(left.room.id)),
  ];

  const toggleContact = (key: string) => {
    setSelectedContacts((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const searchLabel = m(msg("Search rooms, contacts, and messages"));

  return (
    <div className="flex h-full min-h-0 flex-col" data-hq-list-pane>
      <div className="flex flex-col gap-2 px-2 pt-2">
        <h1 className="flex items-center gap-2 px-1 text-base font-semibold">
          <T>Contacts</T>
          {running.total > 0 ? (
            <Badge
              size="sm"
              variant="info"
              className="ml-auto shrink-0"
              title={runningLabel(running.total)}
              aria-label={runningLabel(running.total)}
              data-hq-running-total={running.total}
            >
              <Spinner aria-hidden="true" />
              {running.total}
            </Badge>
          ) : null}
        </h1>
        <ToggleGroup
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            const value = next.at(-1);
            if (value === "messages" || value === "contacts" || value === "manage") setTab(value);
          }}
          aria-label={m(msg("Sections"))}
        >
          {["messages", "contacts", "manage"].map((value) => (
            <Toggle key={value} value={value} className="flex-1">
              {value === "messages" ? <T>Messages</T> : null}
              {value === "contacts" ? <T>Contacts</T> : null}
              {value === "manage" ? <T>Manage</T> : null}
            </Toggle>
          ))}
        </ToggleGroup>
        {tab === "manage" ? null : (
          <InputGroup>
            <InputGroupAddon>
              <Search className="text-muted-foreground size-3.5" aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchLabel}
              aria-label={searchLabel}
              data-hq-search
            />
            {query.length > 0 ? (
              <InputGroupAddon align="inline-end">
                <Button
                  type="button"
                  size="icon-tiny"
                  variant="ghost"
                  onClick={() => setQuery("")}
                  aria-label={m(msg("Clear search"))}
                >
                  <X />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        )}
      </div>

      {tab === "manage" ? null : (
        <HqInbox items={inbox} registry={registry} onSelectRoom={onSelectRoom} />
      )}

      {tab === "messages" ? (
        <nav className="min-h-0 flex-1 overflow-y-auto py-1" aria-label={m(msg("Rooms"))}>
          {ordered.length === 0 ? (
            <p className="text-muted-foreground px-3 py-6 text-center text-xs">
              <T>No rooms match your search.</T>
            </p>
          ) : null}
          {ordered.map(({ room, depth }) => {
            const agent =
              room.kind === "direct"
                ? registry.agents.find((a) => a.key === room.agentKey)
                : undefined;
            const rows = hqMessagesForRoom(registry.messages, room.id);
            const last = rows.at(-1);
            const unread = hqUnreadCount(registry.messages, registry.readMarks, room.id);
            const unreadMentions = hqUnreadMentions(registry.messages, registry.readMarks, room.id);
            const roomRunning = running.byRoom.get(room.id) ?? 0;
            const previewAuthor =
              last === undefined
                ? undefined
                : last.authorKey === "user"
                  ? m(msg("You"))
                  : last.authorKey === "host"
                    ? m(msg("Binturong"))
                    : (registry.agents.find((a) => a.key === last.authorKey)?.shortName ??
                      last.authorKey);
            const pinned = pinnedRoomIds.has(room.id);
            const current = selectedRoomId === room.id;
            return (
              <div
                key={room.id}
                className={cn("group relative flex items-center rounded-lg", current && "bg-muted")}
                style={depth > 0 ? { paddingLeft: `${8 + depth * 14}px` } : undefined}
              >
                <button
                  type="button"
                  data-hq-room={room.id}
                  data-hq-depth={depth}
                  aria-current={current ? "page" : undefined}
                  onClick={() => onSelectRoom(room.id)}
                  className="hover:bg-muted flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left"
                >
                  <HqRoomAvatar room={room} agent={agent} className={undefined} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span className="truncate text-sm font-medium">{room.name}</span>
                      {roomRunning > 0 ? (
                        <Badge
                          size="sm"
                          variant="info"
                          className="ml-auto shrink-0"
                          title={runningLabel(roomRunning)}
                          aria-label={runningLabel(roomRunning)}
                          data-hq-running={roomRunning}
                        >
                          <Spinner aria-hidden="true" />
                          {roomRunning}
                        </Badge>
                      ) : null}
                      {last ? (
                        <span className="text-muted-foreground ml-auto shrink-0 text-2xs">
                          {formatRelativeTime(last.createdAt, now)}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="text-muted-foreground truncate text-xs">
                        {last
                          ? last.kind === "system"
                            ? m(msg("Binturong updated the room"))
                            : `${previewAuthor}: ${last.body.slice(0, 48)}`
                          : m(msg("No messages yet"))}
                      </span>
                      {unreadMentions.length > 0 ? (
                        <Badge
                          size="sm"
                          variant="info"
                          className="ml-auto shrink-0"
                          data-hq-unread-mentions
                        >
                          @
                        </Badge>
                      ) : null}
                      {unread > 0 ? (
                        <Badge size="sm" className="ml-auto shrink-0" data-hq-unread={unread}>
                          {unread > 99 ? "99+" : unread}
                        </Badge>
                      ) : null}
                    </span>
                  </span>
                </button>
                <span
                  className={cn(
                    "absolute right-1 bottom-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100",
                    pinned && "opacity-100",
                  )}
                >
                  <Button
                    type="button"
                    size="icon-tiny"
                    variant="ghost"
                    onClick={() => onTogglePin(room.id)}
                    aria-label={pinned ? m(msg("Unpin room")) : m(msg("Pin room"))}
                    aria-pressed={pinned}
                    data-hq-pin={pinned ? "true" : "false"}
                  >
                    <Pin />
                  </Button>
                </span>
              </div>
            );
          })}
        </nav>
      ) : null}

      {tab === "contacts" ? (
        <div className="min-h-0 flex-1 overflow-y-auto py-1" data-hq-contacts>
          <div className="px-2 pb-1">
            <Button
              type="button"
              size="compact"
              variant="outline"
              className="w-full"
              disabled={selectedContacts.size < 2}
              onClick={() => {
                onCreateGroup([...selectedContacts]);
                setSelectedContacts(new Set());
              }}
              data-hq-create-group
            >
              <UsersRound />
              <T>New group</T>
            </Button>
          </div>
          {registry.agents
            .filter(
              (agent) =>
                needle.length === 0 ||
                agent.name.toLowerCase().includes(needle) ||
                agent.shortName.toLowerCase().includes(needle),
            )
            .map((agent) => {
              const online = onlineKeys.has(agent.key);
              const working = running.byAgent.get(agent.key) ?? 0;
              const checked = selectedContacts.has(agent.key);
              const direct = hqDirectRoom(registry.rooms, agent);
              const current = direct !== undefined && selectedRoomId === direct.id;
              const machine =
                agent.environmentId === undefined
                  ? null
                  : (machineLabels.get(agent.environmentId) ?? agent.environmentId);
              return (
                <div
                  key={agent.key}
                  className={cn(
                    "hover:bg-muted flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5",
                    current && "bg-muted",
                  )}
                  data-hq-contact={agent.key}
                  data-hq-online={online ? "true" : "false"}
                  data-hq-working={working > 0 ? working : undefined}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleContact(agent.key)}
                    aria-label={m(msg("Select {name} for a group"), { name: agent.name })}
                    className="size-3.5 shrink-0 accent-primary"
                    data-hq-contact-select
                  />
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    onClick={() => onOpenDirectRoom(agent.key)}
                    aria-current={current ? "page" : undefined}
                  >
                    <HqAgentAvatar agent={agent} online={online} className={undefined} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate text-sm font-medium">{agent.name}</span>
                        {working > 0 ? (
                          <Badge size="sm" variant="info" className="ml-auto shrink-0">
                            {m(msg("Working"))}
                            {working > 1 ? ` ×${working}` : null}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {agent.model} · {online ? m(msg("online")) : m(msg("offline"))}
                        {machine === null ? null : ` · ${machine}`}
                      </span>
                    </span>
                  </button>
                </div>
              );
            })}
          {registry.agents.length === 0 ? (
            <p className="text-muted-foreground px-3 py-6 text-center text-xs">
              <T>No contacts yet. Add one under Manage.</T>
            </p>
          ) : null}
        </div>
      ) : null}

      {tab === "manage" ? (
        <div className="flex min-h-0 flex-1 flex-col" data-hq-manage>
          {management}
        </div>
      ) : null}

      <div className="text-muted-foreground px-3 py-2 text-2xs">
        <T>Native seat threads. Your messages and approvals stay in Binturong.</T>
      </div>
    </div>
  );
}
