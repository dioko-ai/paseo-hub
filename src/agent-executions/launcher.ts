import { activityHref } from "../activity/query-contract.js";
import type { BrowserOrganizationAccess } from "../auth/browser-organization-access.js";
import { ProductRequestError } from "../auth/organization-access.js";
import type { Database } from "../db/types.js";
import { parseExecutionLinkId } from "./link.js";

const privacyHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

export function createExecutionLauncher(
  database: Database | null,
  auth: Pick<BrowserOrganizationAccess, "resolveAccount"> | undefined,
) {
  return async (request: Request, id: string): Promise<Response> => {
    const executionId = parseExecutionLinkId(id);
    if (executionId === undefined || database === null || auth === undefined) return notFound();

    let userId: string;
    try {
      userId = (await auth.resolveAccount(request)).account.id;
    } catch (error) {
      if (!(error instanceof ProductRequestError)) throw error;
      const status = error.response().status;
      if (status !== 401 && status !== 403) throw error;
      const resume = new URLSearchParams({ openExecution: executionId });
      return new Response(null, {
        status: 303,
        headers: { ...privacyHeaders, location: `/?${resume}` },
      });
    }

    const execution = await database.findAgentExecutionById(executionId);
    if (!execution) return notFound();
    const slug = await database.findOrganizationSlugById(execution.organizationId);
    if (!slug) return notFound();
    const tenant = await database.resolveTenantRouteAccess(userId, slug);
    if (tenant?.organization.id !== execution.organizationId) return notFound();

    const runId = await database.activity.findRunIdForExecution(executionId);
    return new Response(null, {
      status: 303,
      headers: {
        ...privacyHeaders,
        location: activityHref(slug, runId === undefined ? {} : { selected: runId }),
      },
    });
  };
}

function notFound(): Response {
  return new Response("Not Found", { status: 404, headers: privacyHeaders });
}
