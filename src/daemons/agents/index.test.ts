import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { DaemonAgents, type AgentEvent } from "./index.js";
import type { DaemonCreateAgentOptions } from "../protocol.js";
import type { DaemonOperation, DaemonRun } from "../wire.js";

const sessionId = randomUUID();
const executionId = randomUUID();
const prompt = "Full prompt text. ".repeat(1_000);
const options: DaemonCreateAgentOptions = {
  provider: "codex",
  cwd: "/workspace",
  title: "Title",
  workspaceTitle: "Workspace",
  env: { REQUEST_ENV: "configured" },
  providerOptions: { sandbox_mode: "workspace-write" },
};

function run(status: DaemonRun["status"] = "running"): DaemonRun {
  return {
    sessionId,
    executionId,
    status,
    threadId: "thread",
    turnId: "turn",
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    error: null,
  };
}

test("keeps session setup separate from full prompt delivery with a stable execution ID", async () => {
  const requests: DaemonOperation[] = [];
  const agents = new DaemonAgents(async (operation) => {
    requests.push(operation);
    return operation.op === "session.create"
      ? { id: sessionId, workspaceId: sessionId, status: "idle" }
      : run();
  });
  const created = await agents.create(sessionId, options);
  await agents.send(created.id, executionId, prompt);
  expect(requests).toEqual([
    { op: "session.create", sessionId, options },
    { op: "execution.dispatch", sessionId, executionId, prompt },
  ]);
});

test("routes a shared-turn update only to the execution that received it", async () => {
  const first = vi.fn<(event: AgentEvent) => void>();
  const second = vi.fn();
  const agents = new DaemonAgents(async () => null);
  await agents.watch(sessionId, first, executionId);
  const otherId = randomUUID();
  const unsubscribe = await agents.watch(sessionId, second, otherId);

  agents.receiveRun(run("completed"));
  agents.receiveRun(run("completed"));
  agents.receiveRun({ ...run("unknown"), sessionId: randomUUID(), executionId: otherId });
  agents.receiveActivity(otherId, sessionId);
  unsubscribe();
  agents.receiveActivity(otherId, sessionId);

  expect(first).toHaveBeenCalledTimes(1);
  expect(first.mock.calls[0]?.[0]).toMatchObject({
    type: "agent_update",
    agent: { status: "idle" },
  });
  expect(second).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "agent_stream" }));
});

test("surfaces ambiguous durable submission and never retries it through the agent client", async () => {
  const requester = vi.fn(async () => run("unknown"));
  const agents = new DaemonAgents(requester);
  await expect(agents.send(sessionId, executionId, prompt)).rejects.toThrow(
    "provider_submission_unknown",
  );
  expect(requester).toHaveBeenCalledTimes(1);
});

test("delivers a terminal status from a stored execution receipt after reconnect", async () => {
  const request = vi.fn(async () => run("unknown"));
  const listener = vi.fn();
  const agents = new DaemonAgents(request);
  await agents.watch(sessionId, listener, executionId);
  expect(request).toHaveBeenCalledWith({ op: "execution.status", executionId, sessionId });
  expect(listener).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "submission_unknown",
      agentId: sessionId,
    }),
  );
});

test("reconciles an acknowledged dispatch without sending the provider prompt again", async () => {
  const request = vi.fn(async () => run("running"));
  const agents = new DaemonAgents(request);
  await agents.watch(sessionId, () => {}, executionId);
  await agents.send(sessionId, executionId, prompt);
  expect(request.mock.calls).toEqual([[{ op: "execution.status", sessionId, executionId }]]);
});

test("redelivers a stable dispatch whose only stored receipt is pre-submission", async () => {
  const request = vi.fn(async (operation: DaemonOperation) =>
    operation.op === "execution.status" ? run("accepted") : run("running"),
  );
  const agents = new DaemonAgents(request);
  await agents.watch(sessionId, () => {}, executionId);
  await agents.send(sessionId, executionId, prompt);
  expect(request).toHaveBeenLastCalledWith(
    { op: "execution.dispatch", sessionId, executionId, prompt },
    undefined,
  );
});
