import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, T } from "gt-react";
import { MessagesSquare, Send, UsersRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { HqTimelineEntry } from "../../hq/model";
import {
  hqTasksForRoom,
  hqDirectAgent,
  hqDirectRoom,
  hqRoomTree,
  resolveHqRegistry,
  type HqAgent,
  type HqRegistryView,
  type HqRoom,
  type HqTask,
} from "../../hq/registry";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useHqRoomSession } from "./HqRoomSession";
const MESSAGE_LABEL = msg("Write a message");
const OFFLINE_COMPOSER_PLACEHOLDER = msg(
  "Connection interrupted. Sending is paused until the room is live again.",
);
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

function ContactAvatar({ agent, group = false }: { agent?: HqAgent | undefined; group?: boolean }) {
  if (group) {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary">
        <UsersRound className="size-4" />
      </span>
    );
  }
  return (
    <span
      className="flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white"
      style={{ backgroundColor: agent?.color ?? "#78828c" }}
      aria-hidden="true"
    >
      {agent?.shortName ?? "?"}
    </span>
  );
}

function HqRoomListItem({
  room,
  depth,
  active,
  onSelect,
  registry,
}: {
  room: HqRoom;
  depth: number;
  active: boolean;
  onSelect: (room: HqRoom) => void;
  registry: HqRegistryView;
}) {
  const environmentId = usePrimaryEnvironmentId();
  const { timeline, health } = useHqRoomSession(environmentId, room, registry.agents);
  const agent = hqDirectAgent(registry.agents, room);
  const preview = timeline.at(-1)?.text.replace(/\s+/g, " ").slice(0, 48);
  return (
    <button
      type="button"
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors",
        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
      )}
      onClick={() => onSelect(room)}
      aria-current={active ? "page" : undefined}
      data-hq-room={room.id}
      data-hq-depth={depth}
      style={depth > 0 ? { paddingLeft: `${12 + depth * 16}px` } : undefined}
    >
      <ContactAvatar agent={agent} group={room.kind === "group"} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{room.name}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {preview || m(msg("No messages yet"))}
        </span>
      </span>
      <span
        className={cn(
          "size-2 shrink-0 rounded-full",
          health.kind === "online"
            ? "bg-success"
            : health.kind === "offline"
              ? "bg-destructive"
              : "bg-muted-foreground/40",
        )}

        aria-label={health.label}
      />
    </button>
  );
}

function HqMessageRow({ entry }: { entry: HqTimelineEntry }) {
  return (
    <div
      className={cn("flex gap-2.5", entry.own && "flex-row-reverse")}
      data-hq-author={entry.authorKey}
    >
      <span
        className="mt-1 flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-semibold text-muted-foreground"
        aria-hidden="true"
      >
        {entry.own ? m(msg("You")).slice(0, 1) : entry.authorLabel.slice(0, 1)}
      </span>
      <div className={cn("flex min-w-0 max-w-[min(46rem,84%)] flex-col", entry.own && "items-end")}>
        <div className="mb-1 flex items-center gap-2 px-1 text-2xs text-muted-foreground">
          <span>{entry.authorLabel}</span>
          <time dateTime={new Date(DateTime.toEpochMillis(entry.createdAt)).toISOString()}>
            {TIME_FORMAT.format(new Date(DateTime.toEpochMillis(entry.createdAt)))}
          </time>
        </div>
        <div
          className={cn(
            "rounded-2xl px-3.5 py-2.5 text-sm leading-6 break-words whitespace-pre-wrap [overflow-wrap:anywhere]",
            entry.own ? "rounded-tr-md bg-primary/12" : "rounded-tl-md bg-muted",
          )}
        >
          {entry.text}
        </div>
      </div>
    </div>
  );
}

function HqMembers({
  onSelect,
  registry,
}: {
  onSelect: (room: HqRoom) => void;
  registry: HqRegistryView;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {registry.agents.map((agent) => {
        const room = hqDirectRoom(registry.rooms, agent);
        if (!room) return null;
        return (
          <HqMemberChip
            key={agent.key}
            agent={agent}
            room={room}
            onSelect={onSelect}
            registry={registry}
          />
        );
      })}
    </div>
  );
}

function HqMemberChip({
  agent,
  room,
  onSelect,
  registry,
}: {
  agent: HqAgent;
  room: HqRoom;
  onSelect: (room: HqRoom) => void;
  registry: HqRegistryView;
}) {
  const environmentId = usePrimaryEnvironmentId();
  const { health } = useHqRoomSession(environmentId, room, registry.agents);
  return (
    <button
      type="button"
      className="flex items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-2 py-1 text-2xs text-muted-foreground hover:bg-accent"
      onClick={() => onSelect(room)}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          health.kind === "online"
            ? "bg-success"
            : health.kind === "offline"
              ? "bg-destructive"
              : "bg-muted-foreground/40",
        )}
      />
      {agent.name}
    </button>
  );
}

function HqTasks({ tasks, onPick }: { tasks: readonly HqTask[]; onPick: (task: HqTask) => void }) {
  if (tasks.length === 0) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-1.5" data-hq-tasks>
      {tasks.map((task) => (
        <button
          key={task.id}
          type="button"
          data-hq-task={task.id}
          data-hq-task-status={task.status}
          className="flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2 py-1 text-2xs text-muted-foreground hover:bg-accent"
          onClick={() => onPick(task)}
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              task.status === "done"
                ? "bg-success"
                : task.status === "running"
                  ? "bg-primary"
                  : task.status === "failed"
                    ? "bg-destructive"
                    : task.status === "cancelled"
                      ? "bg-muted-foreground/20"
                      : "bg-muted-foreground/40",
            )}
          />
          {task.title}
        </button>
      ))}
    </div>
  );
}

function HqConversation({
  room,
  environmentId,
  agents,
  draft,
  onDraftChange,
  onResync,
}: {
  room: HqRoom;
  environmentId: EnvironmentId | null;
  agents: readonly HqAgent[];
  draft: string;
  onDraftChange: (next: string) => void;
  onResync: () => void;
}) {
  const { timeline, projection, health, recovery, recoverySnapshot } = useHqRoomSession(
    environmentId,
    room,
    agents,
  );
  const dispatch = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [followLatest, setFollowLatest] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastMessage = timeline.at(-1);
  // C4: an offline or unavailable room must not pretend to accept messages. Cached snapshots keep
  // sending enabled because dispatch targets the live thread, not the stale copy on screen.
  const sendBlocked =
    health.kind === "offline" ||
    recoverySnapshot.phase === "offline" ||
    recoverySnapshot.phase === "unavailable";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the DOM viewport with the newest native message.
  useEffect(() => {
    if (!followLatest || !lastMessage) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lastMessage, followLatest]);

  function sendMessage() {
    const text = draft.trim();
    if (!text || !environmentId || sending || sendBlocked) return;
    setSending(true);
    setSendError(null);
    // React Compiler skips a component that uses try/finally, so the outcome is settled on the
    // promise chain. Promise.resolve() turns a synchronous throw into a rejection like try did.
    return Promise.resolve()
      .then(() =>
        dispatch({
          environmentId,
          input: {
            type: "message.dispatch",
            threadId: ThreadId.make(room.threadId),
            commandId: CommandId.make(randomUUID()),
            messageId: MessageId.make(randomUUID()),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          },
        }),
      )
      .then((result) => {
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        onDraftChange("");
        setFollowLatest(true);
        inputRef.current?.focus();
      })
      .catch((error: unknown) => {
        setSendError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setSending(false));
  }

  return (
    <>
      {health.kind === "offline" ? (
        <div
          className="mx-3 mt-3 rounded-lg border border-destructive/25 bg-destructive/8 px-3 py-2 text-xs whitespace-pre-wrap text-destructive sm:mx-5"
          role="alert"
          data-hq-offline
        >
          {health.detail}
        </div>
      ) : null}
      {recovery.label ? (
        <div
          className="mx-3 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground sm:mx-5"
          role="status"
          data-hq-recovery
        >
          <span className="font-medium text-foreground">{recovery.label}</span>
          {recovery.detail ? <span className="min-w-0 flex-1">{recovery.detail}</span> : null}
          {recovery.actionLabel ? (
            <Button type="button" size="xs" variant="secondary" onClick={onResync}>
              {recovery.actionLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-5 scrollbar-gutter-both sm:px-6"
        role="log"
        aria-label={m(msg("HQ conversation"))}
        data-hq-timeline
        onScroll={(event) => {
          const element = event.currentTarget;
          setFollowLatest(element.scrollHeight - element.scrollTop - element.clientHeight < 90);
        }}
      >
        {!projection ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            <T>Loading conversation…</T>
          </p>
        ) : timeline.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-muted-foreground">
            <MessagesSquare className="size-7" />
            <p className="text-sm">
              <T>No messages yet. Say hello when you are ready.</T>
            </p>
          </div>
        ) : (
          <div className="mx-auto flex max-w-4xl flex-col gap-4">
            {timeline.map((entry) => (
              <HqMessageRow key={entry.id} entry={entry} />
            ))}
          </div>
        )}
      </div>
      <div className="shrink-0 border-t border-border/60 bg-background/70 px-3 py-3 sm:px-5">
        {sendError ? (
          <p className="mb-2 text-xs whitespace-pre-wrap text-destructive" role="alert">
            {sendError}
          </p>
        ) : null}
        <form
          className="mx-auto flex max-w-4xl items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage();
          }}
        >
          <Textarea
            ref={inputRef}
            aria-label={m(MESSAGE_LABEL)}
            placeholder={m(sendBlocked ? OFFLINE_COMPOSER_PLACEHOLDER : MESSAGE_LABEL)}
            value={draft}
            rows={1}
            className="max-h-36 min-h-10 flex-1 resize-none"
            disabled={!environmentId || sending || sendBlocked}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button
            type="submit"
            disabled={!draft.trim() || !environmentId || sending || sendBlocked}
          >
            <Send />
            <T>Send</T>
          </Button>
        </form>
      </div>
    </>
  );
}

export function HqPage({ roomId }: { roomId: string }) {
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const savedRegistry = usePrimarySettings((settings) => settings.hqRegistry);
  const registry = resolveHqRegistry(savedRegistry);
  const room = registry.rooms.find((item) => item.id === roomId) ?? registry.rooms[0]!;
  const agent = hqDirectAgent(registry.agents, room);
  const [draft, setDraft] = useState("");
  // Bumping the epoch remounts the room session, which unsubscribes and takes a fresh snapshot:
  // that is the native refetch behind "resync", and it leaves the typed draft in place.
  const [resyncEpoch, setResyncEpoch] = useState(0);
  const resync = () => setResyncEpoch((current) => current + 1);
  const roomTasks = hqTasksForRoom(registry.tasks, room.id);
  const pickTask = (task: HqTask) => setDraft("【任务】" + task.title + "\n");
  const selectRoom = (next: HqRoom) => {
    void navigate({ to: "/hq/$roomId", params: { roomId: next.id } });
  };

  return (
    <div className="flex h-full min-h-0 w-full bg-background" data-hq-page>
      <aside className="hidden w-64 shrink-0 flex-col border-r border-border/60 bg-muted/25 md:flex">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border/60 px-4">
          <MessagesSquare className="size-4 text-primary" />
          <h1 className="text-sm font-semibold">HQ</h1>
          <span className="ml-auto text-2xs text-muted-foreground">
            <T>Contacts</T>
          </span>
        </div>
        <nav
          className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2"
          aria-label={m(msg("HQ contacts"))}
        >
          {hqRoomTree(registry.rooms).map(({ room: item, depth }) => (
            <HqRoomListItem
              key={item.id}
              room={item}
              depth={depth}
              active={item.id === room.id}
              onSelect={selectRoom}
              registry={registry}
            />
          ))}
        </nav>
        <p className="border-t border-border/60 p-3 text-2xs leading-5 text-muted-foreground">
          <T>Native seat threads. Your messages and approvals stay in Binturong.</T>
        </p>
        <div className="border-t border-border/60 p-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            className="w-full justify-start"
            onClick={() => void navigate({ to: "/hq/panorama" })}
            data-hq-panorama-entry
          >
            <MessagesSquare className="size-3.5" />
            <T>Conversation panorama</T>
          </Button>
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-b border-border/60 px-3 py-3 sm:px-5">
          <div className="flex items-center gap-3">
            <ContactAvatar agent={agent} group={room.kind === "group"} />
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-sm font-semibold">{room.name}</h2>
              <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                {agent?.model ?? m(msg("Concise coordination, only when needed"))}
              </p>
            </div>
          </div>
          <nav
            className="mt-3 flex gap-1 overflow-x-auto md:hidden"
            aria-label={m(msg("HQ contacts"))}
          >
            {registry.rooms.map((item) => (
              <Button
                key={item.id}
                type="button"
                size="xs"
                variant={item.id === room.id ? "secondary" : "ghost"}
                className="shrink-0"
                onClick={() => selectRoom(item)}
              >
                {(room.parentRoomId ? m(msg("Nested")) + " " : "") + item.name}
              </Button>
            ))}
          </nav>
          {room.kind === "group" ? (
            <div className="mt-3">
              <HqMembers onSelect={selectRoom} registry={registry} />
            </div>
          ) : null}
          <HqTasks tasks={roomTasks} onPick={pickTask} />
        </header>
        <HqConversation
          key={`${room.id}:${resyncEpoch}`}
          room={room}
          environmentId={environmentId}
          agents={registry.agents}
          draft={draft}
          onDraftChange={setDraft}
          onResync={resync}
        />
      </section>
    </div>
  );
}
