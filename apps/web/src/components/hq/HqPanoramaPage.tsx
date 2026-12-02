import { useNavigate } from "@tanstack/react-router";
import { type EnvironmentId, type HqMemoryBadge } from "@t3tools/contracts";
import { msg, T } from "gt-react";
import { ChevronDown, ChevronRight, GitFork, MessagesSquare, UsersRound } from "lucide-react";
import { useState } from "react";

import { resolveHqRegistry, type HqRegistryView } from "../../hq/registry";
import { m } from "../../i18n/messages";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useQuietThreadShells } from "../../state/entities";
import { hqMemoryBadges, hqThreadMemory } from "../../state/hqMemory";
import { useEnvironmentQuery } from "../../state/query";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type ThreadShell = ReturnType<typeof useQuietThreadShells>[number];

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function hqBadges(
  shell: ThreadShell,
  registry: HqRegistryView,
): Array<{ label: string; kind: string; hint?: string }> {
  const badges: Array<{ label: string; kind: string; hint?: string }> = [];
  const threadId = String(shell.id);
  const agent = registry.agents.find((item) => String(item.seatThreadId) === threadId);
  if (agent) badges.push({ label: agent.shortName ?? agent.name, kind: "seat" });
  const room = registry.rooms.find((item) => String(item.threadId) === threadId);
  if (room) badges.push({ label: room.name, kind: "room" });
  const context = registry.contexts.find((item) => String(item.threadId) === threadId);
  if (context) badges.push({ label: context.id, kind: "context" });
  const task = registry.tasks.find((item) => item.providerRef === threadId);
  if (task) badges.push({ label: task.title, kind: "task" });
  const observations = registry.observations
    .filter((observation) => String(observation.threadId) === threadId)
    .sort((left, right) => right.ts - left.ts);
  if (observations.length > 0) {
    const latest = observations[0];
    badges.push({
      label: `${observations.length} obs`,
      kind: "observation",
      ...(latest ? { hint: latest.summary } : {}),
    });
  }
  return badges;
}

/** The memory claude-mem holds for one conversation, read when the row is opened. */
function ThreadMemoryPanel({
  environmentId,
  threadId,
  id,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  id: string;
}) {
  const atom = hqThreadMemory({ environmentId, input: { threadId } });
  const memory = useEnvironmentQuery(atom);
  if (memory.isPending || memory.data === null) {
    return (
      <p
        className="px-5 py-3 text-xs text-muted-foreground"
        data-hq-panorama-memory-state="loading"
      >
        <T>Loading memory…</T>
      </p>
    );
  }
  const data = memory.data;
  if (data.memoryBridge === "unreachable") {
    return (
      <p
        className="px-5 py-3 text-xs text-muted-foreground"
        data-hq-panorama-memory-state="unreachable"
      >
        <T>Memory service is unreachable.</T>
        {data.memoryReason ? ` (${data.memoryReason})` : null}
      </p>
    );
  }
  if (data.memoryBridge === "off") {
    return (
      <p className="px-5 py-3 text-xs text-muted-foreground" data-hq-panorama-memory-state="off">
        <T>Memory is off for this environment.</T>
      </p>
    );
  }
  if (data.observations.length === 0) {
    return (
      <p className="px-5 py-3 text-xs text-muted-foreground" data-hq-panorama-memory-state="empty">
        <T>No memory yet for this conversation.</T>
      </p>
    );
  }
  return (
    <ul
      className="flex flex-col gap-2 px-5 pb-3 text-xs"
      id={id}
      data-hq-panorama-memory-observations
    >
      {data.observations.map((observation) => (
        <li key={observation.id}>
          <span className="text-muted-foreground">
            <time dateTime={observation.at}>{TIME_FORMAT.format(new Date(observation.at))}</time>
            {" · "}
            {observation.source}
          </span>
          <span className="ml-1.5 font-medium">{observation.title}</span>
          <p className="line-clamp-3 text-muted-foreground">{observation.narrative}</p>
        </li>
      ))}
    </ul>
  );
}

function PanoramaRow({
  shell,
  registry,
  titleByThread,
  memoryBadge,
  memoryOpen,
  environmentId,
  onOpen,
  onToggleMemory,
}: {
  shell: ThreadShell;
  registry: HqRegistryView;
  titleByThread: Map<string, string>;
  memoryBadge: HqMemoryBadge | undefined;
  memoryOpen: boolean;
  environmentId: EnvironmentId | null;
  onOpen: (shell: ThreadShell) => void;
  onToggleMemory: () => void;
}) {
  const badges = hqBadges(shell, registry);
  const threadId = String(shell.id);
  const forkSource = shell.forkedFrom?.type === "run" ? String(shell.forkedFrom.threadId) : null;
  const forkTitle = forkSource ? (titleByThread.get(forkSource) ?? forkSource) : null;
  const delegated = shell.delegatedFrom ?? null;
  const panelId = `hq-panorama-memory-${threadId}`;
  return (
    <li>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-accent/50"
          onClick={() => onOpen(shell)}
          data-hq-panorama-thread={threadId}
        >
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              shell.archivedAt ? "bg-muted-foreground/30" : "bg-primary/70",
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm">{shell.title}</span>
            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <time dateTime={shell.updatedAt}>
                {TIME_FORMAT.format(new Date(shell.updatedAt))}
              </time>
              {badges.map((badge) => {
                const badgeSpan = (
                  <span
                    data-hq-panorama-badge={badge.kind}
                    className="rounded-full border border-border/60 bg-muted/40 px-1.5 py-0.5"
                  >
                    {badge.label}
                  </span>
                );
                return badge.hint ? (
                  <Tooltip key={badge.kind + badge.label}>
                    <TooltipTrigger render={badgeSpan} />
                    <TooltipPopup>{badge.hint}</TooltipPopup>
                  </Tooltip>
                ) : (
                  <span key={badge.kind + badge.label}>{badgeSpan}</span>
                );
              })}
              {forkTitle ? (
                <span className="inline-flex items-center gap-0.5" data-hq-panorama-link="fork">
                  <GitFork className="size-3" aria-hidden="true" />
                  {forkTitle}
                </span>
              ) : null}
              {delegated ? (
                <span
                  className="inline-flex items-center gap-0.5"
                  data-hq-panorama-link="delegated"
                >
                  <UsersRound className="size-3" aria-hidden="true" />
                  {delegated.title}
                </span>
              ) : null}
            </span>
          </span>
        </button>
        {memoryBadge ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="shrink-0"
                  aria-expanded={memoryOpen}
                  aria-controls={panelId}
                  aria-label={m(msg("Conversation memory"))}
                  data-hq-panorama-badge="memory"
                  data-hq-panorama-memory={threadId}
                  onClick={onToggleMemory}
                >
                  {memoryOpen ? (
                    <ChevronDown className="size-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3" aria-hidden="true" />
                  )}
                  {memoryBadge.count} mem
                </Button>
              }
            />
            <TooltipPopup>{memoryBadge.title || memoryBadge.source}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {memoryOpen && environmentId !== null ? (
        <ThreadMemoryPanel environmentId={environmentId} threadId={threadId} id={panelId} />
      ) : null}
    </li>
  );
}

export function HqPanoramaPage() {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const savedRegistry = usePrimarySettings((settings) => settings.hqRegistry);
  const registry = resolveHqRegistry(savedRegistry);
  const shells = useQuietThreadShells();
  const [query, setQuery] = useState("");
  const [memoryOpenFor, setMemoryOpenFor] = useState<string | null>(null);
  const normalized = query.trim().toLowerCase();
  const sorted = [...shells].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const filtered = normalized
    ? sorted.filter((shell) => shell.title.toLowerCase().includes(normalized))
    : sorted;
  const titleByThread = new Map<string, string>();
  for (const shell of shells) titleByThread.set(String(shell.id), shell.title);
  const linkedCount = sorted.filter((shell) => hqBadges(shell, registry).length > 0).length;
  // The server answers for the newest conversations it lists, in one query.
  const badgeThreadIds = sorted
    .slice(0, 200)
    .map((shell) => String(shell.id))
    .sort();
  const badgesAtom =
    environmentId === null || badgeThreadIds.length === 0
      ? null
      : hqMemoryBadges({ environmentId, input: { threadIds: badgeThreadIds } });
  const memory = useEnvironmentQuery(badgesAtom);
  const memoryBadges = new Map((memory.data?.badges ?? []).map((badge) => [badge.threadId, badge]));
  const openShell = (shell: ThreadShell) => {
    const threadId = String(shell.id);
    const room =
      registry.rooms.find((item) => String(item.threadId) === threadId) ??
      registry.rooms.find((item) => {
        if (item.kind !== "direct") return false;
        const agent = registry.agents.find((entry) => entry.key === item.agentKey);
        return agent !== undefined && String(agent.seatThreadId) === threadId;
      });
    if (room) void navigate({ to: "/hq/$roomId", params: { roomId: room.id } });
  };
  const toggleMemory = (threadId: string) =>
    setMemoryOpenFor((current) => (current === threadId ? null : threadId));
  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background" data-hq-panorama>
      <header className="shrink-0 border-b border-border/60 px-3 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <MessagesSquare className="size-4 text-primary" />
          <h1 className="text-sm font-semibold">
            <T>Conversation panorama</T>
          </h1>
          <span className="ml-auto text-2xs text-muted-foreground" data-hq-panorama-count>
            {sorted.length} · {linkedCount} HQ
          </span>
        </div>
        {memory.data?.memoryBridge === "unreachable" ? (
          <p
            className="mt-1 text-2xs text-muted-foreground"
            data-hq-panorama-memory-state="unreachable"
          >
            <T>Memory service is unreachable.</T>
          </p>
        ) : null}
        <div className="mt-2">
          <Input
            aria-label={m(msg("Filter conversations"))}
            placeholder={m(msg("Filter by title"))}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-2 scrollbar-gutter-both">
        {filtered.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            <T>No conversations match this filter.</T>
          </p>
        ) : (
          <ul className="mx-auto flex max-w-4xl flex-col gap-0.5">
            {filtered.map((shell) => {
              const threadId = String(shell.id);
              return (
                <PanoramaRow
                  key={threadId}
                  shell={shell}
                  registry={registry}
                  titleByThread={titleByThread}
                  memoryBadge={memoryBadges.get(threadId)}
                  memoryOpen={memoryOpenFor === threadId}
                  environmentId={environmentId}
                  onOpen={openShell}
                  onToggleMemory={() => toggleMemory(threadId)}
                />
              );
            })}
          </ul>
        )}
      </div>
      <footer className="shrink-0 border-t border-border/60 px-3 py-2 sm:px-5">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => void navigate({ to: "/hq/$roomId", params: { roomId: "group" } })}
        >
          <T>Back to HQ</T>
        </Button>
      </footer>
    </div>
  );
}
