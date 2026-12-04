import { isLocalAcpAgentDriver } from "@t3tools/client-runtime/provider-clients";

/**
 * Drivers whose sessions run over ACP and whose readiness comes from a probe rather than a
 * sign-in: the ACP Registry agent and the built-in local agents (DSH, Hermes, …), which
 * reuse the Registry machinery with a fixed local command.
 */
export function isAcpSessionDriver(driver: string | null | undefined): boolean {
  return driver === "acpRegistry" || isLocalAcpAgentDriver(driver);
}
