import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../../../../server/runtime.js";

export const Route = createFileRoute(
  "/api/activity/$organizationSlug/$runId/$executionId/timeline",
)({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const { activityDashboard, hub } = await getApplication();
        return activityDashboard == null
          ? new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } })
          : activityDashboard.timeline(request, params, (id) => hub.connectionForDaemon(id));
      },
    },
  },
});
