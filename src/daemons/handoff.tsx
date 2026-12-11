/* oxlint-disable typescript-eslint/no-unsafe-type-assertion -- the generated route type cannot express a server-resolved organization slug */
import { useSnapshotQuery, type Snapshot } from "../queries/index.js";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback } from "react";
import { AuthCard, AuthLayout } from "../components/app/auth-layout.js";
import { CopyField } from "../components/app/copy-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Button } from "../components/ui/button.js";
import { daemonList, type BrowserDaemonList } from "./functions.js";
import { connectedDaemon, daemonsQueryKey } from "./status.js";

const POLL_INTERVAL_MS = 2_000;

export const GRANT_EXECUTE_COMMAND = "carniceria-daemon grant-execution";

export function daemonLoginCommand(origin: string): string {
  return "carniceria-daemon enroll " + origin;
}

/**
 * Where both ways out of the handoff land: the organization's Home, whose checklist carries on
 * from here. Projects are a legacy runtime detail and are not part of onboarding.
 */
export function organizationHomeRoute(organizationSlug: string): string {
  return `/o/${organizationSlug}/home`;
}

/**
 * What the operator is waiting on, decided outside React so every state has a name and a test.
 * A link that has already been made outranks a failed poll: a success is never taken back
 * because the next request timed out.
 */
export type DaemonLink =
  | { state: "checking" }
  | { state: "waiting" }
  | { state: "failed"; message: string }
  | { state: "linked"; slug: string };

export function daemonLink(snapshot: Snapshot<BrowserDaemonList>): DaemonLink {
  if (snapshot.status === "pending") return { state: "checking" };
  if (snapshot.status === "error")
    return {
      state: "failed",
      message: snapshot.error ?? "Hub didn't answer. Check your connection, then check again",
    };
  const connected = connectedDaemon(snapshot.data.daemons);
  return connected === undefined ? { state: "waiting" } : { state: "linked", slug: connected.slug };
}

/**
 * The step between app setup and the dashboard. App onboarding is already complete on the server
 * by the time this renders, so the terminal's own browser tab reaches the CLI authorization page
 * instead of being sent back into setup — this screen is a client-side phase, not a gate.
 */
export function DaemonHandoffEntry({
  accountId,
  organizationId,
  organizationSlug,
  onContinue,
}: {
  accountId: string;
  organizationId: string;
  organizationSlug: string;
  onContinue: () => void;
}) {
  const load = useServerFn(daemonList);
  const snapshot = useSnapshotQuery({
    queryKey: daemonsQueryKey(accountId, organizationId),
    queryFn: () => load({ data: { organizationSlug } }),
    refetchInterval: POLL_INTERVAL_MS,
  });
  const retry = snapshot.refetch;
  const navigate = useNavigate();
  /**
   * Connecting and skipping end the same way: at organization Home. The route has to be
   * committed before the phase is dropped — dropping it first would render the dashboard at
   * whatever URL onboarding happens to be standing on, and flash the project list on the way.
   */
  const leave = useCallback(() => {
    void (async () => {
      await navigate({ to: organizationHomeRoute(organizationSlug) as never });
      onContinue();
    })();
  }, [navigate, onContinue, organizationSlug]);
  return (
    <DaemonHandoffView
      link={daemonLink(snapshot)}
      // The address the operator reached this Hub at is the address their daemon has to be told.
      // Only a click in app setup reaches this step, so there is no server render to guard.
      command={daemonLoginCommand(window.location.origin)}
      onRetry={retry}
      onContinue={leave}
    />
  );
}

export function DaemonHandoffView({
  link,
  command,
  onRetry,
  onContinue,
}: {
  link: DaemonLink;
  command: string;
  onRetry: () => void;
  onContinue: () => void;
}) {
  if (link.state === "linked") {
    return (
      <AuthLayout width="md">
        <AuthCard
          title="Daemon connected"
          description={`${link.slug} is connected to this Hub. Create a trigger to try the connection`}
          descriptionRole="status"
        >
          <Button onClick={onContinue}>Continue</Button>
        </AuthCard>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout width="md">
      <AuthCard
        title="Connect a daemon"
        description="Hub runs your workflows on daemons you own. Run this on the machine where your code lives:"
      >
        <CopyField label="Command" value={command} />
        <p className="text-sm text-muted-foreground">
          Approve enrollment in your browser, then start the daemon with carniceria-daemon run.
        </p>
        <LinkProgress link={link} onRetry={onRetry} />
        <Button variant="ghost" onClick={onContinue}>
          Do this later
        </Button>
      </AuthCard>
    </AuthLayout>
  );
}

/**
 * Waiting is the ordinary case and reads as a quiet status line. A failed check is the one thing
 * the operator can act on here, so it gets an alert and its own retry — the command stays on
 * screen either way, because nothing about it has changed.
 */
function LinkProgress({ link, onRetry }: { link: DaemonLink; onRetry: () => void }) {
  if (link.state === "failed") {
    return (
      <FailureAlert
        title="Hub couldn't check for daemons"
        error={link.message}
        fallback="Hub didn't answer. Check your connection, then check again"
        onRetry={onRetry}
      />
    );
  }
  return (
    <LoadingLine>
      {link.state === "checking" ? "Checking for daemons…" : "Waiting for a daemon to connect…"}
    </LoadingLine>
  );
}
