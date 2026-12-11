import { z } from "zod";
import { ProductRequestError } from "../auth/organization-access.js";
import type { AuthServer } from "../auth/server.js";
import { DaemonResponseLostError, type DaemonConnection } from "../daemons/protocol.js";
import { DAEMON_TIMELINE_PAGE_SIZE } from "../daemons/timeline-contract.js";
import type { Database } from "../db/types.js";
import { displayFailureReason } from "../entitlements/denial.js";
import { isTenantRouteNotFoundError, resolveRouteTenant } from "../projects/access.js";
import { formatInvocationRejection } from "../triggers/invocation.js";
import { ACTIVITY_PAGE_SIZE, type ActivityQuery } from "./query-contract.js";
import type {
  ActivityFilterOptions,
  ActivityRun,
  ActivityRunDetail,
  ActivityStep,
  UnmatchedEvent,
  UnmatchedEventDetail,
} from "./store.js";

/** A record as the browser receives it: dates travel as ISO strings. */
type Wire<Row, Dates extends keyof Row> = Omit<Row, Dates> & {
  [Key in Dates]: null extends Row[Key] ? string | null : string;
};

export type ActivityRunView = Wire<ActivityRun, "receivedAt">;
export type UnmatchedEventView = Wire<UnmatchedEvent, "receivedAt">;

interface ListPage<Row> {
  rows: Row[];
  total: number;
  totalCapped: boolean;
  hasNext: boolean;
  page: number;
  pageSize: number;
}

export type ActivityList =
  | ({ view: "runs" } & ListPage<ActivityRunView>)
  | ({ view: "unmatched" } & ListPage<UnmatchedEventView>);

export interface ActivitySnapshot {
  organization: { slug: string };
  list: ActivityList;
  filters: ActivityFilterOptions;
}

export type ActivityStepView = Omit<
  Wire<ActivityStep, "startedAt" | "completedAt">,
  "failureReason"
> & { failureReason: string | null };

export type ActivityRunDetailView = Omit<
  Wire<ActivityRunDetail, "receivedAt" | "createdAt" | "completedAt">,
  "rejection" | "steps"
> & { steps: ActivityStepView[] };

export type UnmatchedEventDetailView = Wire<UnmatchedEventDetail, "receivedAt">;

export type ActivityRecord =
  | { kind: "run"; run: ActivityRunDetailView }
  | { kind: "unmatched"; event: UnmatchedEventDetailView }
  | { kind: "missing" };

const timelineInput = z.object({
  scope: z.object({
    organizationSlug: z.string().min(1).max(100),
    runId: z.uuid(),
    executionId: z.uuid(),
  }),
  after: z
    .string()
    .max(16)
    .regex(/^[0-9]+$/u)
    .transform(Number)
    .pipe(z.int().nonnegative()),
  limit: z
    .string()
    .max(2)
    .regex(/^[0-9]+$/u)
    .transform(Number)
    .pipe(z.int().min(1).max(DAEMON_TIMELINE_PAGE_SIZE)),
});

const timelineHeaders = { "cache-control": "private, no-store" };

/**
 * The organization's runs and unmatched events, as Activity lists and opens them. The query is
 * already in its parsed shape: the URL contract owns every default and every bound.
 */
export class ActivityDashboard {
  constructor(
    private readonly database: Database,
    private readonly auth: AuthServer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async snapshot(
    request: Request,
    organizationSlug: string,
    query: ActivityQuery,
  ): Promise<ActivitySnapshot> {
    const organization = await this.organization(request, organizationSlug);
    const now = this.now();
    const [list, filters] = await Promise.all([
      this.list(organization.id, query, now),
      this.database.activity.filterOptions(organization.id),
    ]);
    return { organization: { slug: organization.slug }, list, filters };
  }

  async record(
    request: Request,
    organizationSlug: string,
    target: { kind: "run" | "unmatched"; id: string },
  ): Promise<ActivityRecord> {
    const organization = await this.organization(request, organizationSlug);
    if (target.kind === "run") {
      const run = await this.database.activity.findRun(organization.id, target.id, this.now());
      return run === undefined ? { kind: "missing" } : { kind: "run", run: runDetailView(run) };
    }
    const event = await this.database.activity.findUnmatched(organization.id, target.id);
    return event === undefined
      ? { kind: "missing" }
      : { kind: "unmatched", event: { ...event, receivedAt: event.receivedAt.toISOString() } };
  }

  async timeline(
    request: Request,
    scope: unknown,
    connectionForDaemon: (daemonId: string) => DaemonConnection | undefined,
  ): Promise<Response> {
    const query = new URL(request.url).searchParams;
    const input = timelineInput.safeParse({
      scope,
      after: query.get("after") ?? "0",
      limit: query.get("limit") ?? String(DAEMON_TIMELINE_PAGE_SIZE),
    });
    if (!input.success) return timelineResponse("invalid_request", 400);
    const {
      scope: { organizationSlug, runId, executionId },
      after,
      limit,
    } = input.data;
    let organizationId: string;
    try {
      organizationId = (await this.organization(request, organizationSlug)).id;
    } catch (error) {
      if (isTenantRouteNotFoundError(error)) return timelineResponse("not_found", 404);
      if (error instanceof ProductRequestError) {
        return timelineResponse("access_denied", error.response().status);
      }
      throw error;
    }

    const target = await this.database.activity.findRunExecutionHost(
      organizationId,
      runId,
      executionId,
    );
    if (target === undefined) return timelineResponse("not_found", 404);
    if (target.daemonId === null) return timelineResponse("unassigned");
    const daemon = await this.database.findDaemonForOrganization(organizationId, target.daemonId);
    if (daemon?.status !== "active" || !daemon.permissions.includes("hub.execute")) {
      return timelineResponse("host_unavailable");
    }
    const connection = connectionForDaemon(daemon.id);
    if (connection === undefined) return timelineResponse("offline");
    if (connection.readTimeline === undefined) return timelineResponse("host_unavailable");

    try {
      const page = await connection.readTimeline(executionId, {
        after,
        limit,
        signal: request.signal,
      });
      if (connectionForDaemon(daemon.id)?.agents !== connection.agents) {
        return timelineResponse("offline");
      }
      return Response.json(page, { headers: timelineHeaders });
    } catch (error) {
      if (error instanceof DaemonResponseLostError) return timelineResponse("offline");
      // Replay errors can originate on the host. Their details can contain conversation text.
      return timelineResponse("history_unavailable", 502);
    }
  }

  private async organization(request: Request, organizationSlug: string) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    return tenant.organization;
  }

  private async list(organizationId: string, query: ActivityQuery, now: Date) {
    const paging = { page: query.page, pageSize: ACTIVITY_PAGE_SIZE };
    if (query.view === "unmatched") {
      const page = await this.database.activity.listUnmatched(organizationId, query, now);
      return {
        view: "unmatched" as const,
        ...page,
        ...paging,
        rows: page.rows.map(receivedOnWire),
      };
    }
    const page = await this.database.activity.listRuns(organizationId, query, now);
    return {
      view: "runs" as const,
      ...page,
      ...paging,
      rows: page.rows.map(receivedOnWire),
    };
  }
}

function timelineResponse(status: string, httpCode = 200): Response {
  return Response.json({ status }, { status: httpCode, headers: timelineHeaders });
}

function runDetailView(run: ActivityRunDetail): ActivityRunDetailView {
  const { rejection, steps, ...rest } = run;
  return {
    ...rest,
    failureReason:
      rejection === null
        ? displayFailureReason(run.failureReason)
        : formatInvocationRejection(rejection),
    receivedAt: run.receivedAt.toISOString(),
    createdAt: run.createdAt.toISOString(),
    completedAt: run.completedAt?.toISOString() ?? null,
    steps: steps.map(stepView),
  };
}

function receivedOnWire<Row extends { receivedAt: Date }>(row: Row): Wire<Row, "receivedAt"> {
  const { receivedAt, ...rest } = row;
  return { ...rest, receivedAt: receivedAt.toISOString() };
}

function stepView(step: ActivityStep): ActivityStepView {
  return {
    ...step,
    failureReason: displayFailureReason(step.failureReason),
    startedAt: step.startedAt?.toISOString() ?? null,
    completedAt: step.completedAt?.toISOString() ?? null,
  };
}
