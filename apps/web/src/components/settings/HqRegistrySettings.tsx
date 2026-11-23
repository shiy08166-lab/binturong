import { msg } from "gt-react";
import { useState } from "react";
import { useGT } from "gt-react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import {
  hqRegistryRemoveAgent,
  hqRegistryRemoveRoom,
  hqRegistrySetRoomParent,
  hqRegistryToEditable,
  hqRegistryUpsertAgent,
  hqRegistryUpsertRoom,
  hqRoomParentOptions,
  hqRoomTree,
} from "../../hq/registry";
import { m } from "../../i18n/messages";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const TOP_LEVEL = "";
const NO_PARENT = msg("Top level");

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
              description={agent.model}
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
              onClick={() => save({ agents: [], rooms: [] })}
            >
              {gt("Reset")}
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
