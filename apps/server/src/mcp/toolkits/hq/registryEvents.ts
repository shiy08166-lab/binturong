import type { HqMessageSetting } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

/**
 * In-process fan-out of HQ registry message rows (Step 11): the locked write path
 * publishes appended rows over one unbounded PubSub and listeners (the moderator
 * reactor) subscribe instead of polling. Dependency-free so the composition root can
 * merge one memoized instance everywhere; without the service in scope nothing publishes.
 */

/** One appended room message row, as persisted by the locked write path. */
export interface HqRegistryWriteEvent {
  readonly type: "message";
  readonly row: HqMessageSetting;
}

export interface HqRegistryEventsShape {
  /** Publish one write event; returns immediately even with no subscriber. */
  readonly publish: (event: HqRegistryWriteEvent) => Effect.Effect<void>;
  /** Stream of every subsequent write event; unsubscribed periods simply drop rows. */
  readonly subscribe: Stream.Stream<HqRegistryWriteEvent>;
}

export class HqRegistryEvents extends Context.Service<HqRegistryEvents, HqRegistryEventsShape>()(
  "t3/mcp/toolkits/hq/registryEvents/HqRegistryEvents",
) {}

/**
 * One unbounded PubSub behind the service. Layer memoization guarantees a single
 * instance per runtime build: provide this layer once at the composition root and
 * every stack that merges the core dependencies shares the same bus.
 */
export const layer: Layer.Layer<HqRegistryEvents> = Layer.effect(
  HqRegistryEvents,
  Effect.map(PubSub.unbounded<HqRegistryWriteEvent>(), (bus): HqRegistryEventsShape => {
    const shape: HqRegistryEventsShape = {
      publish: (event) => Effect.asVoid(PubSub.publish(bus, event)),
      subscribe: Stream.fromPubSub(bus),
    };
    return shape;
  }),
);
