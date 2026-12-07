import { UsersRound } from "lucide-react";
import type { HqAgent, HqRoom } from "../../hq/registry";
import { cn } from "../../lib/utils";

type AvatarAgent = Pick<HqAgent, "color" | "shortName">;

export function HqAgentAvatar(props: {
  readonly agent: AvatarAgent;
  readonly className: string | undefined;
  readonly online: boolean | undefined;
}) {
  const { agent, className, online } = props;
  return (
    <span className={cn("relative inline-flex size-8 shrink-0", className)}>
      <span
        className="inline-flex size-8 items-center justify-center rounded-full text-2xs font-semibold text-white"
        style={{ backgroundColor: agent.color }}
        aria-hidden="true"
      >
        {agent.shortName.slice(0, 2)}
      </span>
      {online !== undefined ? (
        <span
          className={cn(
            "absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-background",
            online ? "bg-success" : "bg-muted-foreground/40",
          )}
          data-hq-presence={online ? "online" : "offline"}
        />
      ) : null}
    </span>
  );
}

export function HqRoomAvatar(props: {
  readonly room: Pick<HqRoom, "kind">;
  readonly agent: AvatarAgent | undefined;
  readonly className: string | undefined;
}) {
  const { room, agent, className } = props;
  if (room.kind === "group" || agent === undefined) {
    return (
      <span
        className={cn(
          "inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary",
          className,
        )}
        aria-hidden="true"
      >
        <UsersRound className="size-4" />
      </span>
    );
  }
  return <HqAgentAvatar agent={agent} className={className} online={undefined} />;
}
