import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";

import {
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  resolveSelectableProviderInstanceEntry,
} from "../providerInstances";

/** Where a room's session is created when the first message starts it. */
export interface HqRoomLaunchTarget {
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}

function isRoomLaunchProject(
  project: EnvironmentProject | undefined,
): project is EnvironmentProject {
  return project !== undefined && project.isScratch !== true;
}

/**
 * The selection the composer last used, when that provider can still be picked in the project.
 * A new draft starts from it, so a room does too. Null when the provider is gone or disabled
 * there, which leaves the choice to the project's own default.
 */
function selectableLastUsedSelection(
  selection: ModelSelection | null | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection | null {
  if (!selection) return null;
  const picked = resolveSelectableProviderInstanceEntry(entries, selection.instanceId);
  return picked?.instanceId === selection.instanceId ? selection : null;
}

/**
 * The project a room's session is created in.
 *
 * A room is a conversation rather than a coding task, so it has no project of its own. It goes
 * where the user currently works: the project of the most recently updated thread on the
 * machine the room runs on. A workspace without threads there falls back to its first project.
 */
export function pickHqRoomProject(
  environmentId: EnvironmentId,
  projects: readonly EnvironmentProject[],
  threadShells: readonly EnvironmentThreadShell[],
): EnvironmentProject | undefined {
  let newest: { readonly updatedAt: number; readonly project: EnvironmentProject } | undefined;
  for (const shell of threadShells) {
    if (shell.environmentId !== environmentId) continue;
    const updatedAt = Date.parse(shell.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    const project = projects.find(
      (candidate) => isRoomLaunchProject(candidate) && candidate.id === shell.projectId,
    );
    if (!project || (newest && newest.updatedAt >= updatedAt)) continue;
    newest = { updatedAt, project };
  }
  // The session is created on the machine the room runs on, so only that machine's projects qualify.
  const local = projects.filter((candidate) => candidate.environmentId === environmentId);
  if (newest) return newest.project;
  return local.find(isRoomLaunchProject) ?? local[0];
}

/**
 * The project, model and runtime mode a room's session starts with, resolved the way a new
 * thread in that project would. Undefined when no model can be selected, in which case the
 * room cannot be started until the user configures one.
 */
export function resolveHqRoomLaunchTarget(input: {
  readonly project: EnvironmentProject;
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  /** The model selection the composer last used. */
  readonly lastUsedSelection?: ModelSelection | null;
  readonly now?: number;
}): HqRoomLaunchTarget | undefined {
  const projectSettings = resolveProjectSettings(input.settings, input.project.id, input.project);
  const configured = projectSettings.settings.defaultModelSelection ?? null;
  const lastUsed = selectableLastUsedSelection(
    input.lastUsedSelection,
    providerInstanceEntriesFor(input.providers, input.settings, input.project.id),
  );
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      configured ??
      lastUsed ??
      resolveProjectDefaultProviderModelSelection(
        input.providers,
        input.settings,
        input.project.id,
      ),
    fallbackSelection: input.settings.fallbackModelSelection ?? null,
    providers: input.providers,
    settings: input.settings,
    projectId: input.project.id,
    now: input.now ?? Date.now(),
  });
  if (!resolution.selection) return undefined;
  return {
    projectId: input.project.id,
    modelSelection: resolution.selection,
    runtimeMode: projectSettings.settings.defaultRuntimeMode,
  };
}
