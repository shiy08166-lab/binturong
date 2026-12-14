import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

const state = vi.hoisted(() => ({ hqMode: "rooms" as string }));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (key: string) => key,
}));

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (selector: (settings: { hqMode: string }) => unknown) =>
    selector({ hqMode: state.hqMode }),
}));

// The footer's notices have their own tests; only the utility menu matters here.
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdatePill: () => null,
  SidebarUpdateArchitectureWarning: () => null,
}));
vi.mock("./SidebarThreadUndoNotice", () => ({ SidebarThreadUndoNotice: () => null }));

it("shows the rooms entry unless setup chose the coding flow", async () => {
  state.hqMode = "rooms";
  await using screen = await render(
    <SidebarProvider>
      <SidebarChromeFooter />
    </SidebarProvider>,
  );
  expect(await screen.getByRole("button", { name: "Contacts" }).element()).toBeInTheDocument();

  state.hqMode = "coding";
  await using hidden = await render(
    <SidebarProvider>
      <SidebarChromeFooter />
    </SidebarProvider>,
  );
  expect(hidden.container.querySelector('[aria-label="Contacts"]')).toBeNull();
  // The way back into the settings switch stays where it was.
  expect(await hidden.getByRole("button", { name: "Settings" }).element()).toBeInTheDocument();
});
