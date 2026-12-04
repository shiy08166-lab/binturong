import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import {
  type AcpRegistrySettings,
  type LocalAcpAgentSettings,
  localAcpSettingsToAcpRegistrySettings,
} from "../settings.ts";

/**
 * npm installs CLIs on Windows as a `.cmd` wrapper, which ACP cannot launch without a
 * shell. The wrapper only runs one Node script (`"%dp0%\node_modules\<package>\lib\bin.js"`),
 * so run that script with `node.exe` directly, the way the wrapper itself would.
 */
const NPM_WRAPPER_SCRIPT = /%(?:~dp0|dp0%)\\([^"\r\n]+?\.[cm]?js)"/iu;
const WINDOWS_WRAPPER = /\.(?:cmd|bat)$/iu;

export interface NpmWrapperResolution {
  readonly platform: NodeJS.Platform;
  readonly resolveExecutable: (command: string) => string | undefined;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/**
 * Rewrites a local ACP command that resolves to an npm `.cmd` wrapper on Windows into
 * `node.exe <script> <args>`. Every other command comes back unchanged.
 */
export const unwrapWindowsNpmWrapper = Effect.fn("unwrapWindowsNpmWrapper")(function* (
  command: { readonly commandPath: string; readonly commandArgs: ReadonlyArray<string> },
  resolution: NpmWrapperResolution,
): Effect.fn.Return<
  { readonly commandPath: string; readonly commandArgs: ReadonlyArray<string> },
  never
> {
  const trimmed = command.commandPath.trim();
  if (resolution.platform !== "win32")
    return { commandPath: trimmed, commandArgs: command.commandArgs };

  const wrapper = resolution.resolveExecutable(trimmed);
  if (wrapper === undefined || !WINDOWS_WRAPPER.test(wrapper)) {
    return { commandPath: trimmed, commandArgs: command.commandArgs };
  }

  // An unreadable wrapper is not worth failing the provider over: leave the command alone.
  const read = yield* Effect.result(resolution.fileSystem.readFileString(wrapper));
  const script = Result.isSuccess(read) ? NPM_WRAPPER_SCRIPT.exec(read.success)?.[1] : undefined;
  if (script === undefined) return { commandPath: trimmed, commandArgs: command.commandArgs };

  const wrapperDirectory = resolution.path.dirname(wrapper);
  const scriptPath = resolution.path.join(wrapperDirectory, script);
  const bundledNode = resolution.path.join(wrapperDirectory, "node.exe");
  const bundled = yield* Effect.result(resolution.fileSystem.exists(bundledNode));
  const node =
    Result.isSuccess(bundled) && bundled.success
      ? bundledNode
      : (resolution.resolveExecutable("node.exe") ?? "node.exe");
  return { commandPath: node, commandArgs: [scriptPath, ...command.commandArgs] };
});

export type LocalAcpCommandResolutionEnv = FileSystem.FileSystem | Path.Path;

export const resolveLocalAcpSettings = Effect.fn("resolveLocalAcpSettings")(function* (
  settings: LocalAcpAgentSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<AcpRegistrySettings, never, LocalAcpCommandResolutionEnv> {
  const acpSettings = localAcpSettingsToAcpRegistrySettings(settings);
  const platform = yield* HostProcess.Platform;
  const resolveSpawnExecutable = yield* SpawnExecutableResolution;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = yield* unwrapWindowsNpmWrapper(
    { commandPath: settings.commandPath, commandArgs: acpSettings.commandArgs },
    {
      platform,
      resolveExecutable: (command) => resolveSpawnExecutable(command, platform, environment),
      fileSystem,
      path,
    },
  );
  return { ...acpSettings, ...command };
});
