import { GitBranch, Info, Settings2, Undo2 } from "lucide-react";
import { msg, T, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import { useState } from "react";

import {
  hqModeratorRecords,
  hqRoomModeratorKey,
  type HqJoinPolicy,
  type HqMessageSetting,
} from "@t3tools/contracts";

import { hqTaskStatusLabel, retractableRecords } from "../../hq/chat";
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
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { HqAgentAvatar } from "./HqAvatar";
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

export function HqDetailsPane(props: {
  readonly registry: HqRegistryView;
  readonly room: HqRoom;
  readonly onlineKeys: ReadonlySet<string>;
  readonly tab: HqDetailsTab;
  readonly onTabChange: (tab: HqDetailsTab) => void;
  readonly onPickTask: (task: HqTask) => void;
  readonly onOpenBranch: (task: HqTask) => void;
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
  const moderatorKey = hqRoomModeratorKey(registry, room);
  const moderatorName =
    moderatorKey === "host"
      ? m(msg("Binturong"))
      : (registry.agents.find((agent) => agent.key === moderatorKey)?.name ?? moderatorKey);
  const groups = roleGroups(room, registry, moderatorKey);
  const tasks = hqTasksForRoom(registry.tasks, room.id);
  const records = hqModeratorRecords(registry.messages, room.id);
  const retractable = retractableRecords(records, registry.messages);
  const isGroup = room.kind === "group";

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
            {tasks.length === 0 ? (
              <p className="text-muted-foreground px-1 py-6 text-center text-xs">
                <T>No tasks in this room yet.</T>
              </p>
            ) : null}
            {tasks.map((task) => (
              <div
                key={task.id}
                className="hover:bg-muted rounded-lg px-2 py-1.5"
                data-hq-task={task.id}
                data-hq-task-status={task.status}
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
                      {task.agentKey
                        ? (registry.agents.find((a) => a.key === task.agentKey)?.name ??
                          task.agentKey)
                        : m(msg("Unassigned"))}
                    </span>
                  </span>
                  <Badge size="sm" variant={task.status === "failed" ? "destructive" : "secondary"}>
                    {hqTaskStatusLabel(task.status)}
                  </Badge>
                </button>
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
              </div>
            ))}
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
          </div>
        ) : null}
      </div>
    </div>
  );
}
