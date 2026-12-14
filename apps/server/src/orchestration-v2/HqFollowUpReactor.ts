import type { HqRegistry } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { hqFollowUpDue } from "../mcp/toolkits/hq/followUp.ts";
import { persistRegistryChange } from "../mcp/toolkits/hq/registryWrite.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

/**
 * Follow-up reminder loop (t23). Every tick it asks the registry what has waited for the
 * user long enough and records one reminder row per item into that room's log, through the
 * same locked write path as every other HQ write. The reminder logic itself is pure and
 * tested in toolkits/hq/followUp.ts; this service only supplies the clock and the loop.
 */

/** How often the registry is checked; a reminder is never more than this much late. */
const HQ_FOLLOW_UP_TICK = Duration.seconds(30);

export interface HqFollowUpReactorShape {
  /** Forks the loop into the current scope; it runs as soon as the server is activated. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class HqFollowUpReactor extends Context.Service<HqFollowUpReactor, HqFollowUpReactorShape>()(
  "t3/orchestration-v2/HqFollowUpReactor",
) {}

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;

  /** Registry snapshot or null when the settings store fails; null skips the tick. */
  const readRegistry = settings.getSettings.pipe(
    // The store's own effects ask for their service tag; the loop runs outside that context.
    Effect.provideService(Settings.ServerSettingsService, settings),
    Effect.map((stored) => stored.hqRegistry as HqRegistry | null),
    Effect.orElseSucceed(() => null),
  );

  const record = (key: string) =>
    persistRegistryChange((fresh) =>
      Effect.gen(function* () {
        // Decided again on the registry inside the lock: an item settled while this tick
        // ran must not be reminded, and the row is stamped with the write's own clock.
        const now = yield* clock.currentTimeMillis;
        const due = hqFollowUpDue(fresh, now).find((candidate) => candidate.target.key === key);
        if (due === undefined) {
          return {
            persist: false,
            registry: fresh,
            roomId: "",
            rows: [],
            finish: () => Effect.void,
          } as const;
        }
        return {
          persist: true,
          registry: fresh,
          roomId: due.target.roomId,
          rows: [due.row],
          finish: () => Effect.void,
        } as const;
      }),
    ).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );

  const sweep = Effect.gen(function* () {
    const registry = yield* readRegistry;
    if (registry === null) return;
    const now = yield* clock.currentTimeMillis;
    for (const followUp of hqFollowUpDue(registry, now)) {
      yield* record(followUp.target.key).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`hq follow-up reminder for ${followUp.target.key} failed`, { cause }),
        ),
      );
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("hq follow-up sweep failed", { cause })));

  // Sweep first: things that waited while the server was down are reminded as soon as it
  // is up, not one tick later.
  const loop = Effect.forever(
    Effect.gen(function* () {
      yield* sweep;
      yield* Effect.sleep(HQ_FOLLOW_UP_TICK);
    }),
  );

  const shape: HqFollowUpReactorShape = {
    start: Effect.fn("HqFollowUpReactor.start")(function* () {
      yield* forkParked(loop);
    }),
  };
  return shape satisfies HqFollowUpReactorShape;
});

export const layer = Layer.effect(HqFollowUpReactor, make);
