import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { DshSettings } from "../settings.ts";

import { resolveLocalAcpSettings } from "./localAcpCommand.ts";

const decodeDshSettings = Schema.decodeSync(DshSettings);
const settings = (commandPath: string) => decodeDshSettings({ commandPath });

/** The cmd-shim npm writes for every global package on Windows (verbatim shape). */
const NPM_WRAPPER = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*',
].join("\r\n");

const makeWrapper = Effect.fn("localAcpCommand.test.makeWrapper")(function* (source: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped();
  const wrapper = path.join(root, "dsh.cmd");
  yield* fileSystem.writeFileString(wrapper, source);
  return { path, root, wrapper };
});

const windowsPlatform = (resolveExecutable: (command: string) => string | undefined) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(SpawnExecutableResolution, resolveExecutable),
  );

describe("resolveLocalAcpSettings", () => {
  it.effect("runs the Node script behind npm's Windows wrapper directly", () =>
    Effect.gen(function* () {
      const { path, root, wrapper } = yield* makeWrapper(NPM_WRAPPER);
      const layer = windowsPlatform((command) =>
        command === "dsh" ? wrapper : command === "node.exe" ? "C:\\node\\node.exe" : undefined,
      );
      const resolved = yield* resolveLocalAcpSettings(settings("dsh"), {}).pipe(
        Effect.provide(layer),
      );
      // ACP commands launch without a shell, so the `.cmd` itself is unusable.
      expect(resolved.commandPath).toBe("C:\\node\\node.exe");
      expect(resolved.commandArgs[0]).toBe(
        path.join(root, "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js"),
      );
      expect(resolved.commandArgs.slice(1)).toEqual(["--profile", "acp"]);
      expect(resolved).toMatchObject({ source: "local", agentId: "", enabled: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a plain executable alone", () =>
    Effect.gen(function* () {
      const layer = windowsPlatform(() => "C:\\bin\\dsh.exe");
      const resolved = yield* resolveLocalAcpSettings(settings("dsh"), {}).pipe(
        Effect.provide(layer),
      );
      // Only a shell wrapper needs rewriting; the saved command is kept as typed.
      expect(resolved.commandPath).toBe("dsh");
      expect(resolved.commandArgs).toEqual(["--profile", "acp"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a wrapper it cannot read as a script", () =>
    Effect.gen(function* () {
      const { wrapper } = yield* makeWrapper("@ECHO off\r\necho not a node wrapper\r\n");
      const layer = windowsPlatform(() => wrapper);
      const resolved = yield* resolveLocalAcpSettings(settings("dsh"), {}).pipe(
        Effect.provide(layer),
      );
      // No script to run directly, so the saved command is kept as typed.
      expect(resolved.commandPath).toBe("dsh");
      expect(resolved.commandArgs).toEqual(["--profile", "acp"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does nothing away from Windows", () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(SpawnExecutableResolution, () => "/usr/local/bin/dsh"),
      );
      const resolved = yield* resolveLocalAcpSettings(settings("dsh"), {}).pipe(
        Effect.provide(layer),
      );
      expect(resolved.commandPath).toBe("dsh");
      expect(resolved.commandArgs).toEqual(["--profile", "acp"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
