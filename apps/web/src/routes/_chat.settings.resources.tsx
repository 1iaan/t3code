import { createFileRoute } from "@tanstack/react-router";
import { ResourceSharingSettings } from "../components/settings/ResourceSharingSettings";

export const Route = createFileRoute("/_chat/settings/resources")({
  component: ResourceSharingSettings,
});
