#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

if (process.argv[2] === "--version") {
  process.stdout.write("codex-cli 0.176.0\n");
  process.exit(0);
}
if (process.argv[2] !== "app-server") throw new Error("Expected Codex App Server invocation");

let thread;
let activeTurn;
let capability;
const mode = process.env.CARNICERIA_TEST_CODEX_TURN;
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => write({ method, params: { threadId: thread.id, ...params } });

async function complete(turn, executionId) {
  if (activeTurn !== turn) return;
  try {
    if (capability) {
      const client = new Client({ name: "carniceria-test-codex", version: "1.0.0" });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(capability.url), {
            requestInit: { headers: capability.http_headers },
          }),
        );
        const sessionScoped = new URL(capability.url).pathname.startsWith("/agent-sessions/");
        const result = await client.callTool({
          name: "finish_execution",
          arguments: sessionScoped ? { executionId } : {},
        });
        if (result.isError) throw new Error("Completion request failed");
        const delay = Number(process.env.CARNICERIA_TEST_CODEX_AFTER_FINISH_MS ?? 0);
        if (delay > 0) await wait(delay);
      } finally {
        await client.close();
      }
    }
    if (activeTurn !== turn) return;
    notify("item/completed", {
      turnId: turn.id,
      item: {
        id: randomUUID(),
        type: "commandExecution",
        command: "test fixture",
        aggregatedOutput: "HOST-ONLY-TOOL-MARKER",
        status: "completed",
        exitCode: 0,
      },
    });
    notify("item/completed", {
      turnId: turn.id,
      item: { id: randomUUID(), type: "agentMessage", text: "HOST-ONLY-AGENT-MARKER" },
    });
    notify("turn/completed", { turn: { ...turn, status: "completed" } });
  } catch {
    notify("turn/completed", { turn: { ...turn, status: "failed" } });
  } finally {
    if (activeTurn === turn) activeTurn = undefined;
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const answer = (result) => write({ id, result });
  switch (method) {
    case "initialize":
      answer({});
      break;
    case "model/list":
      answer({
        nextCursor: null,
        data: [
          {
            id: "fixture",
            model: "fixture",
            displayName: "Fixture Codex",
            description: "Test model",
            isDefault: true,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
          },
        ],
      });
      break;
    case "thread/start":
    case "thread/resume":
      thread = { id: params.threadId ?? randomUUID(), cwd: params.cwd, status: { type: "idle" } };
      capability = params.config?.["mcp_servers.hub"] ?? params.config?.mcp_servers?.hub;
      answer({ thread });
      break;
    case "turn/start": {
      if (mode === "exit-before-ack") process.exit(17);
      const turn = { id: randomUUID(), status: "inProgress", items: [] };
      activeTurn = turn;
      answer({ turn });
      if (mode === "exit-after-ack") process.exit(18);
      if (mode !== "wait") setTimeout(() => void complete(turn, params.clientUserMessageId), 40);
      break;
    }
    case "turn/steer":
      if (activeTurn?.id !== params.expectedTurnId) {
        write({ id, error: { code: -32600, message: "no active turn to steer" } });
      } else {
        answer({ turnId: activeTurn.id });
      }
      break;
    case "turn/interrupt":
      answer({});
      if (activeTurn?.id === params.turnId) {
        notify("turn/completed", { turn: { ...activeTurn, status: "interrupted" } });
        activeTurn = undefined;
      }
      break;
    default:
      write({ id, error: { code: -32601, message: "Unknown fixture method" } });
  }
}
