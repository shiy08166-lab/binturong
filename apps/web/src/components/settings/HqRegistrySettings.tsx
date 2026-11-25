import { ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useState } from "react";
import { useGT } from "gt-react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import {
  hqAgentCapabilities,
  hqAgentTransport,
  hqRegistryAddAgent,
  hqRegistryRemoveAgent,
  hqRegistryRemoveContext,
  hqRegistryRemoveTask,
  hqRegistrySetContextStatus,
  hqRegistrySetTaskStatus,
  hqRegistryUpsertContext,
  hqRegistryUpsertTask,
  hqRegistryRemoveRoom,
  hqRegistrySetRoomParent,
  hqRegistryToEditable,
  hqRegistryUpsertAgent,
  hqRegistryUpsertRoom,
  hqRoomParentOptions,
  hqRoomTree,
} from "../../hq/registry";
import type { HqAgent, HqContext, HqTask } from "../../hq/registry";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const TOP_LEVEL = "";
const ROOM_ONLY = "";
const NO_PARENT = msg("Top level");
const NO_AGENT = msg("Room only");
const TASK_STATUS_LABELS: Readonly<Record<HqTask["status"], string>> = {
  open: msg("Open"),
  in_progress: msg("In progress"),
  done: msg("Done"),
};
const CONTEXT_STATUS_LABELS: Readonly<Record<HqContext["status"], string>> = {
  idle: msg("Idle"),
  running: msg("Running"),
  stopped: msg("Stopped"),
};

function NameField({
  value,
  label,
  onCommit,
}: {
  value: string;
  label: string;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const commit = () => {
    const next = draft.trim();
    if (next.length === 0) {
      setDraft(value);
      return;
    }
    if (next !== value) onCommit(next);
  };
  return (
    <Input
      aria-label={label}
      className="w-52"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") setDraft(value);
      }}
    />
  );
}

/**
 * C2/C3: the HQ contact registry lives in host settings, so a user can rename or remove
 * contacts and rooms, and nest rooms into a tree, without editing JSON. The built-in four
 * contacts stay the fallback.
 */
export function HqRegistrySettingsPanel() {
  const gt = useGT();
  const saved = usePrimarySettings((settings) => settings.hqRegistry);
  const updateSettings = useUpdatePrimarySettings();
  const registry = hqRegistryToEditable(saved);
  const tree = hqRoomTree(registry.rooms);
  const [newAgentKey, setNewAgentKey] = useState("");
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentThread, setNewAgentThread] = useState("");
  const addAgent = () => {
    const key = newAgentKey.trim();
    const name = newAgentName.trim();
    const thread = newAgentThread.trim();
    if (key.length === 0 || name.length === 0 || thread.length === 0) return;
    const agent: HqAgent = {
      key,
      name,
      shortName: name.slice(0, 1).toUpperCase(),
      seatThreadId: ThreadId.make(thread),
      model: "",
      color: "#4a7ba7",
      transport: "mcp-seat",
      admission: "admitted",
    };
    save(hqRegistryAddAgent(registry, agent));
    setNewAgentKey("");
    setNewAgentName("");
    setNewAgentThread("");
  };
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskRoomId, setNewTaskRoomId] = useState(registry.rooms[0]?.id ?? "");
  const [newTaskAgentKey, setNewTaskAgentKey] = useState(ROOM_ONLY);
  const addTask = () => {
    const title = newTaskTitle.trim();
    if (title.length === 0 || newTaskRoomId.length === 0) return;
    const task: HqTask = {
      id: randomUUID(),
      title,
      roomId: newTaskRoomId,
      status: "open",
      ...(newTaskAgentKey.length > 0 ? { agentKey: newTaskAgentKey } : {}),
    };
    save(hqRegistryUpsertTask(registry, task));
    setNewTaskTitle("");
  };
  const [newContextAgentKey, setNewContextAgentKey] = useState(registry.agents[0]?.key ?? "");
  const [newContextName, setNewContextName] = useState("");
  const [newContextThread, setNewContextThread] = useState("");
  const [newContextWorkdir, setNewContextWorkdir] = useState("");
  const [newContextBranch, setNewContextBranch] = useState("");
  const addContext = () => {
    const name = newContextName.trim();
    const thread = newContextThread.trim();
    if (name.length === 0 || thread.length === 0 || newContextAgentKey.length === 0) return;
    const workdir = newContextWorkdir.trim();
    const branch = newContextBranch.trim();
    // The instance name is its id (spec §5): human-readable, unique per registry.
    const context: HqContext = {
      id: name,
      agentKey: newContextAgentKey,
      threadId: ThreadId.make(thread),
      status: "idle",
      ...(workdir.length > 0 ? { workdir } : {}),
      ...(branch.length > 0 ? { branch } : {}),
    };
    save(hqRegistryUpsertContext(registry, context));
    setNewContextName("");
    setNewContextThread("");
    setNewContextWorkdir("");
    setNewContextBranch("");
  };
  const save = (next: ReturnType<typeof hqRegistryToEditable>) => {
    updateSettings({ hqRegistry: next });
  };

  return (
    <SettingsPageContainer>
      <SettingsSection id="hq-contacts" title={gt("Contacts")}>
        {registry.agents.length === 0 ? (
          <SettingsRow
            title={gt("No contacts")}
            description={gt(
              "HQ shows its built-in contacts until at least one contact is added back.",
            )}
          />
        ) : (
          registry.agents.map((agent) => (
            <SettingsRow
              key={agent.key}
              title={agent.name}
              description={
                (agent.model || gt("No model set")) +
                " · " +
                hqAgentTransport(agent) +
                " · " +
                (hqAgentCapabilities(agent).approvals ? gt("Approvals") : gt("No approvals"))
              }
              control={
                <div className="flex items-center gap-2">
                  <NameField
                    label={gt("Contact name") + " " + agent.key}
                    value={agent.name}
                    onCommit={(name) => save(hqRegistryUpsertAgent(registry, { ...agent, name }))}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-destructive"
                    aria-label={gt("Remove") + " " + agent.name}
                    onClick={() => save(hqRegistryRemoveAgent(registry, agent.key))}
                  >
                    {gt("Remove")}
                  </Button>
                </div>
              }
            />
          ))
        )}
        <SettingsRow
          title={gt("Add contact")}
          description={gt(
            "Point HQ at any agent that exposes a native thread; it joins every group room.",
          )}
          control={
            <div className="flex items-center gap-2">
              <Input
                aria-label={gt("Contact key")}
                className="w-24"
                placeholder={gt("Key")}
                value={newAgentKey}
                onChange={(event) => setNewAgentKey(event.target.value)}
              />
              <Input
                aria-label={gt("Contact display name")}
                className="w-32"
                placeholder={gt("Name")}
                value={newAgentName}
                onChange={(event) => setNewAgentName(event.target.value)}
              />
              <Input
                aria-label={gt("Contact thread id")}
                className="w-56"
                placeholder={gt("Native thread id")}
                value={newAgentThread}
                onChange={(event) => setNewAgentThread(event.target.value)}
              />
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={
                  newAgentKey.trim().length === 0 ||
                  newAgentName.trim().length === 0 ||
                  newAgentThread.trim().length === 0
                }
                onClick={addAgent}
              >
                {gt("Add")}
              </Button>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection id="hq-rooms" title={gt("Rooms")}>
        {tree.map(({ room, depth }) => {
          const parentRoomId = room.parentRoomId ?? TOP_LEVEL;
          const parentOptions = hqRoomParentOptions(registry.rooms, room.id);
          return (
            <SettingsRow
              key={room.id}
              title={(depth > 0 ? "↳ ".repeat(depth) : "") + room.name}
              description={
                (room.kind === "group" ? gt("Group chat") : gt("Direct chat")) +
                (room.parentRoomId ? " · " + gt("Nested room") : "")
              }
              control={
                <div className="flex items-center gap-2">
                  <Select
                    value={parentRoomId}
                    onValueChange={(value) => {
                      const nextParent =
                        typeof value === "string" && value.length > 0 ? value : null;
                      save(hqRegistrySetRoomParent(registry, room.id, nextParent));
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-44"
                      aria-label={gt("Parent room") + " " + room.id}
                    >
                      <SelectValue>
                        {(value: string | null) =>
                          !value
                            ? m(NO_PARENT)
                            : (registry.rooms.find((candidate) => candidate.id === value)?.name ??
                              m(NO_PARENT))
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value={TOP_LEVEL}>{m(NO_PARENT)}</SelectItem>
                      {hqRoomTree(parentOptions).map(({ room: option, depth: optionDepth }) => (
                        <SelectItem key={option.id} value={option.id}>
                          {"· ".repeat(optionDepth) + option.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <NameField
                    label={gt("Room name") + " " + room.id}
                    value={room.name}
                    onCommit={(name) => save(hqRegistryUpsertRoom(registry, { ...room, name }))}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-destructive"
                    aria-label={gt("Remove") + " " + room.name}
                    onClick={() => save(hqRegistryRemoveRoom(registry, room.id))}
                  >
                    {gt("Remove")}
                  </Button>
                </div>
              }
            />
          );
        })}
      </SettingsSection>

      <SettingsSection id="hq-tasks" title={gt("Tasks")}>
        {registry.tasks.length === 0 ? (
          <SettingsRow
            title={gt("No task branches")}
            description={gt(
              "A task is a branch of work discussed in one room and executed by one contact.",
            )}
          />
        ) : (
          registry.tasks.map((task) => {
            const roomName =
              registry.rooms.find((candidate) => candidate.id === task.roomId)?.name ?? task.roomId;
            const agentName = registry.agents.find((agent) => agent.key === task.agentKey)?.name;
            return (
              <SettingsRow
                key={task.id}
                title={task.title}
                description={
                  roomName +
                  (agentName ? " · " + agentName : " · " + gt("Room only")) +
                  (task.branch ? " · " + task.branch : "")
                }
                control={
                  <div className="flex items-center gap-2">
                    <Select
                      value={task.status}
                      onValueChange={(value) =>
                        save(hqRegistrySetTaskStatus(registry, task.id, value as HqTask["status"]))
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-32"
                        aria-label={gt("Task status") + " " + task.title}
                      >
                        <SelectValue>
                          {(value: HqTask["status"] | null) =>
                            m(TASK_STATUS_LABELS[value ?? task.status])
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {(Object.keys(TASK_STATUS_LABELS) as HqTask["status"][]).map((status) => (
                          <SelectItem key={status} value={status}>
                            {m(TASK_STATUS_LABELS[status])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      aria-label={gt("Remove") + " " + task.title}
                      onClick={() => save(hqRegistryRemoveTask(registry, task.id))}
                    >
                      {gt("Remove")}
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
        <SettingsRow
          title={gt("New task")}
          description={gt("Title it here, then start it from the room it belongs to.")}
          control={
            <div className="flex items-center gap-2">
              <Input
                aria-label={gt("Task title")}
                className="w-44"
                value={newTaskTitle}
                placeholder={gt("Task title")}
                onChange={(event) => setNewTaskTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addTask();
                }}
              />
              <Select
                value={newTaskRoomId}
                onValueChange={(value) => setNewTaskRoomId(String(value))}
              >
                <SelectTrigger size="sm" className="w-36" aria-label={gt("Task room")}>
                  <SelectValue>
                    {(value: string | null) =>
                      registry.rooms.find((candidate) => candidate.id === value)?.name ??
                      m(NO_PARENT)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {tree.map(({ room, depth }) => (
                    <SelectItem key={room.id} value={room.id}>
                      {"· ".repeat(depth) + room.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Select
                value={newTaskAgentKey}
                onValueChange={(value) => setNewTaskAgentKey(String(value))}
              >
                <SelectTrigger size="sm" className="w-36" aria-label={gt("Task contact")}>
                  <SelectValue>
                    {(value: string | null) =>
                      !value
                        ? m(NO_AGENT)
                        : (registry.agents.find((agent) => agent.key === value)?.name ??
                          m(NO_AGENT))
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={ROOM_ONLY}>{m(NO_AGENT)}</SelectItem>
                  {registry.agents.map((agent) => (
                    <SelectItem key={agent.key} value={agent.key}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={newTaskTitle.trim().length === 0 || newTaskRoomId.length === 0}
                onClick={addTask}
              >
                {gt("Add")}
              </Button>
            </div>
          }
        />
      </SettingsSection>
      <SettingsSection id="hq-instances" title={gt("Instances")}>
        {registry.contexts.length === 0 ? (
          <SettingsRow
            title={gt("No instances")}
            description={gt(
              "An instance is one running session of a contact, e.g. a second worktree. Internal traffic stays out of rooms.",
            )}
          />
        ) : (
          registry.contexts.map((context) => {
            const agentName =
              registry.agents.find((agent) => agent.key === context.agentKey)?.name ??
              context.agentKey;
            return (
              <SettingsRow
                key={context.id}
                title={context.id}
                description={
                  agentName +
                  (context.workdir ? " · " + context.workdir : "") +
                  (context.branch ? " · " + context.branch : "")
                }
                control={
                  <div className="flex items-center gap-2">
                    <Select
                      value={context.status}
                      onValueChange={(value) =>
                        save(
                          hqRegistrySetContextStatus(
                            registry,
                            context.id,
                            value as HqContext["status"],
                          ),
                        )
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-32"
                        aria-label={gt("Instance status") + " " + context.id}
                      >
                        <SelectValue>
                          {(value: HqContext["status"] | null) =>
                            m(CONTEXT_STATUS_LABELS[value ?? context.status])
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {(Object.keys(CONTEXT_STATUS_LABELS) as HqContext["status"][]).map(
                          (status) => (
                            <SelectItem key={status} value={status}>
                              {m(CONTEXT_STATUS_LABELS[status])}
                            </SelectItem>
                          ),
                        )}
                      </SelectPopup>
                    </Select>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      aria-label={gt("Remove") + " " + context.id}
                      onClick={() => save(hqRegistryRemoveContext(registry, context.id))}
                    >
                      {gt("Remove")}
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
        <SettingsRow
          title={gt("New instance")}
          description={gt("Point one running session of a contact into HQ.")}
          control={
            <div className="flex items-center gap-2">
              <Select
                value={newContextAgentKey}
                onValueChange={(value) => setNewContextAgentKey(String(value))}
              >
                <SelectTrigger size="sm" className="w-36" aria-label={gt("Instance contact")}>
                  <SelectValue>
                    {(value: string | null) =>
                      registry.agents.find((agent) => agent.key === value)?.name ?? m(NO_AGENT)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {registry.agents.map((agent) => (
                    <SelectItem key={agent.key} value={agent.key}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Input
                aria-label={gt("Instance name")}
                className="w-36"
                value={newContextName}
                placeholder={gt("Instance name")}
                onChange={(event) => setNewContextName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addContext();
                }}
              />
              <Input
                aria-label={gt("Instance thread id")}
                className="w-44"
                value={newContextThread}
                placeholder={gt("Instance thread id")}
                onChange={(event) => setNewContextThread(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addContext();
                }}
              />
              <Input
                aria-label={gt("Instance workdir")}
                className="w-36"
                value={newContextWorkdir}
                placeholder={gt("Instance workdir")}
                onChange={(event) => setNewContextWorkdir(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addContext();
                }}
              />
              <Input
                aria-label={gt("Instance branch")}
                className="w-32"
                value={newContextBranch}
                placeholder={gt("Instance branch")}
                onChange={(event) => setNewContextBranch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addContext();
                }}
              />
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={
                  newContextName.trim().length === 0 ||
                  newContextThread.trim().length === 0 ||
                  newContextAgentKey.length === 0
                }
                onClick={addContext}
              >
                {gt("Add")}
              </Button>
            </div>
          }
        />
      </SettingsSection>
      <SettingsSection id="hq-reset" title={gt("Reset")}>
        <SettingsRow
          title={gt("Use the built-in contacts")}
          description={gt(
            "Clears the saved contacts and rooms so HQ falls back to DSH, Claude Code, OpenCode and Codex.",
          )}
          control={
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => save({ agents: [], rooms: [], tasks: [], contexts: [] })}
            >
              {gt("Reset")}
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
