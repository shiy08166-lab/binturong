import { msg, T } from "gt-react";
import { m } from "../../i18n/messages";

import { hqRoomCrossReviewEnabled, type HqJoinPolicy } from "@t3tools/contracts";

import type { HqRegistryView } from "../../hq/registry";
import { HqRegistrySettingsPanel } from "../settings/HqRegistrySettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const JOIN_POLICY_LABELS: Readonly<Record<HqJoinPolicy, string>> = {
  invite: msg("Invite only"),
  whitelist: msg("Whitelist"),
  open: msg("Open"),
};

/** The Manage tab: the registry forms plus the room-wide moderator and join policy. */
export function HqManageSection(props: {
  readonly registry: HqRegistryView;
  readonly onSetModerator: (agentKey: string | undefined) => void;
  readonly onSetJoinPolicy: (policy: HqJoinPolicy) => void;
  readonly onSetWhitelist: (keys: readonly string[]) => void;
  /** Turns cross-review on or off for one group room (t31). */
  readonly onSetRoomCrossReview?: (roomId: string, enabled: boolean) => void;
}) {
  const { registry, onSetModerator, onSetJoinPolicy, onSetWhitelist, onSetRoomCrossReview } = props;
  const groupRooms = registry.rooms.filter((room) => room.kind === "group");
  return (
    <>
      <section className="flex flex-col gap-2 px-2 pt-2 pb-1" data-hq-manage-moderator>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">
            <T>Moderator</T>
          </span>
          <Select
            value={registry.moderator?.agentKey ?? "host"}
            onValueChange={(value) =>
              onSetModerator(typeof value === "string" && value !== "host" ? value : undefined)
            }
          >
            <SelectTrigger
              size="sm"
              className="w-full"
              aria-label={m(msg("Moderator"))}
              data-hq-moderator-select
            >
              <SelectValue>
                {(value: string | null) =>
                  value === null || value === "host"
                    ? m(msg("Binturong (default)"))
                    : (registry.agents.find((agent) => agent.key === value)?.name ?? value)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="host">{m(msg("Binturong (default)"))}</SelectItem>
              {registry.agents.map((agent) => (
                <SelectItem key={agent.key} value={agent.key}>
                  {agent.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">
            <T>Join policy</T>
          </span>
          <Select
            value={registry.joinPolicy}
            onValueChange={(value) => {
              if (value === "invite" || value === "whitelist" || value === "open")
                onSetJoinPolicy(value);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full"
              aria-label={m(msg("Join policy"))}
              data-hq-join-policy-select
            >
              <SelectValue>
                {(value: string | null) =>
                  m(JOIN_POLICY_LABELS[value as HqJoinPolicy] ?? msg("Invite only"))
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(Object.keys(JOIN_POLICY_LABELS) as HqJoinPolicy[]).map((policy) => (
                <SelectItem key={policy} value={policy}>
                  {m(JOIN_POLICY_LABELS[policy])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </label>
        {registry.joinPolicy === "whitelist" ? (
          <fieldset className="flex flex-col gap-1 text-xs" data-hq-whitelist>
            <legend className="text-muted-foreground">
              <T>Whitelist</T>
            </legend>
            {registry.agents.map((agent) => (
              <label key={agent.key} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  checked={registry.whitelist.includes(agent.key)}
                  onChange={(event) =>
                    onSetWhitelist(
                      event.target.checked
                        ? [...registry.whitelist, agent.key]
                        : registry.whitelist.filter((key) => key !== agent.key),
                    )
                  }
                  data-hq-whitelist-entry={agent.key}
                />
                <span className="truncate">{agent.name}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {groupRooms.length > 0 && onSetRoomCrossReview !== undefined ? (
          <fieldset className="flex flex-col gap-1 text-xs" data-hq-cross-review>
            <legend className="text-muted-foreground">
              <T>Cross-review</T>
            </legend>
            <p className="text-muted-foreground text-2xs leading-4">
              <T>
                When a task finishes, a contact from another model family reviews it; at most 2
                rounds. When off, a finished task counts as settled.
              </T>
            </p>
            {groupRooms.map((room) => (
              <label key={room.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  checked={hqRoomCrossReviewEnabled(room)}
                  onChange={(event) => onSetRoomCrossReview(room.id, event.target.checked)}
                  data-hq-cross-review-room={room.id}
                />
                <span className="truncate">{room.name}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
      </section>
      <HqRegistrySettingsPanel />
    </>
  );
}
