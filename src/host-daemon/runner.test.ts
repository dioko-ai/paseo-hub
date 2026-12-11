import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostRunner, type HostDispatch } from "./runner.js";

const codexBinary = fileURLToPath(new URL("../test-utils/fake-codex.mjs", import.meta.url));
let directory: string;
let runner: HostRunner;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "carniceria-host-"));
  runner = await HostRunner.open({ directory, codexBinary });
});

afterEach(async () => {
  await runner.close();
  await rm(directory, { recursive: true, force: true });
});

function dispatch(executionId: string, mode?: string): HostDispatch {
  return {
    executionId,
    sessionId: "host-session",
    prompt: `Prompt for ${executionId}`,
    options: {
      cwd: directory,
      provider: "codex",
      env: mode === undefined ? {} : { CARNICERIA_TEST_CODEX_TURN: mode },
    },
  };
}

describe("durable Codex execution", () => {
  it("resumes a pre-submission receipt, then replays output without duplicating input", async () => {
    const input = dispatch("run-1");
    runner.state.accept(input, new Date().toISOString());
    await runner.close();
    runner = await HostRunner.open({ directory, codexBinary });

    const [first, duplicate] = await Promise.all([runner.dispatch(input), runner.dispatch(input)]);
    expect(first.turnId).toBeTruthy();
    expect(duplicate.turnId).toBe(first.turnId);
    await vi.waitFor(() => expect(runner.status(input.executionId)?.status).toBe("completed"));
    const firstPage = await runner.timeline(input.executionId, 0, 1);
    expect(firstPage.events).toMatchObject([
      { type: "prompt", text: input.prompt, turnId: first.turnId },
    ]);
    expect(firstPage.hasMore).toBe(true);
    const tail = await runner.timeline(input.executionId, firstPage.cursor);
    expect(tail.events.map(({ type }) => type)).toEqual(["tool", "message", "result"]);
    expect(tail.events.some(({ text }) => text.includes("HOST-ONLY-TOOL-MARKER"))).toBe(true);
    expect(tail.hasMore).toBe(false);

    await runner.close();
    runner = await HostRunner.open({ directory, codexBinary });
    expect(await runner.timeline(input.executionId, firstPage.cursor)).toEqual(tail);
    expect(await runner.dispatch(input)).toMatchObject({
      status: "completed",
      turnId: first.turnId,
    });
    expect(() => runner.dispatch({ ...input, prompt: "different input" })).toThrow("already bound");
  });

  it.each(["exit-before-ack", "exit-after-ack"])(
    "records ambiguous submission and never replays after %s",
    async (mode) => {
      const input = dispatch("run-lost", mode);
      await runner.dispatch(input);
      await vi.waitFor(() => expect(runner.status(input.executionId)?.status).toBe("unknown"));
      await runner.close();
      runner = await HostRunner.open({ directory, codexBinary });
      expect(await runner.dispatch(input)).toMatchObject({ status: "unknown" });
      const page = await runner.timeline(input.executionId, 0);
      expect(page.events.map(({ type }) => type)).toEqual(["prompt", "result"]);
    },
  );

  it("interrupts the final web owner even when a finished web invocation still has a running provider receipt", async () => {
    const first = await runner.dispatch(dispatch("run-web-completed", "wait"));
    const last = await runner.dispatch(dispatch("run-last-owner", "wait"));
    expect(last.turnId).toBe(first.turnId);
    expect(runner.status(first.executionId)?.status).toBe("running");
    await runner.interrupt(last.executionId, { finalOwner: true });
    await vi.waitFor(() => {
      expect(runner.status(last.executionId)?.status).toBe("interrupted");
      expect(runner.status(first.executionId)?.status).toBe("interrupted");
    });
  });

  it("fences cancellation to its session and lets the last attached web owner stop earlier native work before submitting", async () => {
    const first = await runner.dispatch(dispatch("run-native-still-running", "wait"));
    await runner.interrupt(first.executionId, { finalOwner: true, sessionId: "another-session" });
    expect(runner.status(first.executionId)?.status).toBe("running");
    await runner.interrupt("run-attached-but-unsent", {
      finalOwner: true,
      sessionId: first.sessionId,
    });
    await vi.waitFor(() => expect(runner.status(first.executionId)?.status).toBe("interrupted"));
    expect(runner.status("run-attached-but-unsent")).toBeUndefined();
  });

  it("steers within the same turn and interrupts the provider when the final owner cancels", async () => {
    const first = await runner.dispatch(dispatch("run-first", "wait"));
    const followup = await runner.dispatch(dispatch("run-followup", "wait"));
    expect(followup.threadId).toBe(first.threadId);
    expect(followup.turnId).toBe(first.turnId);
    expect(await runner.timeline(followup.executionId, 0)).toMatchObject({
      events: [{ type: "prompt", turnId: first.turnId, text: "Prompt for run-followup" }],
    });

    await runner.interrupt(first.executionId);
    expect(runner.status(first.executionId)?.status).toBe("interrupted");
    expect(runner.status(followup.executionId)?.status).toBe("running");
    await runner.interrupt(followup.executionId);
    await vi.waitFor(() => expect(runner.status(followup.executionId)?.status).toBe("interrupted"));
  });
});
