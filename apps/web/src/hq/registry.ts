import { ThreadId } from "@t3tools/contracts";

export interface HqAgent {
  readonly key: string;
  readonly name: string;
  readonly shortName: string;
  readonly seatThreadId: ThreadId;
  readonly model: string;
  readonly color: string;
}

export type HqRoom =
  | {
      readonly id: string;
      readonly kind: "group";
      readonly name: string;
      readonly threadId: ThreadId;
      readonly memberKeys: readonly string[];
    }
  | {
      readonly id: string;
      readonly kind: "direct";
      readonly name: string;
      readonly threadId: ThreadId;
      readonly agentKey: string;
    };

/** Personal HQ registry. Later phases can hydrate this same shape from user settings. */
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

export const HQ_ROOMS: readonly HqRoom[] = [
  {
    id: "group",
    kind: "group",
    name: "HQ · 四家群聊",
    threadId: ThreadId.make("mcp:d8783261-4d49-461d-8002-88728239aeb8"),
    memberKeys: HQ_AGENTS.map((agent) => agent.key),
  },
  ...HQ_AGENTS.map((agent): HqRoom => ({
    id: agent.key,
    kind: "direct",
    name: agent.name,
    threadId: agent.seatThreadId,
    agentKey: agent.key,
  })),
];

export function hqAgentByThread(threadId: string | null | undefined): HqAgent | undefined {
  if (!threadId) return undefined;
  return HQ_AGENTS.find((agent) => agent.seatThreadId === threadId);
}
