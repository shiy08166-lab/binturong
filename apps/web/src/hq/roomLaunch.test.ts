import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { pickHqRoomProject, resolveHqRoomLaunchTarget } from "./roomLaunch";

const ENV = EnvironmentId.make("env-primary");
const LINKED = EnvironmentId.make("env-linked");
const NOW = Date.parse("2026-12-13T10:00:00.000Z");

function project(
  id: string,
  partial: { environmentId?: EnvironmentId; isScratch?: true } = {},
): EnvironmentProject {
  return {
    environmentId: ENV,
    id: ProjectId.make(id),
    ...partial,
  } as unknown as EnvironmentProject;
}

function thread(
  project: EnvironmentProject,
  updatedAt: string,
  environmentId: EnvironmentId = project.environmentId,
): EnvironmentThreadShell {
  return { environmentId, projectId: project.id, updatedAt } as unknown as EnvironmentThreadShell;
}

function provider(instanceId: string, models: ServerProvider["models"]): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  };
}

const model = (slug: string, isDefault = false) => ({
  slug,
  name: slug,
  isDefault,
  isCustom: false,
  capabilities: {},
});

describe("pickHqRoomProject", () => {
  it("puts a room where the user works now: the project of the newest thread", () => {
    const workedInYesterday = project("project-yesterday");
    const workedInToday = project("project-today");
    expect(
      pickHqRoomProject(
        ENV,
        [workedInYesterday, workedInToday],
        [
          thread(workedInToday, "2026-12-13T09:00:00.000Z"),
          thread(workedInYesterday, "2026-12-12T09:00:00.000Z"),
        ],
      ),
    ).toBe(workedInToday);
  });

  it("ignores another machine's threads, scratch projects, unknown projects and unreadable timestamps", () => {
    const scratch = project("project-scratch", { isScratch: true });
    const real = project("project-real");
    const orphan = project("project-orphan");
    expect(
      pickHqRoomProject(
        ENV,
        [scratch, real],
        [
          thread(real, "2026-12-10T09:00:00.000Z", LINKED),
          thread(scratch, "2026-12-13T09:00:00.000Z"),
          thread(orphan, "2026-12-13T09:30:00.000Z"),
          thread(real, "not a date"),
        ],
      ),
    ).toBe(real);
  });

  it("falls back to the machine's first real project, then to whatever exists there", () => {
    const scratch = project("project-scratch", { isScratch: true });
    const real = project("project-real");
    const linked = project("project-linked", { environmentId: LINKED });
    expect(pickHqRoomProject(ENV, [scratch, real, linked], [])).toBe(real);
    expect(pickHqRoomProject(ENV, [scratch, linked], [])).toBe(scratch);
    expect(pickHqRoomProject(ENV, [linked], [])).toBeUndefined();
    expect(pickHqRoomProject(ENV, [], [])).toBeUndefined();
  });
});

describe("resolveHqRoomLaunchTarget", () => {
  it("starts with the provider's default model and the environment's runtime mode", () => {
    // "codex" is enabled by default; a custom instance is enabled only once the user adds it.
    const target = resolveHqRoomLaunchTarget({
      project: project("project-1"),
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [provider("codex", [model("model-a", true)])],
      now: NOW,
    });
    expect(target).toEqual({
      projectId: "project-1",
      modelSelection: { instanceId: "codex", model: "model-a" },
      runtimeMode: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
    });
  });

  it("prefers the model and runtime mode the user set for that project", () => {
    const projectId = ProjectId.make("project-1");
    const instanceId = ProviderInstanceId.make("provider-a");
    const instance: ServerSettings["providerInstances"][ProviderInstanceId] = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
    };
    const override: NonNullable<ServerSettings["projectSettingsOverrides"][ProjectId]> = {
      defaultModelSelection: { instanceId, model: "model-b" },
      defaultRuntimeMode: "auto-accept-edits",
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: instance },
      projectSettingsOverrides: { [projectId]: override },
    };
    const target = resolveHqRoomLaunchTarget({
      project: project("project-1"),
      settings,
      providers: [provider("provider-a", [model("model-a", true), model("model-b")])],
      now: NOW,
    });
    expect(target?.modelSelection).toEqual({ instanceId: "provider-a", model: "model-b" });
    expect(target?.runtimeMode).toBe("auto-accept-edits");
  });

  it("starts from the model the composer last used when the project sets no default", () => {
    const instanceId = ProviderInstanceId.make("provider-a");
    const instance: ServerSettings["providerInstances"][ProviderInstanceId] = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: instance },
    };
    const providers = [
      provider("codex", [model("model-a", true)]),
      provider("provider-a", [model("model-a", true), model("model-b")]),
    ];
    const lastUsedSelection = { instanceId, model: "model-b" };
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings,
        providers,
        lastUsedSelection,
        now: NOW,
      })?.modelSelection,
    ).toBe(lastUsedSelection);
    // Nothing remembered is the first run: the provider's default model starts the room.
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings,
        providers,
        lastUsedSelection: null,
        now: NOW,
      })?.modelSelection,
    ).toEqual({ instanceId: "codex", model: "model-a" });
  });

  it("lets the model the user set for the project win over the one last used", () => {
    const projectId = ProjectId.make("project-1");
    const instanceId = ProviderInstanceId.make("provider-a");
    const instance: ServerSettings["providerInstances"][ProviderInstanceId] = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
    };
    const override: NonNullable<ServerSettings["projectSettingsOverrides"][ProjectId]> = {
      defaultModelSelection: { instanceId, model: "model-b" },
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: instance },
      projectSettingsOverrides: { [projectId]: override },
    };
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings,
        providers: [
          provider("codex", [model("model-a", true)]),
          provider("provider-a", [model("model-a", true), model("model-b")]),
        ],
        lastUsedSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-a" },
        now: NOW,
      })?.modelSelection,
    ).toEqual({ instanceId, model: "model-b" });
  });

  it("does not start on a provider that cannot be picked in the project, even if it was last used", () => {
    const lastUsedSelection = {
      instanceId: ProviderInstanceId.make("provider-a"),
      model: "model-b",
    };
    const providers = [
      provider("codex", [model("model-a", true)]),
      provider("provider-a", [model("model-a", true), model("model-b")]),
    ];
    // A custom instance the user has not enabled is not selectable anywhere.
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        lastUsedSelection,
        now: NOW,
      })?.modelSelection,
    ).toEqual({ instanceId: "codex", model: "model-a" });
    // Neither is an instance that no longer exists.
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        lastUsedSelection: { instanceId: ProviderInstanceId.make("provider-gone"), model: "m" },
        now: NOW,
      })?.modelSelection,
    ).toEqual({ instanceId: "codex", model: "model-a" });
  });

  it("cannot start a room on an instance the user has not enabled", () => {
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings: DEFAULT_SERVER_SETTINGS,
        providers: [provider("provider-a", [model("model-a", true)])],
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it("cannot start a room where no model can be selected", () => {
    expect(
      resolveHqRoomLaunchTarget({
        project: project("project-1"),
        settings: DEFAULT_SERVER_SETTINGS,
        providers: [],
        now: NOW,
      }),
    ).toBeUndefined();
  });
});
