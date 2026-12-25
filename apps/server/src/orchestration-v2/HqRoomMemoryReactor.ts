import type { HqRegistry } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { HqDispatchService } from "../mcp/toolkits/hq/dispatch.ts";
import { HqRegistryEvents } from "../mcp/toolkits/hq/registryEvents.ts";
import { persistRegistryChange } from "../mcp/toolkits/hq/registryWrite.ts";
import * as Settings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  EMPTY_ROOM_MEMORY,
  formatHqRoomMemory,
  HQ_ROOM_MEMORY_BLOCK_START,
  HQ_ROOM_MEMORY_DIRECTORY,
  hqRoomMemoryFileName,
  hqRoomMemoryOf,
  hqRoomMemoryRow,
  hqRoomMemoryUpdates,
  mergeHqRoomMemory,
  parseHqRoomMemory,
  replaceHqRoomMemoryRow,
  withHqRoomMemory,
} from "./HqRoomMemory.ts";

/**
 * t25 reactor: folds moderator `[room-memory]` synthesis blocks into one capped markdown
 * file per room under `<stateDir>/hq-room-memory/` and pins the content as a room-log
 * system row (replyToId = watermark of the last folded row, so retries are idempotent).
 */

export interface HqRoomMemoryReactorShape {
  /** Forks the event subscription and startup sweep into the current scope. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class HqRoomMemoryReactor extends Context.Service<
  HqRoomMemoryReactor,
  HqRoomMemoryReactorShape
>()("t3/orchestration-v2/HqRoomMemoryReactor") {}

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const events = yield* HqRegistryEvents;

  const readRegistry = settings.getSettings.pipe(
    Effect.provideService(Settings.ServerSettingsService, settings),
    Effect.map((stored) => stored.hqRegistry as HqRegistry | null),
    Effect.orElseSucceed(() => null),
  );

  const writeFileForRoom = Effect.fn("HqRoomMemoryReactor.writeFileForRoom")(function* (
    roomId: string,
    content: string,
  ) {
    const directory = path.join(serverConfig.stateDir, HQ_ROOM_MEMORY_DIRECTORY);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFile(
      path.join(directory, hqRoomMemoryFileName(roomId)),
      new TextEncoder().encode(content),
    );
  });

  const foldRoom = Effect.fn("HqRoomMemoryReactor.foldRoom")(function* (roomId: string) {
    const pinned = yield* persistRegistryChange((fresh) =>
      Effect.gen(function* () {
        const updates = hqRoomMemoryUpdates(fresh, roomId);
        if (updates.length === 0) {
          return {
            persist: false,
            registry: fresh,
            roomId,
            rows: [],
            finish: () => Effect.succeed(null as string | null),
          } as const;
        }
        const currentRow = hqRoomMemoryOf(fresh, roomId);
        const current = currentRow === null ? EMPTY_ROOM_MEMORY : parseStored(currentRow.body);
        let doc = current;
        for (const update of updates) doc = mergeHqRoomMemory(doc, update.doc);
        const content = formatHqRoomMemory(doc);
        const row = hqRoomMemoryRow({
          roomId,
          body: content,
          createdAt: yield* clock.currentTimeMillis,
          ...(updates[updates.length - 1]?.row.id === undefined
            ? {}
            : { replyToId: updates[updates.length - 1]!.row.id }),
        });
        return {
          persist: true,
          registry: replaceHqRoomMemoryRow(fresh, row),
          roomId,
          rows: [],
          finish: () => Effect.succeed(content),
        } as const;
      }),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );

    if (pinned !== null) {
      yield* writeFileForRoom(roomId, pinned).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`hq room memory file write failed for ${roomId}`, {
            cause,
          }),
        ),
      );
    }
  });

  const sweep = Effect.gen(function* () {
    const registry = yield* readRegistry;
    if (registry === null) return;
    const rooms = new Set<string>();
    for (const row of registry.messages ?? []) {
      if (row.body.includes(HQ_ROOM_MEMORY_BLOCK_START)) rooms.add(row.roomId);
    }
    for (const roomId of rooms) {
      yield* foldRoom(roomId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`hq room memory sweep for ${roomId} failed`, { cause }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("hq room memory sweep failed", { cause })),
  );

  const shape: HqRoomMemoryReactorShape = {
    start: Effect.fn("HqRoomMemoryReactor.start")(function* () {
      yield* forkParked(sweep);
      yield* forkParked(
        Stream.runForEach(events.subscribe, (event) =>
          Effect.gen(function* () {
            const row = event.row;
            if (!row.body.includes(HQ_ROOM_MEMORY_BLOCK_START)) return;
            yield* foldRoom(row.roomId);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("hq room memory reactor row failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("hq room memory reactor stream failed", { cause }),
          ),
        ),
      );
    }),
  };
  return shape satisfies HqRoomMemoryReactorShape;
});

/** Parse a previously pinned memory row back to its structured form for merging. */
const parseStored = (body: string): typeof EMPTY_ROOM_MEMORY => {
  const doc = parseHqRoomMemory(`[room-memory]\n${body}\n[/room-memory]`);
  return doc ?? EMPTY_ROOM_MEMORY;
};

export const layer = Layer.effect(HqRoomMemoryReactor, make);

/**
 * Wraps the HQ dispatch service so every dispatched seat prompt carries the room's pinned
 * memory file content. `HqDispatchService` is resolved from the underlying layer, so this
 * composes with `HqDispatch.layer` without editing the toolkit.
 */
export const withRoomMemoryDispatchLayer = Layer.effect(
  HqDispatchService,
  Effect.gen(function* () {
    const inner = yield* HqDispatchService;
    return {
      ...inner,
      dispatchTask: Effect.fn("HqRoomMemoryReactor.dispatchTask")(
        (input: Parameters<typeof inner.dispatchTask>[0]) => {
          const memory = hqRoomMemoryOf(input.registry, input.task.roomId);
          return inner.dispatchTask(
            memory === null
              ? input
              : { ...input, prompt: withHqRoomMemory(input.prompt, memory.body) },
          );
        },
      ),
    };
  }),
);
