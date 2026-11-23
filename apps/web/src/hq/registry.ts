import { ThreadId, type HqRegistry, type HqRoomSetting } from "@t3tools/contracts";

export interface HqAgent {
  readonly key: string;
  readonly name: string;
  readonly shortName: string;
  readonly seatThreadId: ThreadId;
  readonly model: string;
  readonly color: string;
}

export type HqRoom = HqRoomSetting;

export interface HqRegistryView {
  readonly agents: readonly HqAgent[];
  readonly rooms: readonly HqRoom[];
}

/**
 * Built-in registry: today's four contacts and five rooms. A saved registry in host
 * settings wins; this stays as the fallback so a fresh install still opens HQ.
 */
export const HQ_AGENTS: readonly HqAgent[] = [
  {
    key: "dsh",
    name: "DSH",
    shortName: "D",
    seatThreadId: ThreadId.make("mcp:83a0aa90-2d32-47ad-a00d-4d8e5b4a20ef"),
    model: "qwen4-max-preview",
    color: "#2878d0",
  },
  {
    key: "claude",
    name: "Claude Code",
    shortName: "C",
    seatThreadId: ThreadId.make("mcp:0a797df1-03d5-4a1e-8195-3f4abbbcea4b"),
    model: "MiniMax-M3.1-Flash",
    color: "#c06c3e",
  },
  {
    key: "opencode",
    name: "OpenCode",
    shortName: "O",
    seatThreadId: ThreadId.make("mcp:6a67d3a6-2936-49a6-b6ba-eaaa60c58e9d"),
    model: "mimo-v2.6-flash",
    color: "#328264",
  },
  {
    key: "codex",
    name: "Codex",
    shortName: "X",
    seatThreadId: ThreadId.make("mcp:20b7b096-c155-41a0-b30a-39f5211bc7ac"),
    model: "gpt-6-astra",
    color: "#7963b6",
  },
];

export const HQ_GROUP_ROOM: HqRoom = {
  id: "group",
  kind: "group",
  name: "HQ · 四家群聊",
  threadId: ThreadId.make("mcp:d8783261-4d49-461d-8002-88728239aeb8"),
  memberKeys: HQ_AGENTS.map((agent) => agent.key),
};

export const HQ_ROOMS: readonly HqRoom[] = [
  HQ_GROUP_ROOM,
  ...HQ_AGENTS.map((agent): HqRoom => ({
    id: agent.key,
    kind: "direct",
    name: agent.name,
    threadId: agent.seatThreadId,
    agentKey: agent.key,
  })),
];

const BUILT_IN: HqRegistryView = { agents: HQ_AGENTS, rooms: HQ_ROOMS };

/**
 * A saved registry may name a contact that no longer exists (or was never written),
 * so drop direct rooms without a member and rooms that duplicate an id. Anything that
 * leaves no usable room falls back to the built-in registry instead of an empty HQ.
 */
export function resolveHqRegistry(saved: HqRegistry | null | undefined): HqRegistryView {
  const agents = saved && saved.agents.length > 0 ? saved.agents : null;
  const rooms = saved && saved.rooms.length > 0 ? saved.rooms : null;
  if (!agents && !rooms) return BUILT_IN;
  const resolvedAgents: readonly HqAgent[] = agents ?? HQ_AGENTS;
  const agentKeys = new Set(resolvedAgents.map((agent) => agent.key));
  const seenRoomIds = new Set<string>();
  const resolvedRooms = (rooms ?? HQ_ROOMS).filter((room) => {
    if (room.kind === "direct" && !agentKeys.has(room.agentKey)) return false;
    if (seenRoomIds.has(room.id)) return false;
    seenRoomIds.add(room.id);
    return true;
  });
  if (resolvedRooms.length === 0) return BUILT_IN;
  return { agents: resolvedAgents, rooms: resolvedRooms };
}

export function hqAgentByThread(
  agents: readonly HqAgent[],
  threadId: string | null | undefined,
): HqAgent | undefined {
  if (!threadId) return undefined;
  return agents.find((agent) => agent.seatThreadId === threadId);
}

export function hqDirectAgent(
  agents: readonly HqAgent[],
  room: HqRoom | undefined,
): HqAgent | undefined {
  return room?.kind === "direct" ? agents.find((agent) => agent.key === room.agentKey) : undefined;
}

export function hqDirectRoom(rooms: readonly HqRoom[], agent: HqAgent): HqRoom | undefined {
  return rooms.find((room) => room.kind === "direct" && room.agentKey === agent.key);
}

/** An editable snapshot of what HQ currently shows (saved registry or the built-in one). */
export function hqRegistryToEditable(saved: HqRegistry | null | undefined): HqRegistry {
  const view = resolveHqRegistry(saved);
  return {
    agents: view.agents.map((agent) => ({ ...agent })),
    rooms: view.rooms.map((room) => ({ ...room })),
  };
}

export function hqRegistryUpsertAgent(
  registry: HqRegistry,
  agent: HqRegistry["agents"][number],
): HqRegistry {
  const exists = registry.agents.some((current) => current.key === agent.key);
  return {
    ...registry,
    agents: exists
      ? registry.agents.map((current) => (current.key === agent.key ? agent : current))
      : [...registry.agents, agent],
  };
}

/** Removing a contact also drops its direct room and its membership in every group. */
export function hqRegistryRemoveAgent(registry: HqRegistry, key: string): HqRegistry {
  return {
    agents: registry.agents.filter((agent) => agent.key !== key),
    rooms: registry.rooms
      .filter((room) => room.kind !== "direct" || room.agentKey !== key)
      .map((room) =>
        room.kind === "group"
          ? { ...room, memberKeys: room.memberKeys.filter((memberKey) => memberKey !== key) }
          : room,
      ),
  };
}

export function hqRegistryUpsertRoom(
  registry: HqRegistry,
  room: HqRegistry["rooms"][number],
): HqRegistry {
  const exists = registry.rooms.some((current) => current.id === room.id);
  return {
    ...registry,
    rooms: exists
      ? registry.rooms.map((current) => (current.id === room.id ? room : current))
      : [...registry.rooms, room],
  };
}

export function hqRegistryRemoveRoom(registry: HqRegistry, id: string): HqRegistry {
  return { ...registry, rooms: registry.rooms.filter((room) => room.id !== id) };
}
