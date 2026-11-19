import { createFileRoute } from "@tanstack/react-router";

import { HqPage } from "~/components/hq/HqPage";

export const Route = createFileRoute("/_chat/hq/$roomId")({
  component: HqRoute,
});

function HqRoute() {
  const { roomId } = Route.useParams();
  return <HqPage roomId={roomId} />;
}
