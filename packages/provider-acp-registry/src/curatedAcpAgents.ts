/**
 * Agents Binturong adds to the ACP Registry search itself. A curated entry launches a
 * local ACP command, so adding one creates a local instance instead of preparing a
 * registry distribution.
 */
export interface CuratedAcpAgent {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly website: string;
  readonly aliases: ReadonlyArray<string>;
  readonly localCommand: {
    readonly commandPath: string;
    readonly commandArgs: ReadonlyArray<string>;
  };
}

export const CURATED_ACP_AGENTS: ReadonlyArray<CuratedAcpAgent> = [
  {
    id: "binturong-zcode",
    name: "ZCode",
    version: "community",
    description:
      "Z.ai's GLM coding agent through the community zcode-acp-server bridge (not an official ZCode ACP). Needs the ZCode app installed and signed in, and `npm i -g zcode-acp-server`.",
    website: "https://github.com/william0wang/zcode-acp",
    aliases: ["zcode", "z ai", "zai", "zhipu", "glm", "zlm", "bigmodel"],
    localCommand: { commandPath: "zcode-acp-server", commandArgs: [] },
  },
];

/** Extra search terms for registry agents, keyed by registry agent id. */
export const ACP_REGISTRY_SEARCH_ALIASES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "codebuddy-code": ["workbuddy", "tencent", "cbk"],
};

/**
 * Curated entries only answer a search: an empty query is the Registry's own browse list.
 */
export function curatedSearchRank(agent: CuratedAcpAgent, query: string): number | undefined {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  const tokens = `${agent.id} ${agent.name} ${agent.aliases.join(" ")}`
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  return normalized.split(/\s+/u).every((term) => tokens.some((token) => token.startsWith(term)))
    ? 20
    : undefined;
}
