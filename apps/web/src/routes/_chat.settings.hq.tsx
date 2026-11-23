import { createFileRoute } from "@tanstack/react-router";

import { HqRegistrySettingsPanel } from "../components/settings/HqRegistrySettings";

export const Route = createFileRoute("/_chat/settings/hq")({
  component: HqRegistrySettingsPanel,
});
