import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics nodeBuiltinImport:off -- reading the archive back is the test's oracle.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  EMPTY_HQ_REGISTRY,
  HQ_MESSAGE_CAP_PER_ROOM,
  type HqMessageSetting,
  type HqRegistry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ServerConfig from "../../../config.ts";
import {
  HqMessageArchiveError,
  archiveBeyondCap,
  archiveFilePath,
  archiveMessages,
  archiveMonth,
} from "./messageArchive.ts";

const JANUARY = Date.UTC(2026, 0, 15, 12, 30, 0);

const row = (id: string, roomId = "g1", createdAt = JANUARY): HqMessageSetting => ({
  id,
  roomId,
  authorKey: "dsh",
  kind: "text",
  body: `body of ${id}`,
  mentions: [],
  createdAt,
  delivery: "sent",
  attention: false,
});

const withRows = (messages: ReadonlyArray<HqMessageSetting>): HqRegistry => ({
  ...EMPTY_HQ_REGISTRY,
  messages,
});

const readLines = (path: string): ReadonlyArray<HqMessageSetting> =>
  NodeFS.readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as HqMessageSetting);

const fileExists = (path: string): boolean => NodeFS.existsSync(path);

/**
 * Run `use` with the server state directory of a throwaway config, as the
 * handlers resolve it. A config that cannot be built is a defect, not a finding.
 */
const withStateDir = <A, E>(use: (stateDir: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* use(config.stateDir);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-hq-archive-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
    Effect.orDie,
  );

it("archiveMonth is the UTC year-month of the stamp", () => {
  expect(archiveMonth(0)).toBe("1970-01");
  expect(archiveMonth(JANUARY)).toBe("2026-01");
  expect(archiveMonth(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe("2026-12");
  expect(archiveMonth(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe("2027-01");
});

it("archiveFilePath keeps room ids inside the archive directory", () => {
  const archive = (...segments: ReadonlyArray<string>) =>
    NodePath.join("state", "hq-archive", ...segments);
  expect(archiveFilePath("state", "g1", "2026-01")).toBe(archive("g1-2026-01.jsonl"));
  expect(archiveFilePath("state", "room/with spaces:x", "2026-01")).toBe(
    archive("room_with_spaces_x-2026-01.jsonl"),
  );
  expect(archiveFilePath("state", "../../etc", "2026-01")).toBe(archive(".._.._etc-2026-01.jsonl"));
});

it.effect(
  "archiveMessages appends one JSON line per row, grouped by month, creating the directory on demand",
  () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const rows = [
          row("m1"),
          row("m2", "g1", Date.UTC(2026, 1, 1)),
          row("m3", "g1", Date.UTC(2026, 1, 2)),
        ];
        yield* archiveMessages(rows, { stateDir, roomId: "g1" });
        yield* archiveMessages([row("m4")], { stateDir, roomId: "g1" });

        expect(readLines(archiveFilePath(stateDir, "g1", "2026-01"))).toEqual([rows[0], row("m4")]);
        expect(readLines(archiveFilePath(stateDir, "g1", "2026-02"))).toEqual([rows[1], rows[2]]);
      }),
    ),
);

it.effect("archiveMessages with no rows writes nothing", () =>
  withStateDir((stateDir) =>
    Effect.gen(function* () {
      yield* archiveMessages([], { stateDir, roomId: "g1" });
      expect(fileExists(archiveFilePath(stateDir, "g1", "2026-01"))).toBe(false);
    }),
  ),
);

it.effect(
  "archiveBeyondCap archives the oldest rows beyond the cap, then drops them from the registry",
  () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const own = Array.from({ length: HQ_MESSAGE_CAP_PER_ROOM + 3 }, (_, index) =>
          row(`own-${index}`, "g1", JANUARY + index),
        );
        const other = [row("other-1", "g2"), row("other-2", "g2", JANUARY + 10_000)];
        const trimmed = yield* archiveBeyondCap(withRows([...own, ...other]), {
          stateDir,
          roomId: "g1",
        });

        const remaining = trimmed.messages ?? [];
        expect(remaining).toHaveLength(HQ_MESSAGE_CAP_PER_ROOM + 2);
        expect(
          remaining.filter((message) => message.roomId === "g1").map((message) => message.id),
        ).toEqual(own.slice(3).map((message) => message.id));
        expect(remaining.filter((message) => message.roomId === "g2")).toEqual(other);
        expect(readLines(archiveFilePath(stateDir, "g1", "2026-01"))).toEqual(own.slice(0, 3));
      }),
    ),
);

it.effect("archiveBeyondCap leaves a room within the cap untouched and writes no file", () =>
  withStateDir((stateDir) =>
    Effect.gen(function* () {
      const within = withRows(
        Array.from({ length: HQ_MESSAGE_CAP_PER_ROOM }, (_, index) => row(`w-${index}`)),
      );
      const untouched = yield* archiveBeyondCap(within, { stateDir, roomId: "g1" });
      expect(untouched).toBe(within);
      expect(fileExists(archiveFilePath(stateDir, "g1", "2026-01"))).toBe(false);
    }),
  ),
);

it.effect(
  "archiveMessages fails with HqMessageArchiveError when the archive directory cannot be created",
  () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        // A file where the archive directory should go: mkdir fails instead of overwriting it.
        NodeFS.writeFileSync(`${stateDir}${NodePath.sep}hq-archive`, "not a directory", "utf8");
        const outcome = yield* archiveMessages([row("m1")], { stateDir, roomId: "g1" }).pipe(
          Effect.result,
        );
        expect(Result.isFailure(outcome)).toBe(true);
        expect(Result.getFailure(outcome)).toStrictEqual(
          Option.some(expect.any(HqMessageArchiveError)),
        );
      }),
    ),
);
