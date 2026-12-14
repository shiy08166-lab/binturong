import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";
import type { HqRoom } from "../hq/registry";
import {
  pickHqRoomProject,
  resolveHqRoomLaunchTarget,
  type HqRoomLaunchTarget,
} from "../hq/roomLaunch";
import { useProjects, useThreadShells } from "../state/entities";
import { primaryServerProvidersAtom, primaryServerSettingsAtom } from "../state/server";

/**
 * Where the first message of a group room creates its session: the project the user works in
 * now, with the model a new thread there would start with.
 *
 * Undefined when the room does not create its own thread (a direct room's thread is its
 * contact's seat), or when no model can be selected yet.
 */
export function useHqRoomLaunchTarget(
  room: HqRoom,
  environmentId: EnvironmentId | null,
  now: number,
): HqRoomLaunchTarget | undefined {
  // Only a group room is started from here, so the thread list is read for those alone.
  const createsThread = room.kind === "group" && environmentId !== null;
  const projects = useProjects();
  const threadShells = useThreadShells(createsThread);
  const settings = useAtomValue(primaryServerSettingsAtom);
  const providers = useAtomValue(primaryServerProvidersAtom);
  const lastUsedSelection = useComposerDraftStore((state) =>
    state.stickyActiveProvider === null
      ? null
      : (state.stickyModelSelectionByProvider[state.stickyActiveProvider] ?? null),
  );
  if (!createsThread) return undefined;
  const project = pickHqRoomProject(environmentId, projects, threadShells);
  if (project === undefined) return undefined;
  return resolveHqRoomLaunchTarget({ project, settings, providers, lastUsedSelection, now });
}
