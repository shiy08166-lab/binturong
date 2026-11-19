import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/hq/")({
  beforeLoad: () => {
    throw redirect({ to: "/hq/$roomId", params: { roomId: "group" }, replace: true });
  },
});
