/* oxlint-disable t3code/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

// afterPack runs before signing and installer creation, against the final ASAR layout.
module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {
  if (!["darwin", "win32", "linux"].includes(electronPlatformName)) {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }
  // Generating the cache runs the bundle, and a PR preview's bundle must never run next to signing secrets.
  if (process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE === "true") {
    console.log("[server-compile-cache] Skipping untrusted bundle");
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  const runsWithRosetta =
    electronPlatformName === "darwin" &&
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    targetArch === "x64";
  if (
    electronPlatformName !== process.platform ||
    (targetArch !== process.arch && !runsWithRosetta)
  ) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  const product = packager.appInfo.productFilename;
  const resources =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");
  const executable =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "MacOS", product)
      : path.join(
          appOutDir,
          electronPlatformName === "win32" ? `${product}.exe` : packager.executableName,
        );
  const helper = path.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const name of Object.keys(env)) {
    if (name.startsWith("NODE_") || name.startsWith("T3CODE_")) delete env[name];
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "t3-release-cache-"));
  env.T3CODE_HOME = state;
  // Windows real-time scanners (Honor PC Manager / Defender) grab the freshly
  // written and freshly executed executable, and electron-builder's next step then
  // fails to reopen it with EBUSY. On Windows run the cache generation from a copy
  // so the packaged executable is only written, never executed.
  const runExecutable =
    electronPlatformName === "win32" ? path.join(state, "cache-runner.exe") : executable;
  if (runExecutable !== executable) {
    fs.copyFileSync(executable, runExecutable);
    // Electron-run-as-Node resolves icudtl.dat and the V8 snapshots next to the
    // executable, so the copy needs them alongside or ICU init fails.
    for (const dataName of [
      "icudtl.dat",
      "v8_context_snapshot.bin",
      "snapshot_blob.bin",
      "natives_blob.bin",
    ]) {
      const dataPath = path.join(appOutDir, dataName);
      if (fs.existsSync(dataPath)) fs.copyFileSync(dataPath, path.join(state, dataName));
    }
  }
  let result;
  try {
    // Run a script file, not -e: -e defines a global __filename of "[eval]", which
    // @effect/platform-node passes to createRequire and fails on.
    const runner = path.join(state, "prepare-server-compile-cache-runner.cjs");
    fs.writeFileSync(
      runner,
      `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
    );
    result = spawnSync(runExecutable, [runner], { env, encoding: "utf8", timeout: 120000 });
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
  if (result.status !== 0)
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  // Windows can hold the child's image handle a moment longer (a scanner may
  // still be reading the freshly-written executable), so electron-builder's
  // next open can hit EBUSY. Poll until the file opens uncontested before
  // handing the directory back.
  for (let attempt = 1; ; attempt++) {
    try {
      fs.closeSync(fs.openSync(executable, "r+"));
      break;
    } catch (error) {
      if (attempt >= 40 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  if (electronPlatformName === "win32") {
    // share=None fails while any other handle on the file exists; wait up to 60s.
    const waitFree = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `for($i=0;$i -lt 240;$i++){ try{ $f=[System.IO.File]::Open('${executable}','Open','Read','None'); $f.Close(); exit 0 }catch{ Start-Sleep -Milliseconds 250 } }; exit 1`,
      ],
      { encoding: "utf8", timeout: 75000 },
    );
    if (waitFree.status !== 0) {
      const loaded = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Get-Process | Where-Object { try { $_.Modules | Where-Object FileName -EQ '${executable}' } catch {} } | Select-Object -First 3 -ExpandProperty Id`,
        ],
        { encoding: "utf8", timeout: 30000 },
      );
      throw new Error(
        `Packaged executable is still held by an external process after 60s: ${executable}` +
          (loaded.stdout?.trim() ? ` (image loaded by pids: ${loaded.stdout.trim()})` : "") +
          `. Add the build staging directory to the security scanner's trust list and retry.`,
      );
    }
  }
  console.log("[server-compile-cache] Prepared server bytecode with packaged Electron");
};
