import { Radio } from "lucide-react";
import { msg, T, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import { type ReactNode, type RefObject } from "react";

import type { HqMessageSetting } from "@t3tools/contracts";

import {
  groupMessagesByDay,
  hqStreamItemTime,
  taskForRow,
  type HqDeliveryHint,
  type HqStreamItem,
} from "../../hq/chat";
import type { HqHealth } from "../../hq/model";
import { hqRecoveryBanner, type HqRecoverySnapshot } from "../../hq/recovery";
import type { HqAgent, HqRoom, HqTask } from "../../hq/registry";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { HqRoomAvatar } from "./HqAvatar";
import { HqComposer, type HqComposerSubmitOptions } from "./HqComposer";
import { HqMessageRow, HqThreadEntryRow, type HqTaskCardActionHandler } from "./HqMessageRow";

function healthDotClass(health: HqHealth): string {
  switch (health.kind) {
    case "online":
      return "bg-success";
    case "offline":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/40";
  }
}

/**
 * Preview for the steering bar: the row being replied to, named the same way
 * reply rows name their parent ("author: body"). Unlike replyPreviewFor, which
 * resolves a row's own replyToId, this reads the target row directly.
 */
function steerPreviewFor(row: HqMessageSetting, agents: readonly HqAgent[]): string {
  const author =
    row.authorKey === "user"
      ? m(msg("You"))
      : row.authorKey === "host" || row.authorKey === "system"
        ? m(msg("Binturong"))
        : (agents.find((agent) => agent.key === row.authorKey)?.shortName ?? row.authorKey);
  return `${author}: ${row.body.slice(0, 80) || row.id}`;
}

export function HqStreamPane(props: {
  readonly room: HqRoom;
  readonly agent: HqAgent | undefined;
  readonly memberCount: number;
  readonly moderatorName: string;
  readonly health: HqHealth;
  readonly recovery: HqRecoverySnapshot;
  readonly onResync: () => void;
  readonly onRestartSession: () => void;
  readonly offlineHint: HqDeliveryHint;
  readonly typingKeys: ReadonlySet<string>;
  readonly items: readonly HqStreamItem[];
  readonly agents: readonly HqAgent[];
  readonly attentionBanner: HqMessageSetting | undefined;
  readonly retractableIds: ReadonlySet<string>;
  readonly tasks: readonly HqTask[];
  /** Card-level task actions; undefined hides the action row on task cards. */
  readonly onTaskAction: HqTaskCardActionHandler | undefined;
  /** Contacts eligible for the card's reassign picker (room members). */
  readonly reassignCandidates: readonly HqAgent[] | undefined;
  /** Contacts eligible for the card's add-to-room picker (not yet in the room). */
  readonly addCandidates: readonly HqAgent[] | undefined;
  readonly replyPreviewFor: (row: HqMessageSetting) => string | undefined;
  readonly onMarkAttentionRead: (row: HqMessageSetting) => void;
  readonly onRetract: (row: HqMessageSetting) => void;
  readonly onResend: (row: HqMessageSetting) => void;
  readonly onOpenTask: (task: HqTask | undefined) => void;
  /** Reply on a row: queues steering for the next round instead of plain chat. */
  readonly onReply: ((row: HqMessageSetting) => void) | undefined;
  /** The user's answer rows to question cards, keyed by the question row id. */
  readonly questionAnswers: ReadonlyMap<string, HqMessageSetting> | undefined;
  /** Answers a question card's choice; undefined hides the answering affordance. */
  readonly onAnswerQuestion:
    | ((row: HqMessageSetting, optionIds: readonly string[]) => void)
    | undefined;
  /** The row being replied to; renders the steering bar above the composer. */
  readonly replyTo: HqMessageSetting | undefined;
  readonly onCancelReply: (() => void) | undefined;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: (
    text: string,
    mentions: readonly string[],
    options?: HqComposerSubmitOptions,
  ) => void | Promise<void>;
  /** Defined in group rooms only: the explicit dispatch trigger button. */
  readonly dispatchLabel: string | undefined;
  readonly sending: boolean;
  readonly sendError: string | undefined;
  readonly sendBlocked: boolean;
  readonly blockedPlaceholder: string;
  readonly detailsToggle: ReactNode;
  readonly backToggle: ReactNode;
  readonly onOpenPanorama: () => void;
  readonly streamRef: RefObject<HTMLDivElement | null>;
  readonly onStreamScroll: () => void;
  readonly locale: string;
  readonly now: number;
}) {
  const {
    room,
    agent,
    memberCount,
    moderatorName,
    health,
    recovery,
    onResync,
    onRestartSession,
    offlineHint,
    typingKeys,
    items,
    agents,
    attentionBanner,
    retractableIds,
    tasks,
    onTaskAction,
    reassignCandidates,
    addCandidates,
    replyPreviewFor,
    onMarkAttentionRead,
    onRetract,
    onResend,
    onOpenTask,
    onReply,
    questionAnswers,
    onAnswerQuestion,
    replyTo,
    onCancelReply,
    draft,
    onDraftChange,
    onSend,
    dispatchLabel,
    sending,
    sendError,
    sendBlocked,
    blockedPlaceholder,
    detailsToggle,
    backToggle,
    streamRef,
    onStreamScroll,
    locale,
    now,
  } = props;
  const gt = useGT();
  const banner = recovery.needsResync ? hqRecoveryBanner(recovery) : undefined;
  // A direct room whose contact has no seat yet is not stale, so it has no refetch: it only
  // needs to say why nothing can be sent.
  const unboundNotice = recovery.phase === "unbound" ? hqRecoveryBanner(recovery) : undefined;
  const typingNames = agents
    .filter((candidate) => typingKeys.has(candidate.key))
    .map((c) => c.shortName);
  const groups = groupMessagesByDay(
    items.map((item) => ({ item, createdAt: hqStreamItemTime(item) })),
    locale,
    now,
  );

  return (
    <section
      className="flex h-full min-h-0 flex-1 flex-col"
      aria-label={room.name}
      data-hq-stream-pane
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        {backToggle}
        <HqRoomAvatar room={room} agent={agent} className="size-7 [&>span:first-child]:size-7" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold">{room.name}</h2>
            <span className="text-muted-foreground truncate text-xs" data-hq-member-count>
              {gt("{count, plural, one {{count} member} other {{count} members}}", {
                count: memberCount,
              })}
            </span>
            <span
              className={cn("inline-block size-2 shrink-0 rounded-full", healthDotClass(health))}
              role="img"
              aria-label={health.label}
              data-hq-health={health.kind}
            />
          </div>
          <p className="text-muted-foreground truncate text-xs" data-hq-moderator>
            {agent ? `${agent.model} · ` : ""}
            {gt("Moderated by {name}", { name: moderatorName })}
            {offlineHint.count > 0 ? ` · ${offlineHint.label}` : ""}
            {health.detail && health.kind !== "online" ? ` · ${health.detail}` : ""}
            {health.kind !== "online" ? ` · ${health.label}` : ""}
          </p>
        </div>
        {detailsToggle}
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="hidden xl:inline-flex"
          aria-label={m(msg("Conversation panorama"))}
          data-hq-panorama-entry
          onClick={props.onOpenPanorama}
        >
          <Radio />
        </Button>
      </header>

      {recovery.phase === "unbound" ? (
        <div
          role="status"
          className="text-muted-foreground border-b bg-muted/60 px-3 py-1 text-xs"
          data-hq-unbound
        >
          <span className="flex-1 truncate">
            {unboundNotice?.label}
            {unboundNotice?.detail ? ` · ${unboundNotice.detail}` : null}
          </span>
        </div>
      ) : null}
      {recovery.phase === "unavailable" ? (
        <div
          role="alert"
          className="text-muted-foreground flex items-center gap-2 border-b bg-muted/60 px-3 py-1 text-xs"
          data-hq-unavailable
        >
          <span className="flex-1 truncate">
            <T>
              This room's session was deleted. Start a new one to keep chatting; the message log
              stays.
            </T>
          </span>
          <Button
            type="button"
            size="compact"
            variant="outline"
            onClick={onRestartSession}
            data-hq-restart
          >
            <T>Start a new session</T>
          </Button>
        </div>
      ) : null}
      {banner ? (
        <div
          role="status"
          className="border-b bg-muted/60 text-muted-foreground flex items-center gap-2 px-3 py-1 text-xs"
          data-hq-recovery
        >
          <span className="flex-1 truncate">
            {banner.label}
            {banner.detail ? ` · ${banner.detail}` : null}
          </span>
          {banner.actionLabel ? (
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={onResync}
              data-hq-resync
            >
              {banner.actionLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
      {health.kind === "offline" && !banner ? (
        <div
          role="alert"
          className="border-b bg-destructive/10 text-destructive px-3 py-1 text-xs"
          data-hq-offline
        >
          {health.detail ?? health.label}
        </div>
      ) : null}

      {attentionBanner ? (
        <div
          role="alert"
          className="border-b border-warning/40 bg-warning-surface px-3 py-1.5 text-xs"
          data-hq-attention-banner={attentionBanner.id}
        >
          <div className="flex items-start gap-2">
            <Badge size="sm" variant="warning" className="shrink-0">
              <T>Needs you</T>
            </Badge>
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
              {attentionBanner.body}
            </span>
            <Button
              type="button"
              size="compact"
              variant="outline"
              className="shrink-0"
              onClick={() => onMarkAttentionRead(attentionBanner)}
              data-hq-attention-read
            >
              <T>Mark as read</T>
            </Button>
          </div>
        </div>
      ) : null}

      <div
        ref={streamRef}
        role="log"
        aria-label={m(msg("HQ conversation"))}
        onScroll={onStreamScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
        data-hq-timeline
      >
        {items.length === 0 ? (
          <p className="text-muted-foreground py-10 text-center text-sm">
            <T>No messages yet. Say hello when you are ready.</T>
          </p>
        ) : null}
        {groups.map((group) => (
          <div key={group.label} className="flex flex-col gap-1.5">
            <div className="flex justify-center py-1">
              <span
                className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-2xs"
                data-hq-day-separator
              >
                {group.label}
              </span>
            </div>
            {group.rows.map(({ item }) =>
              item.source === "ledger" ? (
                <HqMessageRow
                  key={`ledger-${item.row.id}`}
                  row={item.row}
                  agents={agents}
                  tasks={tasks}
                  task={item.row.kind === "task" ? taskForRow(item.row, tasks) : undefined}
                  questionAnswer={
                    item.row.question === undefined ? undefined : questionAnswers?.get(item.row.id)
                  }
                  now={now}
                  onAnswerQuestion={onAnswerQuestion}
                  replyPreview={replyPreviewFor(item.row)}
                  retractable={retractableIds.has(item.row.id)}
                  onResend={onResend}
                  onRetract={onRetract}
                  onMarkRead={onMarkAttentionRead}
                  onOpenTask={() => onOpenTask(taskForRow(item.row, tasks))}
                  onTaskAction={onTaskAction}
                  reassignCandidates={reassignCandidates}
                  addCandidates={addCandidates}
                  onReply={onReply}
                />
              ) : (
                <HqThreadEntryRow
                  key={`thread-${item.entry.id}`}
                  entry={item.entry}
                  agents={agents}
                />
              ),
            )}
          </div>
        ))}
        {typingKeys.size > 0 ? (
          <p
            className="text-muted-foreground mt-1 px-1 text-xs"
            data-hq-typing
            data-hq-typing-count={typingKeys.size}
          >
            {typingNames.length > 0 ? `${typingNames.join(", ")} · ` : ""}
            <T>Typing…</T>
          </p>
        ) : null}
      </div>

      <div className="shrink-0 border-t px-3 py-2">
        {replyTo !== undefined ? (
          <div
            className="text-muted-foreground mb-1.5 flex items-center gap-2 px-1 text-xs"
            data-hq-steer-bar
          >
            <span className="truncate">↩ {steerPreviewFor(replyTo, agents)}</span>
            {onCancelReply ? (
              <Button
                type="button"
                size="micro"
                variant="ghost"
                onClick={onCancelReply}
                aria-label={m(msg("Cancel reply"))}
                data-hq-steer-cancel
              >
                <T>Cancel reply</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        <HqComposer
          agents={agents}
          value={draft}
          onChange={onDraftChange}
          onSubmit={onSend}
          busy={sending}
          disabled={sendBlocked}
          placeholder={sendBlocked ? blockedPlaceholder : m(msg("Write a message"))}
          sendLabel={m(msg("Send"))}
          dispatchLabel={dispatchLabel}
          submitError={sendError}
          aria-label={m(msg("Write a message"))}
        />
      </div>
    </section>
  );
}
