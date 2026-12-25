import {
  ArrowLeftRight,
  Ban,
  GitBranch,
  Info,
  RotateCcw,
  Search,
  Settings2,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { msg, T, useGT, Var } from "gt-react";
import { m } from "../../i18n/messages";
import { useState } from "react";

import {
  hqModeratorRecords,
  hqRoomModeratorKey,
  type HqJoinPolicy,
  type HqMessageSetting,
  type HqReviewFinding,
  type HqReviewVerdict,
} from "@t3tools/contracts";

import { hqCrossReviewCard, hqTaskKind, type HqCrossReviewCard } from "../../hq/crossReview";
import { hqTaskStatusLabel, retractableRecords, taskForRow } from "../../hq/chat";
import { hqModeratorFailureForTask } from "../../hq/inbox";
import {
  hqTasksForRoom,
  type HqAgent,
  type HqRegistryView,
  type HqRoom,
  type HqTask,
} from "../../hq/registry";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { HqAgentAvatar } from "./HqAvatar";
import { hqArchiveHitPreview, hqArchiveMatches, hqTaskDependencyTree } from "./HqDetailsPane.logic";
import { hqRowTime } from "./HqMessageRow";

export type HqDetailsTab = "members" | "tasks" | "records";

const JOIN_POLICY_LABELS: Readonly<Record<HqJoinPolicy, string>> = {
  invite: msg("Invite only"),
  whitelist: msg("Whitelist"),
  open: msg("Open"),
};

const ACTION_LABELS: Readonly<Record<NonNullable<HqMessageSetting["action"]>, string>> = {
  mute: msg("Muted"),
  "auto-approve": msg("Auto-approved"),
  assign: msg("Assigned"),
  retry: msg("Retried"),
  escalate: msg("Escalated"),
  fallback: msg("Fallback"),
};

const ARCHIVE_SEARCH_LABEL = msg("Search the room log");

/** Verdict chip text of a cross-review consensus card. */
const REVIEW_VERDICT_LABELS: Readonly<Record<HqReviewVerdict, string>> = {
  pending: msg("In review"),
  approve: msg("Approved"),
  request_changes: msg("Changes requested"),
  unresolved: msg("No consensus"),
  skipped: msg("Not re-reviewed"),
};

/** Severity chip text of a cross-review finding. */
const REVIEW_SEVERITY_LABELS: Readonly<Record<HqReviewFinding["severity"], string>> = {
  blocker: msg("Blocker"),
  major: msg("Major"),
  minor: msg("Minor"),
};

/** Kind badge text of a pipeline task, with its round when it has one. */
function hqPipelineKindLabel(task: HqTask): string | null {
  const kind = hqTaskKind(task);
  if (kind === "review") {
    return task.reviewRound === undefined
      ? m(msg("Review"))
      : m(msg("Review, round {round}"), { round: task.reviewRound });
  }
  if (kind === "fix") {
    return task.reviewRound === undefined
      ? m(msg("Fix"))
      : m(msg("Fix, round {round}"), { round: task.reviewRound });
  }
  return null;
}

/** A pending dangerous task action, held until its confirm dialog resolves. */
type HqTaskConfirm = { readonly kind: "cancel" | "reassign"; readonly task: HqTask };

function roleGroups(room: HqRoom, registry: HqRegistryView, moderatorKey: string) {
  const agents = registry.agents;
  if (room.kind === "direct") {
    const direct = agents.find((agent) => agent.key === room.agentKey);
    return {
      moderators: [] as HqAgent[],
      members: direct ? [direct] : [],
      observers: [] as HqAgent[],
    };
  }
  const owner = agents.find((agent) => agent.key === room.ownerKey);
  const moderator = agents.find((agent) => agent.key === moderatorKey);
  const moderators = [owner, moderator].filter(
    (agent, index, all): agent is HqAgent => agent !== undefined && all.indexOf(agent) === index,
  );
  const observers = (room.observerKeys ?? []).flatMap((key) =>
    agents.filter((agent) => agent.key === key),
  );
  const members = room.memberKeys.flatMap((key) =>
    agents.filter(
      (agent) => agent.key === key && !moderators.includes(agent) && !observers.includes(agent),
    ),
  );
  return { moderators, members, observers };
}

function currentTaskFor(
  registry: HqRegistryView,
  room: HqRoom,
  agentKey: string,
): HqTask | undefined {
  return registry.tasks.find(
    (task) =>
      task.roomId === room.id &&
      task.agentKey === agentKey &&
      (task.status === "running" || task.status === "waiting_approval"),
  );
}

/** Display title for a referenced task id; unknown ids stay clipped refs, never guesses. */
function hqTaskRefLabel(id: string, tasks: readonly HqTask[]): string {
  const found = tasks.find((task) => task.id === id);
  return found?.title ?? (id.length > 16 ? `${id.slice(0, 16)}…` : id);
}

export function HqDetailsPane(props: {
  readonly registry: HqRegistryView;
  readonly room: HqRoom;
  readonly onlineKeys: ReadonlySet<string>;
  readonly tab: HqDetailsTab;
  readonly onTabChange: (tab: HqDetailsTab) => void;
  readonly onPickTask: (task: HqTask) => void;
  readonly onOpenBranch: (task: HqTask) => void;
  /** Re-run a failed task as a new attempt; the caller owns the retryOf chain (AC-19). */
  readonly onRetryTask?: (task: HqTask) => void;
  /** Hand the task to another member; running work is cancelled and re-dispatched (AC-06). */
  readonly onReassignTask?: (task: HqTask, agentKey: string) => void;
  /** Give up on automation for this task and page the user (AC-19). */
  readonly onEscalateTask?: (task: HqTask) => void;
  /** Stop the task's isolated thread; destructive, so it asks first. */
  readonly onCancelTask?: (task: HqTask) => void;
  readonly onRetract: (record: HqMessageSetting) => void;
  readonly onRenameRoom: (name: string) => void;
  readonly onSetRoomOwner: (agentKey: string | undefined) => void;
  readonly onSetJoinPolicy: (policy: HqJoinPolicy) => void;
  readonly onLeaveRoom: () => void;
}) {
  const { registry, room, onlineKeys, tab, onTabChange, onPickTask, onOpenBranch, onRetract } =
    props;
  const gt = useGT();
  const [rename, setRename] = useState(room.name);
  const [archiveQuery, setArchiveQuery] = useState("");
  const [confirm, setConfirm] = useState<HqTaskConfirm | null>(null);
  const [reassignKey, setReassignKey] = useState<string | null>(null);
  const moderatorKey = hqRoomModeratorKey(registry, room);
  const moderatorName =
    moderatorKey === "host"
      ? m(msg("Binturong"))
      : (registry.agents.find((agent) => agent.key === moderatorKey)?.name ?? moderatorKey);
  const groups = roleGroups(room, registry, moderatorKey);
  const tasks = hqTasksForRoom(registry.tasks, room.id);
  const tree = hqTaskDependencyTree(tasks);
  const records = hqModeratorRecords(registry.messages, room.id);
  const retractable = retractableRecords(records, registry.messages);
  const isGroup = room.kind === "group";
  const roomRows = registry.messages.filter((row) => row.roomId === room.id);
  const archiveHits = hqArchiveMatches(roomRows, archiveQuery);
  const closeConfirm = () => {
    setConfirm(null);
    setReassignKey(null);
  };

  const section = (title: string, agents: readonly HqAgent[]) =>
    agents.length === 0 ? null : (
      <div key={title} className="px-2 pt-2">
        <p className="text-muted-foreground px-1 pb-1 text-2xs font-medium tracking-wide uppercase">
          {title}
        </p>
        {agents.map((agent) => {
          const online = onlineKeys.has(agent.key);
          const task = currentTaskFor(registry, room, agent.key);
          return (
            <div
              key={agent.key}
              className="flex items-center gap-2 rounded-lg px-1 py-1"
              data-hq-member={agent.key}
            >
              <HqAgentAvatar
                agent={agent}
                online={online}
                className="size-7 [&>span:first-child]:size-7"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{agent.name}</span>
                <span className="text-muted-foreground block truncate text-xs">
                  {task ? task.title : agent.model}
                </span>
              </span>
              {agent.key === moderatorKey ? (
                <Badge size="sm" variant="label" data-hq-moderator-badge>
                  <T>Moderator</T>
                </Badge>
              ) : null}
            </div>
          );
        })}
      </div>
    );

  const taskMeta = (task: HqTask) => {
    const attempt = task.attempt ?? 1;
    const retryLabel = task.retryOf === undefined ? undefined : hqTaskRefLabel(task.retryOf, tasks);
    const dependsOn = task.dependsOn ?? [];
    const originLabel =
      task.reviewOf !== undefined
        ? gt("Review of {title}", { title: hqTaskRefLabel(task.reviewOf, tasks) })
        : task.fixFor !== undefined
          ? gt("Fix for {title}", { title: hqTaskRefLabel(task.fixFor, tasks) })
          : undefined;
    return (
      <div className="text-muted-foreground mt-1 flex flex-wrap gap-x-2 text-2xs" data-hq-task-meta>
        <span data-hq-task-attempt={attempt}>
          <T>
            Attempt <Var>{attempt}</Var>
          </T>
        </span>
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
        {originLabel !== undefined ? (
          <span data-hq-task-pipeline-origin={task.reviewOf ?? task.fixFor}>{originLabel}</span>
        ) : null}
      </div>
    );
  };

  /** The consensus card stored on an implementation task (t31), or null when it has none. */
  const crossReviewCard = (task: HqTask) => {
    const card: HqCrossReviewCard | null = hqCrossReviewCard(task, registry);
    if (card === null) return null;
    const verdictVariant =
      card.verdict === "approve"
        ? "success"
        : card.verdict === "unresolved"
          ? "destructive"
          : card.verdict === "pending"
            ? "info"
            : "secondary";
    const route =
      card.reviewer === null
        ? gt("Implementer: {name} ({family})", {
            name: card.implementer.name,
            family: card.implementer.family,
          })
        : gt(
            "Implementer: {implementerName} ({implementerFamily}) → Reviewer: {reviewerName} ({reviewerFamily})",
            {
              implementerName: card.implementer.name,
              implementerFamily: card.implementer.family,
              reviewerName: card.reviewer.name,
              reviewerFamily: card.reviewer.family,
            },
          );
    return (
      <div
        className="mt-1 flex flex-col gap-1 rounded-md border px-2 py-1.5 text-xs"
        data-hq-review-card={card.taskId}
        data-hq-review-verdict={card.verdict}
      >
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-muted-foreground text-2xs font-medium tracking-wide uppercase">
            <T>Consensus</T>
          </span>
          <Badge size="sm" variant={verdictVariant} data-hq-review-verdict-chip>
            {m(REVIEW_VERDICT_LABELS[card.verdict])}
          </Badge>
          <span className="text-muted-foreground text-2xs" data-hq-review-rounds={card.rounds}>
            <T>
              Round <Var>{card.rounds}</Var>/2
            </T>
          </span>
          {card.sameFamily ? (
            <Badge size="sm" variant="warning" data-hq-review-same-family>
              <T>Same-family review</T>
            </Badge>
          ) : null}
        </div>
        <p className="text-muted-foreground truncate" data-hq-review-route>
          {route}
        </p>
        {card.summary.length > 0 ? (
          <p className="text-xs" data-hq-review-summary>
            {card.summary}
          </p>
        ) : null}
        {card.findings.length > 0 ? (
          <ul className="flex flex-col gap-0.5" data-hq-review-findings>
            {card.findings.map((finding) => (
              <li key={`${finding.severity}-${finding.title}`} className="flex items-start gap-1">
                <Badge
                  size="sm"
                  variant={finding.severity === "blocker" ? "destructive" : "secondary"}
                  data-hq-review-severity={finding.severity}
                >
                  {m(REVIEW_SEVERITY_LABELS[finding.severity])}
                </Badge>
                <span className="min-w-0 flex-1 break-words">
                  {finding.title}
                  {finding.detail.length > 0 ? `: ${finding.detail}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {card.linked.length > 0 ? (
          <div className="flex flex-wrap gap-1" data-hq-review-linked>
            {card.linked.map((linked) => (
              <Button
                key={linked.id}
                type="button"
                size="micro"
                variant="outline"
                onClick={() => onPickTask(linked)}
                title={linked.title}
                data-hq-review-linked-task={linked.id}
              >
                {hqPipelineKindLabel(linked) ?? linked.title}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  const taskActions = (task: HqTask) => {
    const terminal = task.status === "done" || task.status === "cancelled";
    const failed = task.status === "failed";
    const failure =
      props.onRetryTask === undefined
        ? undefined
        : hqModeratorFailureForTask(registry.messages, task, registry.tasks);
    const canRetry = (failed || failure !== undefined) && props.onRetryTask !== undefined;
    const canEscalate = failed && props.onEscalateTask !== undefined;
    const canReassign = !terminal && props.onReassignTask !== undefined;
    const canCancel = !terminal && !failed && props.onCancelTask !== undefined;
    if (failure === undefined && !canRetry && !canEscalate && !canReassign && !canCancel) {
      return null;
    }
    return (
      <div className="mt-1 flex flex-col gap-1">
        {failure !== undefined ? (
          <p
            className="text-destructive rounded-md border border-destructive/40 px-2 py-1 text-xs"
            data-hq-task-failure-reason={task.id}
            data-hq-task-failure-row={failure.id}
          >
            {failure.body.trim()}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-1">
          {canRetry ? (
            <Button
              type="button"
              size="micro"
              variant="outline"
              onClick={() => props.onRetryTask?.(task)}
              data-hq-retry-task={task.id}
            >
              <RotateCcw />
              <T>Retry</T>
            </Button>
          ) : null}
          {canEscalate ? (
            <Button
              type="button"
              size="micro"
              variant="outline"
              onClick={() => props.onEscalateTask?.(task)}
              data-hq-escalate-task={task.id}
            >
              <TriangleAlert />
              <T>Escalate</T>
            </Button>
          ) : null}
          {canReassign ? (
            <Button
              type="button"
              size="micro"
              variant="outline"
              onClick={() => {
                setReassignKey(null);
                setConfirm({ kind: "reassign", task });
              }}
              data-hq-reassign-task={task.id}
            >
              <ArrowLeftRight />
              <T>Reassign</T>
            </Button>
          ) : null}
          {canCancel ? (
            <Button
              type="button"
              size="micro"
              variant="destructive-outline"
              onClick={() => setConfirm({ kind: "cancel", task })}
              data-hq-cancel-task={task.id}
            >
              <Ban />
              <T>Cancel task</T>
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-hq-details-pane>
      <div className="flex min-w-0 items-center gap-1 px-2 pt-2">
        <ToggleGroup
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            const value = next.at(-1);
            if (value === "members" || value === "tasks" || value === "records") onTabChange(value);
          }}
          aria-label={m(msg("Details"))}
          className="min-w-0 flex-1"
        >
          <Toggle value="members" className="min-w-0 flex-1 overflow-hidden">
            <T>Members</T>
          </Toggle>
          <Toggle value="tasks" className="min-w-0 flex-1 overflow-hidden">
            <T>Tasks</T>
          </Toggle>
          <Toggle value="records" className="min-w-0 flex-1 overflow-hidden">
            <T>Records</T>
          </Toggle>
        </ToggleGroup>
        <Popover>
          <PopoverTrigger
            render={<Button size="icon-sm" variant="ghost" className="shrink-0" />}
            aria-label={m(msg("Room settings"))}
            data-hq-room-settings
          >
            <Settings2 />
          </PopoverTrigger>
          <PopoverPopup align="end" width="sm" padding="compact">
            <PopoverTitle>
              <T>Room settings</T>
            </PopoverTitle>
            <form
              className="mt-2 flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (rename.trim().length > 0 && rename.trim() !== room.name)
                  props.onRenameRoom(rename.trim());
              }}
            >
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground text-xs">
                  <T>Room name</T>
                </span>
                <Input
                  value={rename}
                  onChange={(event) => setRename(event.target.value)}
                  aria-label={m(msg("Room name"))}
                  data-hq-rename-input
                />
              </label>
              {isGroup ? (
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground text-xs">
                    <T>Moderator</T>
                  </span>
                  <Select
                    value={room.ownerKey ?? null}
                    onValueChange={(value) =>
                      props.onSetRoomOwner(typeof value === "string" ? value : undefined)
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full"
                      aria-label={m(msg("Moderator"))}
                      data-hq-owner-select
                    >
                      <SelectValue>
                        {(value: string | null) =>
                          value === null
                            ? m(msg("Binturong (default)"))
                            : (registry.agents.find((a) => a.key === value)?.name ?? value)
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value="host">{m(msg("Binturong (default)"))}</SelectItem>
                      {registry.agents.map((agent) => (
                        <SelectItem key={agent.key} value={agent.key}>
                          {agent.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </label>
              ) : null}
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground text-xs">
                  <T>Join policy</T>
                </span>
                <Select
                  value={props.registry.joinPolicy}
                  onValueChange={(value) => {
                    if (value === "invite" || value === "whitelist" || value === "open")
                      props.onSetJoinPolicy(value);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full"
                    aria-label={m(msg("Join policy"))}
                    data-hq-join-policy
                  >
                    <SelectValue>
                      {(value: string | null) =>
                        m(JOIN_POLICY_LABELS[value as HqJoinPolicy] ?? msg("Invite only"))
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {(Object.keys(JOIN_POLICY_LABELS) as HqJoinPolicy[]).map((policy) => (
                      <SelectItem key={policy} value={policy}>
                        {m(JOIN_POLICY_LABELS[policy])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button
                  type="button"
                  size="compact"
                  variant="destructive"
                  onClick={props.onLeaveRoom}
                  data-hq-leave-room
                >
                  {isGroup ? <T>Leave room</T> : <T>Delete room</T>}
                </Button>
                <Button type="submit" size="compact" data-hq-rename-submit>
                  <T>Save</T>
                </Button>
              </div>
            </form>
          </PopoverPopup>
        </Popover>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {tab === "members" ? (
          <>
            {section(m(msg("Moderator")), groups.moderators)}
            {section(m(msg("Members")), groups.members)}
            {section(m(msg("Observers")), groups.observers)}
            <p className="text-muted-foreground flex items-center gap-1 px-3 pt-3 text-2xs">
              <Info className="size-3" aria-hidden="true" />
              {gt("Moderated by {name}", { name: moderatorName })}
            </p>
          </>
        ) : null}
        {tab === "tasks" ? (
          <div className="flex flex-col gap-1 px-2 pt-2" data-hq-tasks>
            <p
              className="text-muted-foreground px-1 pb-1 text-2xs leading-4"
              data-hq-two-layer-note
            >
              <T>
                The group chat is a bulletin board for people; agents work in isolated cubbies and
                never pollute one another.
              </T>
            </p>
            {tree.length === 0 ? (
              <p className="text-muted-foreground px-1 py-6 text-center text-xs">
                <T>No tasks in this room yet.</T>
              </p>
            ) : null}
            {tree.map(({ task, depth }) => {
              const agent = registry.agents.find((a) => a.key === task.agentKey);
              const isolated = task.branch !== undefined || task.worktreePath !== undefined;
              const pipelineKind = hqPipelineKindLabel(task);
              return (
                <div
                  key={task.id}
                  style={{ marginInlineStart: depth * 14 }}
                  className="hover:bg-muted rounded-lg px-2 py-1.5"
                  data-hq-task={task.id}
                  data-hq-task-status={task.status}
                  data-hq-task-depth={depth}
                >
                  <button
                    type="button"
                    className="flex w-full items-start gap-2 text-left"
                    onClick={() => onPickTask(task)}
                    data-hq-pick-task={task.id}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{task.title}</span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {agent?.name ?? task.agentKey ?? m(msg("Unassigned"))}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-0.5">
                      <Badge
                        size="sm"
                        variant={task.status === "failed" ? "destructive" : "secondary"}
                      >
                        {hqTaskStatusLabel(task.status)}
                      </Badge>
                      {pipelineKind !== null ? (
                        <Badge
                          size="sm"
                          variant={hqTaskKind(task) === "review" ? "info" : "warning"}
                          data-hq-task-kind={hqTaskKind(task)}
                        >
                          {pipelineKind}
                        </Badge>
                      ) : null}
                      {isolated ? (
                        <Badge size="sm" variant="info" data-hq-task-isolated>
                          <T>Isolated thread / worktree</T>
                        </Badge>
                      ) : null}
                    </span>
                  </button>
                  {taskMeta(task)}
                  {task.worktreePath !== undefined ? (
                    <p
                      className="text-muted-foreground mt-0.5 truncate font-mono text-2xs"
                      data-hq-task-worktree={task.worktreePath}
                    >
                      {task.worktreePath}
                    </p>
                  ) : null}
                  {task.branch ? (
                    <Button
                      type="button"
                      size="micro"
                      variant="ghost"
                      className="mt-0.5"
                      onClick={() => onOpenBranch(task)}
                      data-hq-open-branch={task.id}
                    >
                      <GitBranch />
                      {task.branch}
                    </Button>
                  ) : null}
                  {taskActions(task)}
                  {crossReviewCard(task)}
                </div>
              );
            })}
          </div>
        ) : null}
        {tab === "records" ? (
          <div className="flex flex-col gap-1 px-2 pt-2" data-hq-records>
            {records.length === 0 ? (
              <p className="text-muted-foreground px-1 py-6 text-center text-xs">
                <T>No moderator records yet.</T>
              </p>
            ) : null}
            {records.map((record) => {
              const target = record.targetKey
                ? registry.agents.find((a) => a.key === record.targetKey)
                : undefined;
              const canRetract = retractable.includes(record);
              return (
                <div
                  key={record.id}
                  className={cn("rounded-lg px-2 py-1.5", record.retractsId && "opacity-60")}
                  data-hq-record={record.id}
                  data-hq-record-action={record.action}
                >
                  <div className="flex items-start gap-2">
                    <span className="text-muted-foreground shrink-0 text-2xs tabular-nums">
                      {hqRowTime(record.createdAt)}
                    </span>
                    <span className="min-w-0 flex-1 text-xs">
                      <span className="font-medium">
                        {record.action ? m(ACTION_LABELS[record.action]) : record.body}
                      </span>
                      {target || record.targetKey ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · {target?.name ?? record.targetKey}
                        </span>
                      ) : null}
                      {record.body.length > 0 && record.action ? (
                        <span className="text-muted-foreground block truncate">{record.body}</span>
                      ) : null}
                      {record.retractsId ? (
                        <span className="text-muted-foreground block text-2xs">
                          <T>Undone</T>
                        </span>
                      ) : null}
                    </span>
                    {canRetract ? (
                      <Button
                        type="button"
                        size="micro"
                        variant="ghost"
                        className="shrink-0"
                        onClick={() => onRetract(record)}
                        data-hq-retract={record.id}
                      >
                        <Undo2 />
                        <T>Undo</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            <div className="mt-2 px-1" data-hq-archive>
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <Search className="text-muted-foreground size-3" aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  value={archiveQuery}
                  onChange={(event) => setArchiveQuery(event.target.value)}
                  placeholder={m(ARCHIVE_SEARCH_LABEL)}
                  aria-label={m(ARCHIVE_SEARCH_LABEL)}
                  data-hq-archive-search
                />
              </InputGroup>
              {archiveQuery.trim().length > 0 ? (
                archiveHits.length === 0 ? (
                  <p className="text-muted-foreground px-1 py-2 text-2xs" data-hq-archive-empty>
                    <T>No matching rows.</T>
                  </p>
                ) : (
                  <div className="mt-1 flex flex-col gap-1" data-hq-archive-results>
                    {archiveHits.map((hit) => {
                      const hitTask = taskForRow(hit, tasks);
                      const author =
                        registry.agents.find((a) => a.key === hit.authorKey)?.name ?? hit.authorKey;
                      return (
                        <div
                          key={hit.id}
                          className="rounded-lg px-2 py-1"
                          data-hq-archive-hit={hit.id}
                        >
                          <div className="text-muted-foreground flex gap-2 text-2xs">
                            <span className="tabular-nums">{hqRowTime(hit.createdAt)}</span>
                            <span className="truncate">{author}</span>
                          </div>
                          <p className="truncate text-xs">{hqArchiveHitPreview(hit.body)}</p>
                          {hitTask ? (
                            <Button
                              type="button"
                              size="micro"
                              variant="ghost"
                              className="mt-0.5"
                              onClick={() => onPickTask(hitTask)}
                              data-hq-archive-open-task={hitTask.id}
                            >
                              <T>View task</T>
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )
              ) : null}
              <p className="text-muted-foreground px-1 pt-1 text-2xs">
                <T>Older rows stay reachable in the room archive.</T>
              </p>
            </div>
          </div>
        ) : null}
      </div>

      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) closeConfirm();
        }}
      >
        <DialogPopup className="max-w-sm" data-hq-task-confirm>
          <DialogHeader>
            <DialogTitle>
              {confirm?.kind === "reassign" ? <T>Reassign task</T> : <T>Cancel task</T>}
            </DialogTitle>
            {confirm === null ? null : (
              <DialogDescription>
                {confirm.kind === "reassign"
                  ? gt(
                      'Hand "{title}" to another member; it restarts there in its own isolated thread.',
                      {
                        title: confirm.task.title,
                      },
                    )
                  : gt('Stop "{title}"? Its isolated thread ends; the room log keeps the record.', {
                      title: confirm.task.title,
                    })}
              </DialogDescription>
            )}
          </DialogHeader>
          {confirm?.kind === "reassign" ? (
            <div className="flex flex-col gap-1 px-6">
              {registry.agents
                .filter((agent) => agent.key !== confirm.task.agentKey)
                .map((agent) => (
                  <Button
                    key={agent.key}
                    type="button"
                    size="compact"
                    variant={reassignKey === agent.key ? "default" : "outline"}
                    onClick={() => setReassignKey(agent.key)}
                    data-hq-reassign-agent={agent.key}
                  >
                    {agent.name}
                  </Button>
                ))}
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={closeConfirm}
              data-hq-task-confirm-cancel
            >
              <T>Back</T>
            </Button>
            <Button
              type="button"
              variant={confirm?.kind === "reassign" ? "default" : "destructive"}
              disabled={confirm === null || (confirm.kind === "reassign" && reassignKey === null)}
              data-slot="dialog-action"
              onClick={() => {
                if (confirm === null) return;
                if (confirm.kind === "reassign" && reassignKey !== null)
                  props.onReassignTask?.(confirm.task, reassignKey);
                if (confirm.kind === "cancel") props.onCancelTask?.(confirm.task);
                closeConfirm();
              }}
              data-hq-task-confirm-accept
            >
              <T>Confirm</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
