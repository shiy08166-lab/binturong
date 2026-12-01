import { createFileRoute } from "@tanstack/react-router";

import { HqPanoramaPage } from "~/components/hq/HqPanoramaPage";

export const Route = createFileRoute("/_chat/hq/panorama")({
  component: HqPanoramaRoute,
});

function HqPanoramaRoute() {
  return <HqPanoramaPage />;
}
