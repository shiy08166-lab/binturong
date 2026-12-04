#!/usr/bin/env node

// Derives the production (Binturong) icon set from the tracked 1024px master PNG with sharp, so
// the set can be regenerated without Icon Composer (macOS only). The universal PNG is the master;
// every other production asset in BRAND_ASSET_PATHS is derived from it. See assets/README.md.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const MASTER_SIZE = 1024;
// The macOS icon grid: an 824x824 body inset 100px on every side of the 1024 canvas.
const MACOS_BODY_SIZE = 824;
const MACOS_INSET = (MASTER_SIZE - MACOS_BODY_SIZE) / 2;
// Background of the master artwork; platforms that do not allow alpha get the corners filled.
const MASTER_BACKGROUND = "#F7A325";

export class ProductionIconDeriveError extends Schema.TaggedError<ProductionIconDeriveError>()(
  "ProductionIconDeriveError",
  { step: Schema.String, cause: Schema.Defect() },
) {}

const MASTER_PATH = BRAND_ASSET_PATHS.productionLinuxIconPng;

const OUTPUT_PATHS = {
  ios: BRAND_ASSET_PATHS.productionIosIconPng,
  macos: BRAND_ASSET_PATHS.productionMacIconPng,
  appleTouch: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
  webIcon192: BRAND_ASSET_PATHS.productionWebIcon192Png,
  webIcon512: BRAND_ASSET_PATHS.productionWebIcon512Png,
  favicon16: BRAND_ASSET_PATHS.productionWebFavicon16Png,
  favicon32: BRAND_ASSET_PATHS.productionWebFavicon32Png,
  faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
  windowsIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
} as const;

type SharpPipeline = ReturnType<typeof sharp>;
type DerivationError = ProductionIconDeriveError;

const runSharp = <A>(step: string, try_: () => Promise<A>): Effect.Effect<A, DerivationError> =>
  Effect.tryPromise({
    try: try_,
    catch: (cause) => new ProductionIconDeriveError({ step, cause }),
  });

const png = (step: string, pipeline: SharpPipeline): Effect.Effect<Buffer, DerivationError> =>
  runSharp(step, () => pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer());

const render = Effect.fn("productionIcons.render")(function* (master: Buffer) {
  const dimensions = readPngDimensions(master);
  const metadata = yield* runSharp("master-metadata", () => sharp(master).metadata());
  if (dimensions.width !== MASTER_SIZE || dimensions.height !== MASTER_SIZE || !metadata.hasAlpha) {
    return yield* new ProductionIconDeriveError({
      step: "master-validation",
      cause: new Error(
        `${MASTER_PATH} must be a ${MASTER_SIZE}x${MASTER_SIZE} RGBA PNG, got ${dimensions.width}x${dimensions.height} alpha=${metadata.hasAlpha}`,
      ),
    });
  }
  const resize = (size: number) => sharp(master).resize(size, size, { kernel: "lanczos3" });
  // iOS and apple-touch icons are opaque; the OS applies its own mask over the artwork.
  const opaque = (size: number) =>
    resize(size).flatten({ background: MASTER_BACKGROUND }).removeAlpha();

  const icoRenditions = yield* Effect.forEach(WINDOWS_ICON_SIZES, (size) =>
    png(`ico-${size}`, resize(size)).pipe(Effect.map((contents) => ({ size, contents }))),
  );
  const ico = encodePngIco(icoRenditions);

  return [
    [OUTPUT_PATHS.ios, yield* png("ios", opaque(MASTER_SIZE))],
    [
      OUTPUT_PATHS.macos,
      yield* png(
        "macos",
        resize(MACOS_BODY_SIZE).extend({
          top: MACOS_INSET,
          bottom: MACOS_INSET,
          left: MACOS_INSET,
          right: MACOS_INSET,
        }),
      ),
    ],
    [OUTPUT_PATHS.appleTouch, yield* png("apple-touch", opaque(180))],
    [OUTPUT_PATHS.webIcon192, yield* png("web-192", resize(192))],
    [OUTPUT_PATHS.webIcon512, yield* png("web-512", resize(512))],
    [OUTPUT_PATHS.favicon16, yield* png("favicon-16", resize(16))],
    [OUTPUT_PATHS.favicon32, yield* png("favicon-32", resize(32))],
    [OUTPUT_PATHS.faviconIco, ico],
    [OUTPUT_PATHS.windowsIco, ico],
  ] as const;
});

const deriveProductionIcons = Effect.fn("productionIcons.derive")(function* (check: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const master = Buffer.from(
    yield* fs
      .readFile(path.join(repositoryRoot, MASTER_PATH))
      .pipe(
        Effect.mapError((cause) => new ProductionIconDeriveError({ step: "read-master", cause })),
      ),
  );
  const generated = yield* render(master);

  if (check) {
    const stale: Array<string> = [];
    for (const [relativePath, contents] of generated) {
      const current = yield* fs
        .readFile(path.join(repositoryRoot, relativePath))
        .pipe(Effect.option);
      if (Option.isNone(current) || !Buffer.from(current.value).equals(contents))
        stale.push(relativePath);
    }
    if (stale.length > 0) {
      yield* Console.log("Stale production icon assets (run `vp run icons:derive:production`):");
      for (const relativePath of stale) yield* Console.log(`  ${relativePath}`);
      return yield* new ProductionIconDeriveError({
        step: "check",
        cause: new Error(`${stale.length} production icon asset(s) are out of date.`),
      });
    }
    yield* Console.log(`All ${generated.length} derived production icon assets are current.`);
    return;
  }

  for (const [relativePath, contents] of generated) {
    const targetPath = path.join(repositoryRoot, relativePath);
    yield* fs
      .writeFile(targetPath, contents)
      .pipe(
        Effect.mapError(
          (cause) => new ProductionIconDeriveError({ step: `write-${relativePath}`, cause }),
        ),
      );
    yield* Console.log(`wrote ${relativePath}`);
  }
});

export const deriveProductionIconsCommand = Command.make(
  "derive-production-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify derived production icon assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => deriveProductionIcons(check),
).pipe(
  Command.withDescription(
    "Derive the production icon set from the 1024px master PNG without Icon Composer.",
  ),
);

if (import.meta.main) {
  Command.run(deriveProductionIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
