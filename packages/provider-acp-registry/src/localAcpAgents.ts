import { ProviderDriverKind } from "@t3tools/contracts";

/**
 * An agent that speaks ACP over stdio from a fixed local command. Binturong ships each of
 * them as a built-in provider with its own default instance, so the user never has to
 * pick a Registry agent or type the command.
 */
export interface LocalAcpAgentDefinition {
  readonly driverKind: ProviderDriverKind;
  /** Name shown in agent lists and settings. */
  readonly label: string;
  /** Form title of the executable field. */
  readonly executableTitle: string;
  /** Form description of the executable field: where the command comes from. */
  readonly executableDescription: string;
  /** The command as installed, before any Windows shell wrapper is unwrapped. */
  readonly commandPath: string;
  /** Arguments that start the agent's ACP server. */
  readonly commandArgs: ReadonlyArray<string>;
}

export const DSH_AGENT: LocalAcpAgentDefinition = {
  driverKind: ProviderDriverKind.make("dsh"),
  label: "DSH",
  executableTitle: "DSH executable",
  executableDescription:
    "The `dsh` command on this environment. It needs DSH 0.2 or newer, which ships the `acp` profile.",
  commandPath: "dsh",
  commandArgs: ["--profile", "acp"],
};

export const HERMES_AGENT: LocalAcpAgentDefinition = {
  driverKind: ProviderDriverKind.make("hermes"),
  label: "Hermes",
  executableTitle: "Hermes executable",
  executableDescription:
    "The `hermes` command on this environment (hermes-agent.nousresearch.com). It runs its ACP server as `hermes acp`.",
  commandPath: "hermes",
  commandArgs: ["acp"],
};

/** Order is the order agents appear in lists: Binturong's own agent first. */
export const LOCAL_ACP_AGENTS: ReadonlyArray<LocalAcpAgentDefinition> = [DSH_AGENT, HERMES_AGENT];

function localAcpAgentByDriverKind(
  driverKind: string | null | undefined,
): LocalAcpAgentDefinition | null {
  if (typeof driverKind !== "string") return null;
  return LOCAL_ACP_AGENTS.find((agent) => agent.driverKind === driverKind) ?? null;
}

/** True for every built-in agent that talks ACP (DSH, Hermes, …) but not the Registry. */
export function isLocalAcpAgentDriver(driverKind: string | null | undefined): boolean {
  return localAcpAgentByDriverKind(driverKind) !== null;
}
