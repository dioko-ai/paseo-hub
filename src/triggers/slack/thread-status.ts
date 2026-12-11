import type { Database, SlackThreadRunTarget, SlackThreadStatusKey } from "../../db/types.js";
import { reportFailure, retryAdvice } from "../../failures/index.js";
import type { TriggerSource } from "../index.js";
import type { SlackBotClient } from "./client.js";

const POLL_MS = 2_000;
// The compatibility indicator expires after two minutes, including for long-running agents.
const REFRESH_MS = 45_000;
const RETRY_MS = 10_000;
const BATCH_SIZE = 12;
// A lock holds one database connection and the callback uses another for its queries. Leave
// capacity for the application and cap the number of concurrent status calls across all apps.
const MAX_CONCURRENT_STATUS_CALLS = 3;
const statusCalls = new Set<Promise<void>>();

async function withStatusCapacity(operation: () => Promise<void>): Promise<void> {
  while (statusCalls.size >= MAX_CONCURRENT_STATUS_CALLS) {
    await Promise.race(statusCalls);
  }
  const result = operation();
  const settled = result.catch(() => undefined);
  statusCalls.add(settled);
  try {
    await result;
  } finally {
    statusCalls.delete(settled);
  }
}

export function createSlackThreadStatus(options: {
  database: Database;
  appId: string;
  client: SlackBotClient;
  now?: () => Date;
}) {
  const { database } = options;
  const now = options.now ?? (() => new Date());
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> | undefined;
  let stopping = false;

  async function reconcile(target: SlackThreadRunTarget) {
    const key = JSON.stringify([
      "slack-thread-status",
      target.connectionId,
      target.channelId,
      target.threadTs,
    ]);
    await withStatusCapacity(() =>
      database.withAdvisoryLock(key, async () => {
        if (stopping) return;
        const task = await database.findDueSlackThreadStatus(target, now());
        if (task === undefined) return;
        const processing = await database.hasActiveSlackThreadRun(target);
        if (processing || task.processingAttempted) {
          if (processing && !task.processingAttempted) {
            // A worker can die after Slack changes the indicator and before it acknowledges the
            // write. Record the possible side effect first so a later worker knows to clear it.
            await database.markSlackThreadProcessingAttempt(target);
          }
          try {
            await options.client.setThreadStatus?.({
              organizationId: target.organizationId,
              teamId: target.teamId,
              connectionId: target.connectionId,
              channelId: target.channelId,
              threadTs: target.threadTs,
              processing,
            });
          } catch (error) {
            reportFailure(
              error,
              { operation: "slack.thread.status", component: "triggers", provider: "slack" },
              { diagnostic: { teamId: target.teamId, processing } },
            );
            const retry = retryAdvice(error);
            if (retry.retryable) {
              await database.deferSlackThreadStatus(
                target,
                new Date(now().getTime() + Math.max(RETRY_MS, retry.retryAfterMs)),
              );
            } else {
              await database.settleSlackThreadStatus(task, null);
            }
            return;
          }
        }
        // Respect a newer wakeup queued while we awaited Slack, including a terminal transition
        // from another worker or a reply that implicitly cleared the compatibility indicator.
        await database.settleSlackThreadStatus(
          task,
          processing ? new Date(now().getTime() + REFRESH_MS) : null,
        );
      }),
    );
  }

  async function drain() {
    const tasks = await database.listDueSlackThreadStatuses(options.appId, now(), BATCH_SIZE);
    for (const target of tasks) {
      if (stopping) return;
      try {
        await reconcile(target);
      } catch (error) {
        reportFailure(error, {
          operation: "slack.thread.status.reconcile",
          component: "triggers",
          provider: "slack",
        });
      }
    }
  }

  function processAvailable(): Promise<void> {
    if (stopping || options.client.setThreadStatus === undefined) return Promise.resolve();
    current ??= drain().finally(() => {
      current = undefined;
    });
    return current;
  }

  function tick() {
    void processAvailable().catch((error: unknown) => {
      reportFailure(error, {
        operation: "slack.thread.status.worker",
        component: "triggers",
        provider: "slack",
      });
    });
  }

  const source: TriggerSource = {
    async start() {
      if (timer !== undefined || options.client.setThreadStatus === undefined) return;
      stopping = false;
      timer = setInterval(tick, POLL_MS);
      timer.unref();
      tick();
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      timer = undefined;
      await current;
    },
  };

  return {
    source,
    processAvailable,
    async schedule(target: SlackThreadStatusKey, create: boolean) {
      if (options.client.setThreadStatus === undefined) return;
      await database.scheduleSlackThreadStatus(target, now(), create);
    },
  };
}
