# Brand icons

The Icon Composer projects are the source of truth for the development and nightly application
icons:

- `dev/app-icon.icon`
- `nightly/app-icon.icon`

The production (Binturong) icons are derived from a tracked 1024px master PNG instead; see
[Production icons](#production-icons) below. `prod/app-icon.icon` still exists because Expo needs
an Icon Composer project for the production iOS app icon.

Each project uses `text.svg` for the T3 mark and `background.svg` when the background is a vector layer. Additional layers use semantic names that describe their role and placement.

Run `vp run icons:export` from the repository root to regenerate the tracked iOS, Linux, Windows, and web assets. The development web exports are also copied to `apps/web/public` for the browser favicon, web app manifest icons, and splash screen. Run `vp run icons:check` to verify that the generated assets and public copies match their sources without changing files.

Exporting requires Icon Composer 2 or newer on macOS. The script selects the newest compatible exporter from Xcode or a standalone Icon Composer installation and pins design generation 26. Set `ICON_COMPOSER_TOOL` to the full path of `Icon Composer.app/Contents/Executables/ictool` to override automatic discovery.

## macOS exports

Icon Composer's command-line exporter does not expose the `macOS pre-Tahoe` preset. A plain command-line `macOS` export is full bleed and is not suitable for the desktop app, so the export script intentionally leaves the tracked macOS PNGs unchanged and prints a reminder after every run.

After changing an Icon Composer project, open it in Icon Composer and export the macOS PNG with exactly these settings:

- Platform: `macOS pre-Tahoe`
- Appearance: `Default`
- Size: `1024pt`
- Scale: `1×`

Save the two exports to:

- `dev/app-icon.icon` -> `dev/blueprint-macos-1024.png`
- `nightly/app-icon.icon` -> `nightly/nightly-macos-1024.png`

The result must be a 1024×1024 PNG with the classic macOS safe area: the opaque icon body is 824×824, inset 100 pixels on every side, with only the native Icon Composer shadow extending into the surrounding transparent canvas.

To have Codex perform the native exports, paste this prompt into a task opened at the repository root:

```text
Use [@Computer](plugin://computer-use@openai-bundled) and the Icon Composer app to export the two macOS app icons in this repository.

For each project below, use Platform: macOS pre-Tahoe, Appearance: Default, Size: 1024pt, and Scale: 1×, then save the PNG to the exact destination:

- assets/dev/app-icon.icon -> assets/dev/blueprint-macos-1024.png
- assets/nightly/app-icon.icon -> assets/nightly/nightly-macos-1024.png

Do not resize, composite, or otherwise post-process the exported PNGs.

Verify every result is 1024×1024 and has the classic macOS safe area: an 824×824 opaque body inset 100px on every side, with only Icon Composer's native shadow extending beyond it.
```

Do not edit the generated PNG or ICO files directly.

## Production icons

The production set is the Binturong identity (amber `#F7A325` tile with the bearcat mark). Its
source of truth is the 1024×1024 RGBA master `prod/binturong-universal-1024.png`; every other
`prod/binturong-*` file is derived from it:

| Output                                                                                            | Rule                                                                       |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `binturong-universal-1024.png`                                                                    | the master, unchanged (Linux and Windows source PNG)                       |
| `binturong-ios-1024.png`, `binturong-web-apple-touch-180.png`                                     | corners filled with `#F7A325`, alpha removed (the OS applies its own mask) |
| `binturong-macos-1024.png`                                                                        | master resized to the 824×824 body, centred on a 1024 transparent canvas   |
| `binturong-web-icon-192x192.png`, `-512x512.png`, `binturong-web-favicon-16x16.png`, `-32x32.png` | Lanczos3 resizes, alpha kept                                               |
| `binturong-windows.ico`, `binturong-web-favicon.ico`                                              | PNG-in-ICO with renditions for `WINDOWS_ICON_SIZES`                        |

Run `vp run icons:derive:production` to regenerate them (add `--check` to verify without writing).
The script needs only sharp, so it works on Windows and Linux. To change the production icon,
replace the master PNG and rerun the script; do not edit the derived files.

`prod/app-icon.icon` is kept for Expo (`iosIcon` in `apps/mobile/app.config.ts`): it has the amber
fill and a single `mark.svg` layer holding the same bearcat paths in a 128 viewBox, like the other
projects. It has not been rendered with Icon Composer yet; the Android foreground
(`scripts/export-android-icons.ts`) still frames the mark with the wordmark bounding box, so
re-check `apps/mobile/assets/android-*-prod.png` before shipping a production mobile build.

## Android launcher and splash artwork

Android masks the central 72dp of a 108dp adaptive canvas, and the Android 12+ splash screen masks
the central two thirds of a 288dp canvas, so the Icon Composer exports cannot be used directly:
their rounded-square silhouette gets framed again and the wordmark is cropped. The Android artwork
is instead rendered from the same Icon Composer SVG sources by `vp run icons:export:android`:

- `apps/mobile/assets/android-icon-foreground.png`: the shared transparent wordmark, sized to stay
  inside the safe zone
- `apps/mobile/assets/android-icon-background-dev.png` and `-nightly.png`: full-bleed variant
  artwork (blueprint grid and annotations; night sky and clouds). Production uses a solid color.
- `apps/mobile/assets/android-splash-icon-*.png`: the two layers composed into one 288dp image, so
  the splash mask reproduces the launcher icon's framing.

Rerun the export after changing a layer SVG. `android-icon-mark.png` remains a flat silhouette for
Android's monochrome themed icon.
