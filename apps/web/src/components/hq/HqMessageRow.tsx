import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import { msg, T } from "gt-react";
import { m } from "../../i18n/messages";
import { type ReactNode, useState } from "react";

import type { HqMessageSetting, HqTaskSetting } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { hqTaskStatusLabel, HQ_HOST_KEY, HQ_USER_KEY, mentionSpans } from "../../hq/chat";
import type { HqTimelineEntry } from "../../hq/model";
import type { HqAgent } from "../../hq/registry";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { T3AppIcon } from "../T3AppIcon";
import { HqAgentAvatar } from "./HqAvatar";

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export function hqRowTime(createdAt: number): string {
  return TIME_FORMAT.format(new Date(createdAt));
}

function actionLabel(action: HqMessageSetting["action"], target: string | undefined): string {
  const targetText = target ?? m(msg("someone"));
  switch (action) {
    case "assign":
      return m(msg("assigned a task to {target}"), { target: targetText });
    case "mute":
      return m(msg("muted {target}"), { target: targetText });
    case "auto-approve":
      return m(msg("auto-approved {target}"), { target: targetText });
    case "retry":
      return m(msg("retried {target}"), { target: targetText });
    case "escalate":
      return m(msg("escalated {target}"), { target: targetText });
    case "fallback":
      return m(msg("fell back to {target}"), { target: targetText });
    default:
      return targetText;
  }
}

/** Splits the body so every @mention becomes a highlighted span. */
function MentionText(props: {
  readonly body: string;
  readonly agents: readonly HqAgent[];
  readonly own: boolean;
}) {
  const { body, agents, own } = props;
  const spans = mentionSpans(body, agents);
  if (spans.length === 0) return <>{body}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) parts.push(body.slice(cursor, span.start));
    parts.push(
      <span
        key={span.start}
        className={own ? "font-semibold underline" : "text-warning-foreground font-medium"}
        data-hq-mention={span.key}
      >
        {body.slice(span.start, span.end)}
      </span>,
    );
    cursor = span.end;
  }
  if (cursor < body.length) parts.push(body.slice(cursor));
  return <>{parts}</>;
}

export function HqMessageRow(props: {
  readonly row: HqMessageSetting;
  readonly agents: readonly HqAgent[];
  readonly task:
    | Pick<HqTaskSetting, "status" | "branch" | "providerRef" | "worktreePath">
    | undefined;
  readonly replyPreview: string | undefined;
  readonly retractable: boolean | undefined;
  readonly onResend: ((row: HqMessageSetting) => void) | undefined;
  readonly onOpenTask: (() => void) | undefined;
  readonly onRetract: ((row: HqMessageSetting) => void) | undefined;
  readonly onMarkRead: ((row: HqMessageSetting) => void) | undefined;
}) {
  const { row, agents, task, replyPreview, retractable, onResend, onOpenTask, onRetract } = props;
  const [expanded, setExpanded] = useState(false);
  const own = row.authorKey === HQ_USER_KEY;
  const agent = agents.find((candidate) => candidate.key === row.authorKey);
  const mentionsUser = row.mentions.includes(HQ_USER_KEY);
  const time = hqRowTime(row.createdAt);

  if (row.kind === "system" && !row.attention) {
    const detail = row.action
      ? actionLabel(row.action, row.targetKey)
      : row.body.length > 0
        ? row.body
        : m(msg("updated the room"));
    return (
      <div className="my-1.5 flex justify-center" data-hq-author="system" data-hq-row-id={row.id}>
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          aria-expanded={expanded}
          className="text-muted-foreground hover:bg-muted inline-flex max-w-[90%] items-center gap-1 rounded-full px-2 py-0.5 text-xs leading-5"
          data-hq-system-row
        >
          <span className="truncate">
            · {m(msg("Binturong"))} {detail} ·
          </span>
          {expanded ? (
            <ChevronDown className="size-3 shrink-0" />
          ) : (
            <ChevronRight className="size-3 shrink-0" />
          )}
        </button>
        {expanded ? (
          <div className="bg-muted/50 text-muted-foreground ml-2 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs">
            <span>{time}</span>
            {row.targetKey ? <span> · {agent?.name ?? row.targetKey}</span> : null}
            {retractable && onRetract ? (
              <Button
                type="button"
                size="micro"
                variant="ghost"
                onClick={() => onRetract(row)}
                data-hq-retract
              >
                <T>Undo</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const bubbleClass = own
    ? "bg-brand-amber text-brand-ink"
    : row.attention
      ? "border-warning/40 bg-warning-surface text-foreground"
      : "bg-muted text-foreground";

  return (
    <div
      className={cn("flex w-full gap-2", own ? "justify-end" : "justify-start")}
      data-hq-author={row.authorKey}
      data-hq-row-id={row.id}
      data-hq-kind={row.kind}
      data-hq-attention={row.attention ? "true" : undefined}
    >
      {!own ? (
        row.authorKey === HQ_HOST_KEY || agent === undefined ? (
          <T3AppIcon className="size-8 shrink-0 rounded-full" />
        ) : (
          <HqAgentAvatar agent={agent} className={undefined} online={undefined} />
        )
      ) : null}
      <div className={cn("flex max-w-[78%] flex-col gap-0.5", own && "items-end")}>
        {!own ? (
          <div className="flex items-center gap-1.5 text-xs">
            <span className="font-medium">
              {agent?.name ?? (row.authorKey === HQ_HOST_KEY ? m(msg("Binturong")) : row.authorKey)}
            </span>
            {agent ? <span className="text-muted-foreground">{agent.model}</span> : null}
            {row.attention ? (
              <Badge size="sm" variant="warning" data-hq-attention-badge>
                <T>Needs you</T>
              </Badge>
            ) : null}
            {mentionsUser ? (
              <Badge size="sm" variant="info">
                @
              </Badge>
            ) : null}
          </div>
        ) : null}
        {replyPreview ? (
          <div
            className="text-muted-foreground max-w-full truncate pl-1 text-xs"
            data-hq-reply-preview
          >
            ↩ {replyPreview}
          </div>
        ) : null}
        {row.kind === "task" ? (
          <div className={cn("rounded-xl border px-3 py-2 text-sm", bubbleClass)} data-hq-task-card>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{row.body}</div>
              {task ? (
                <Badge size="sm" variant={task.status === "failed" ? "destructive" : "secondary"}>
                  {hqTaskStatusLabel(task.status)}
                </Badge>
              ) : null}
            </div>
            <div className="mt-1.5 flex gap-1">
              {onOpenTask ? (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  onClick={onOpenTask}
                  data-hq-open-task
                >
                  <T>View task</T>
                </Button>
              ) : null}
              {task?.branch ? (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  onClick={onOpenTask}
                  data-hq-open-branch
                >
                  <GitBranch />
                  <T>View branch</T>
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className={cn("rounded-2xl px-3 py-1.5 text-sm leading-5", bubbleClass)}>
            <MentionText body={row.body} agents={agents} own={own} />
          </div>
        )}
        <div className="text-muted-foreground flex items-center gap-1 text-2xs">
          <span>{time}</span>
          {own && row.delivery === "pending" ? <span>· {m(msg("Sending"))}</span> : null}
          {own && row.delivery === "failed" ? (
            <>
              <span className="text-destructive font-medium" data-hq-delivery="failed">
                · <T>Not delivered</T>
              </span>
              {onResend ? (
                <Button
                  type="button"
                  size="micro"
                  variant="destructive-outline"
                  onClick={() => onResend(row)}
                  data-hq-resend
                >
                  <T>Resend</T>
                </Button>
              ) : null}
            </>
          ) : null}
          {retractable && onRetract && row.attention ? (
            <Button
              type="button"
              size="micro"
              variant="ghost"
              onClick={() => onRetract(row)}
              data-hq-retract
            >
              <T>Undo</T>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** A row of the seat thread's own transcript (history and host replies the log does not cover). */
export function HqThreadEntryRow(props: {
  readonly entry: HqTimelineEntry;
  readonly agents: readonly HqAgent[];
}) {
  const { entry, agents } = props;
  const own = entry.own || entry.authorKey === HQ_USER_KEY;
  const agent = agents.find((candidate) => candidate.key === entry.authorKey);
  const at = DateTime.toEpochMillis(entry.createdAt);
  return (
    <div
      className={cn("flex w-full gap-2", own ? "justify-end" : "justify-start")}
      data-hq-author={entry.authorKey}
      data-hq-transcript-entry={entry.id}
    >
      {!own ? (
        agent === undefined ? (
          <T3AppIcon className="size-8 shrink-0 rounded-full" />
        ) : (
          <HqAgentAvatar agent={agent} className={undefined} online={undefined} />
        )
      ) : null}
      <div className={cn("flex max-w-[78%] flex-col gap-0.5", own && "items-end")}>
        {!own ? (
          <div className="flex items-center gap-1.5 text-xs">
            <span className="font-medium">{agent?.name ?? entry.authorLabel}</span>
            {agent ? <span className="text-muted-foreground">{agent.model}</span> : null}
          </div>
        ) : null}
        <div
          className={cn(
            "rounded-2xl px-3 py-1.5 text-sm leading-5",
            own ? "bg-brand-amber text-brand-ink" : "bg-muted text-foreground",
          )}
        >
          <MentionText body={entry.text} agents={agents} own={own} />
          {entry.streaming ? (
            <span
              className="text-muted-foreground ml-1 inline-block animate-pulse"
              aria-hidden="true"
            >
              ▍
            </span>
          ) : null}
        </div>
        <span className="text-muted-foreground text-2xs">{hqRowTime(at)}</span>
      </div>
    </div>
  );
}
