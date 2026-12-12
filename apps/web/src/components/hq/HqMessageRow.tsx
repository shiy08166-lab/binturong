import { GitBranch } from "lucide-react";
import { msg, T, Var } from "gt-react";
import { m } from "../../i18n/messages";
import type { ReactNode } from "react";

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

/**
 * Short display label for a task reference (a retryOf or dependsOn id): the task's
 * title when the list can resolve it, else the id clipped for the meta line.
 */
function hqTaskRefLabel(id: string, tasks: readonly HqTaskSetting[] | undefined): string {
  const found = tasks?.find((task) => task.id === id);
  return found?.title ?? (id.length > 16 ? `${id.slice(0, 16)}…` : id);
}

/** Retry chain and dispatch-origin context of a task row, rendered under the card body. */
function HqTaskMeta(props: {
  readonly task: Pick<HqTaskSetting, "attempt" | "retryOf" | "dependsOn" | "dispatchOrigin">;
  readonly tasks: readonly HqTaskSetting[] | undefined;
}) {
  const { task, tasks } = props;
  const attempt = task.attempt ?? 1;
  const retryLabel = task.retryOf === undefined ? undefined : hqTaskRefLabel(task.retryOf, tasks);
  const dependsOn = task.dependsOn ?? [];
  if (
    attempt <= 1 &&
    retryLabel === undefined &&
    dependsOn.length === 0 &&
    task.dispatchOrigin === undefined
  ) {
    return null;
  }
  return (
    <div className="text-muted-foreground mt-1.5 flex flex-wrap gap-x-2 text-2xs" data-hq-task-meta>
      {attempt > 1 ? (
        <span data-hq-task-attempt>
          <T>
            Attempt <Var>{attempt}</Var>
          </T>
        </span>
      ) : null}
      {retryLabel !== undefined ? (
        <span data-hq-task-retry-of={task.retryOf}>
          <T>
            Retry of <Var>{retryLabel}</Var>
          </T>
        </span>
      ) : null}
      {dependsOn.length > 0 ? (
        <span data-hq-task-depends-on>
          <T>
            After <Var>{dependsOn.map((id) => hqTaskRefLabel(id, tasks)).join(", ")}</Var>
          </T>
        </span>
      ) : null}
      {task.dispatchOrigin !== undefined ? (
        <span data-hq-task-origin={task.dispatchOrigin}>
          <T>
            via <Var>{task.dispatchOrigin}</Var>
          </T>
        </span>
      ) : null}
    </div>
  );
}

export function HqMessageRow(props: {
  readonly row: HqMessageSetting;
  readonly agents: readonly HqAgent[];
  readonly task:
    | Pick<
        HqTaskSetting,
        | "status"
        | "branch"
        | "providerRef"
        | "worktreePath"
        | "attempt"
        | "retryOf"
        | "dependsOn"
        | "dispatchOrigin"
      >
    | undefined;
  /** The room's tasks, so retry/dependency ids can render as titles. */
  readonly tasks: readonly HqTaskSetting[] | undefined;
  readonly replyPreview: string | undefined;
  readonly retractable: boolean | undefined;
  readonly onResend: ((row: HqMessageSetting) => void) | undefined;
  readonly onOpenTask: (() => void) | undefined;
  readonly onRetract: ((row: HqMessageSetting) => void) | undefined;
  readonly onMarkRead: ((row: HqMessageSetting) => void) | undefined;
}) {
  const { row, agents, task, tasks, replyPreview, retractable, onResend, onOpenTask, onRetract } =
    props;
  const own = row.authorKey === HQ_USER_KEY;
  const agent = agents.find((candidate) => candidate.key === row.authorKey);
  const mentionsUser = row.mentions.includes(HQ_USER_KEY);
  const time = hqRowTime(row.createdAt);
  const isSystem = row.kind === "system";
  // A moderator record often carries no body at all — its action and target are the text.
  const systemText = isSystem
    ? row.action
      ? actionLabel(
          row.action,
          agents.find((candidate) => candidate.key === row.targetKey)?.name ?? row.targetKey,
        )
      : row.body.length > 0
        ? row.body
        : m(msg("updated the room"))
    : row.body;

  const bubbleClass = own
    ? "bg-brand-amber text-brand-ink"
    : row.attention
      ? "border-warning/40 bg-warning-surface text-foreground"
      : isSystem
        ? "bg-muted text-muted-foreground text-xs leading-4"
        : "bg-muted text-foreground";

  return (
    <div
      className={cn("flex w-full gap-2", own ? "justify-end" : "justify-start")}
      data-hq-author={row.authorKey}
      data-hq-row-id={row.id}
      data-hq-kind={row.kind}
      data-hq-attention={row.attention ? "true" : undefined}
      {...(isSystem ? { "data-hq-system-row": true } : {})}
    >
      {!own && !isSystem ? (
        row.authorKey === HQ_HOST_KEY || agent === undefined ? (
          <T3AppIcon className="size-8 shrink-0 rounded-full" />
        ) : (
          <HqAgentAvatar agent={agent} className={undefined} online={undefined} />
        )
      ) : null}
      <div className={cn("flex max-w-[78%] flex-col gap-0.5", own && "items-end")}>
        {!own && !isSystem ? (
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
        {isSystem && row.attention ? (
          <Badge size="sm" variant="warning" data-hq-attention-badge>
            <T>Needs you</T>
          </Badge>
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
            {task ? <HqTaskMeta task={task} tasks={tasks} /> : null}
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
        ) : row.kind === "activity" ? (
          <div
            className={cn("rounded-lg px-3 py-2 font-mono text-xs leading-4", bubbleClass)}
            data-hq-activity-row
          >
            <MentionText body={row.body} agents={agents} own={own} />
          </div>
        ) : (
          <div className={cn("rounded-2xl px-3 py-1.5 text-sm leading-5", bubbleClass)}>
            <MentionText body={systemText} agents={agents} own={own} />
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
