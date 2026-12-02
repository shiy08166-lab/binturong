import { useNavigate } from "@tanstack/react-router";
import { msg, T } from "gt-react";
import { GitFork, MessagesSquare, UsersRound } from "lucide-react";
import { useState } from "react";

import { resolveHqRegistry, type HqRegistryView } from "../../hq/registry";
import { m } from "../../i18n/messages";
import { useQuietThreadShells } from "../../state/entities";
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

function PanoramaRow({
  shell,
  registry,
  titleByThread,
  onOpen,
}: {
  shell: ThreadShell;
  registry: HqRegistryView;
  titleByThread: Map<string, string>;
  onOpen: (shell: ThreadShell) => void;
}) {
  const badges = hqBadges(shell, registry);
  const forkSource = shell.forkedFrom?.type === "run" ? String(shell.forkedFrom.threadId) : null;
  const forkTitle = forkSource ? (titleByThread.get(forkSource) ?? forkSource) : null;
  const delegated = shell.delegatedFrom ?? null;
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-accent/50"
        onClick={() => onOpen(shell)}
        data-hq-panorama-thread={String(shell.id)}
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
            <time dateTime={shell.updatedAt}>{TIME_FORMAT.format(new Date(shell.updatedAt))}</time>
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
              <span className="inline-flex items-center gap-0.5" data-hq-panorama-link="delegated">
                <UsersRound className="size-3" aria-hidden="true" />
                {delegated.title}
              </span>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  );
}

export function HqPanoramaPage() {
  const navigate = useNavigate();
  const savedRegistry = usePrimarySettings((settings) => settings.hqRegistry);
  const registry = resolveHqRegistry(savedRegistry);
  const shells = useQuietThreadShells();
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const sorted = [...shells].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const filtered = normalized
    ? sorted.filter((shell) => shell.title.toLowerCase().includes(normalized))
    : sorted;
  const titleByThread = new Map<string, string>();
  for (const shell of shells) titleByThread.set(String(shell.id), shell.title);
  const linkedCount = sorted.filter((shell) => hqBadges(shell, registry).length > 0).length;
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
            {filtered.map((shell) => (
              <PanoramaRow
                key={String(shell.id)}
                shell={shell}
                registry={registry}
                titleByThread={titleByThread}
                onOpen={openShell}
              />
            ))}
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
