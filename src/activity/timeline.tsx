/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- the step and cursor controls are local to the open run */
import { useEffect, useState } from "react";
import { z } from "zod";
import { CodeBlock } from "../components/app/copy-field.js";
import { Disclosure } from "../components/app/disclosure.js";
import { formatAbsolute } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StatusLine } from "../components/app/status-line.js";
import { Button } from "../components/ui/button.js";
import {
  DAEMON_TIMELINE_PAGE_SIZE,
  DaemonTimelinePageSchema,
  type DaemonTimelineEntry,
} from "../daemons/timeline-contract.js";
import type { ActivityRunDetailView } from "./dashboard.js";
import { PREVIEW_CUT } from "./presentation.js";

const TIMELINE_POLL_MS = 1_500;
const TIMELINE_RECONNECT_MS = 5_000;

const replayResponse = z.union([
  DaemonTimelinePageSchema,
  z.object({ status: z.enum(["offline", "unassigned", "host_unavailable", "forbidden"]) }),
]);

const ENTRY_LABELS = {
  prompt: "Submitted prompt",
  message: "Agent message",
  tool: "Tool activity",
  result: "Turn result",
} as const satisfies Record<DaemonTimelineEntry["type"], string>;

type ReplayResponse = z.infer<typeof replayResponse>;
type ReplayStatus = ReplayResponse["status"] | "loading" | "error";

export function RunTimeline({
  organizationSlug,
  run,
}: {
  organizationSlug: string;
  run: ActivityRunDetailView;
}) {
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const firstExecutionId = run.steps.find((step) => step.execution !== null)?.execution?.id;
  const openId = selection === undefined ? firstExecutionId : selection;
  if (firstExecutionId === undefined) return null;
  return (
    <Section title="Timeline">
      {run.steps.map((step) => {
        const execution = step.execution;
        if (execution === null) return null;
        const open = openId === execution.id;
        const path = `/api/activity/${encodeURIComponent(organizationSlug)}/${run.id}/${execution.id}/timeline`;
        return (
          <Disclosure
            key={execution.id}
            id={`execution-timeline-${execution.id}`}
            title={step.stepId}
            open={open}
            onOpenChange={(next) => setSelection(next ? execution.id : null)}
          >
            {open ? (
              <div className="grid min-w-0 gap-4">
                {execution.prompt === null ? null : (
                  <div className="grid min-w-0 gap-1">
                    <p className="text-xs text-muted-foreground">
                      Rendered prompt{execution.prompt.truncated ? ` · ${PREVIEW_CUT}` : ""}
                    </p>
                    <CodeBlock label="Rendered prompt">{execution.prompt.text}</CodeBlock>
                  </div>
                )}
                <TimelineHistory
                  path={path}
                  executionId={execution.id}
                  active={step.status === "running" || step.status === "pending"}
                />
              </div>
            ) : null}
          </Disclosure>
        );
      })}
    </Section>
  );
}

function TimelineHistory({
  path,
  executionId,
  active,
}: {
  path: string;
  executionId: string;
  active: boolean;
}) {
  // Store page starts only. Revisiting a page reads it from the host again.
  const [starts, setStarts] = useState<readonly number[]>([0]);
  const [index, setIndex] = useState(0);
  const after = starts[index] ?? 0;
  return (
    <TimelineWindow
      key={after}
      path={path}
      executionId={executionId}
      active={active}
      after={after}
      onPrevious={index === 0 ? undefined : () => setIndex(index - 1)}
      onNext={(cursor) => {
        setStarts([...starts.slice(0, index + 1), cursor]);
        setIndex(index + 1);
      }}
    />
  );
}

function TimelineWindow({
  path,
  executionId,
  active,
  after,
  onPrevious,
  onNext,
}: {
  path: string;
  executionId: string;
  active: boolean;
  after: number;
  onPrevious: (() => void) | undefined;
  onNext: (cursor: number) => void;
}) {
  const [events, setEvents] = useState<readonly DaemonTimelineEntry[]>([]);
  const [status, setStatus] = useState<ReplayStatus>("loading");
  const [next, setNext] = useState<number>();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let read: readonly DaemonTimelineEntry[] = [];
    let cursor = after;

    async function poll() {
      try {
        const remaining = DAEMON_TIMELINE_PAGE_SIZE - read.length;
        const limit = Math.max(1, remaining);
        const data = await readReplay(path, cursor, limit, controller.signal);
        if (controller.signal.aborted) return;
        if (data.status !== "available") {
          setStatus(data.status);
          if (data.status !== "offline" && data.status !== "unassigned") {
            setEvents([]);
            setNext(undefined);
            read = [];
            cursor = after;
          }
          if (
            data.status === "offline" ||
            (active && ["expired", "unassigned"].includes(data.status))
          ) {
            timer = setTimeout(() => void poll(), TIMELINE_RECONNECT_MS);
          }
          return;
        }
        if (
          data.events.length > limit ||
          data.events.some((entry) => entry.executionId !== executionId || entry.cursor <= cursor)
        ) {
          throw new Error("Timeline response was out of scope");
        }
        setStatus("available");
        if (remaining === 0 && data.events.length !== 0) {
          setNext(cursor);
          return;
        }
        if (data.events.length !== 0) {
          read = [...read, ...data.events];
          cursor = data.cursor;
        }
        setEvents(read);
        setNext(data.hasMore ? cursor : undefined);
        if ((active || data.live) && !data.hasMore) {
          timer = setTimeout(() => void poll(), TIMELINE_POLL_MS);
        }
      } catch {
        if (controller.signal.aborted) return;
        setStatus("error");
        timer = setTimeout(() => void poll(), TIMELINE_RECONNECT_MS);
      }
    }

    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, after, executionId, path]);

  return (
    <>
      <StatusLine>{timelineStatus(status, active, events.length === 0)}</StatusLine>
      {events.length === 0 ? null : (
        <ol className="grid min-w-0 gap-3" aria-label="Timeline events">
          {events.map((event) => (
            <li key={event.cursor} className="grid min-w-0 gap-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <p className="text-sm text-foreground">{ENTRY_LABELS[event.type]}</p>
                <time dateTime={event.timestamp} className="text-xs text-muted-foreground">
                  {formatAbsolute(event.timestamp)}
                </time>
              </div>
              <CodeBlock label={ENTRY_LABELS[event.type]}>{event.text}</CodeBlock>
            </li>
          ))}
        </ol>
      )}
      {onPrevious === undefined && next === undefined ? null : (
        <div className="flex flex-wrap gap-2">
          {onPrevious === undefined ? null : (
            <Button variant="outline" size="sm" onClick={onPrevious}>
              Earlier events
            </Button>
          )}
          {next === undefined ? null : (
            <Button variant="outline" size="sm" onClick={() => onNext(next)}>
              Later events
            </Button>
          )}
        </div>
      )}
    </>
  );
}

async function readReplay(
  path: string,
  after: number,
  limit: number,
  signal: AbortSignal,
): Promise<ReplayResponse> {
  const params = new URLSearchParams({ after: String(after), limit: String(limit) });
  const response = await fetch(`${path}?${params}`, { signal, cache: "no-store" });
  if ([401, 403, 404].includes(response.status)) return { status: "forbidden" };
  if (!response.ok) throw new Error("Timeline request failed");
  return replayResponse.parse(await response.json());
}

function timelineStatus(status: ReplayStatus, active: boolean, empty: boolean): string {
  switch (status) {
    case "loading":
      return "Loading host history";
    case "offline":
      return "Host offline. History will resume when it reconnects";
    case "expired":
      return active ? "Waiting for host history" : "Host history has expired or is missing";
    case "unassigned":
      return active ? "Waiting for a host" : "This execution ended before a host was assigned";
    case "host_unavailable":
      return "Host history is unavailable for this execution";
    case "forbidden":
      return "Timeline access is unavailable";
    case "error":
      return "Could not load host history. Retrying";
    case "available":
      if (!empty) return "";
      return active ? "Waiting for timeline events" : "No timeline events";
    default:
      return "Could not load host history";
  }
}
