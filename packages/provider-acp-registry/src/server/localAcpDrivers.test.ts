import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { DshSettings, HermesSettings, localAcpSettingsToAcpRegistrySettings } from "../settings.ts";
import { LOCAL_ACP_AGENTS } from "../localAcpAgents.ts";

import { AcpRegistryDriver, buildCheckedAcpRegistrySnapshot, LOCAL_ACP_DRIVERS } from "./driver.ts";
import {
  ACP_REGISTRY_SEARCH_ALIASES,
  CURATED_ACP_AGENTS,
  curatedSearchRank,
} from "../curatedAcpAgents.ts";

const decodeDshSettings = Schema.decodeSync(DshSettings);
const decodeHermesSettings = Schema.decodeSync(HermesSettings);
const DSH_DRIVER_KIND = ProviderDriverKind.make("dsh");
const [DshDriver, HermesDriver] = LOCAL_ACP_DRIVERS;
const identity = {
  instanceId: ProviderInstanceId.make("dsh"),
  displayName: "DSH",
  accentColor: undefined,
  continuationKey: "dsh:instance:dsh",
};

describe("local ACP agents", () => {
  it("registers one built-in driver per agent, each with its own default slot", () => {
    expect(LOCAL_ACP_DRIVERS.map((driver) => [driver.driverKind, driver.metadata])).toEqual([
      ["dsh", { displayName: "DSH", supportsMultipleInstances: false, hasDefaultInstance: true }],
      [
        "hermes",
        { displayName: "Hermes", supportsMultipleInstances: false, hasDefaultInstance: true },
      ],
    ]);
    expect(LOCAL_ACP_AGENTS.map((agent) => agent.driverKind)).toEqual(["dsh", "hermes"]);
    // The Registry keeps its own identity: many agents, no default slot.
    expect(AcpRegistryDriver.driverKind).toBe("acpRegistry");
    expect(AcpRegistryDriver.metadata.hasDefaultInstance).toBe(false);
  });

  it("defaults to each agent's documented ACP command", () => {
    expect(DshDriver.defaultConfig()).toEqual({
      commandPath: "dsh",
      commandArgs: ["--profile", "acp"],
      enabled: true,
      authMethodId: "",
      customModels: [],
    });
    expect(HermesDriver.defaultConfig()).toMatchObject({
      commandPath: "hermes",
      commandArgs: ["acp"],
      enabled: true,
    });
  });

  it("maps onto the local ACP Registry settings without a Registry agent", () => {
    const settings = localAcpSettingsToAcpRegistrySettings(
      decodeDshSettings({ commandPath: "dsh-nightly" }),
    );
    expect(settings).toMatchObject({
      source: "local",
      agentId: "",
      commandPath: "dsh-nightly",
      commandArgs: ["--profile", "acp"],
      distribution: "auto",
    });
    const hermes = localAcpSettingsToAcpRegistrySettings(
      decodeHermesSettings({ commandPath: "C:\\Tools\\hermes.exe" }),
    );
    expect(hermes).toMatchObject({
      source: "local",
      commandPath: "C:\\Tools\\hermes.exe",
      commandArgs: ["acp"],
    });
  });

  it("stamps snapshots with the agent's identity instead of the Registry's", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      driverKind: DSH_DRIVER_KIND,
      label: "DSH",
      settings: localAcpSettingsToAcpRegistrySettings(DshDriver.defaultConfig()),
      checkedAt: "2026-12-04T10:00:00.000Z",
      inspection: { status: "failed", message: 'profile "acp" does not exist' },
    });
    expect(provider.driver).toBe("dsh");
    expect(provider.displayName).toBe("DSH");
    const hermesProvider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      instanceId: ProviderInstanceId.make("hermes"),
      displayName: "Hermes",
      driverKind: ProviderDriverKind.make("hermes"),
      label: "Hermes",
      settings: localAcpSettingsToAcpRegistrySettings(HermesDriver.defaultConfig()),
      checkedAt: "2026-12-04T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "",
        version: "0.22.5",
        distribution: "local",
      },
    });
    expect(hermesProvider.driver).toBe("hermes");
    expect(hermesProvider.displayName).toBe("Hermes");
    // Registry snapshots keep their own driver.
    const registryProvider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      instanceId: ProviderInstanceId.make("acpRegistry_test"),
      displayName: "Test ACP",
      settings: localAcpSettingsToAcpRegistrySettings(DshDriver.defaultConfig()),
      checkedAt: "2026-12-04T10:00:00.000Z",
      inspection: { status: "failed", message: "not found" },
    });
    expect(registryProvider.driver).toBe("acpRegistry");
  });
});

describe("curated search entries", () => {
  it("match on their name and aliases only", () => {
    const zcode = CURATED_ACP_AGENTS.find((agent) => agent.name === "ZCode");
    if (zcode === undefined) throw new Error("The ZCode curated entry is missing");
    expect(curatedSearchRank(zcode, "zcode")).toBe(20);
    expect(curatedSearchRank(zcode, "Zhipu GLM")).toBe(20);
    expect(curatedSearchRank(zcode, "hermes")).toBeUndefined();
    // An empty query is the Registry's browse list: curated entries stay out of it.
    expect(curatedSearchRank(zcode, "")).toBeUndefined();
  });

  it("give registry agents their product aliases", () => {
    // WorkBuddy ships CodeBuddy Code under its own registry id.
    expect(ACP_REGISTRY_SEARCH_ALIASES["codebuddy-code"]).toContain("workbuddy");
  });
});
