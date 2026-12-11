import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { prepareLegacyImport } from "./legacy-import.js";

describe("host migration", () => {
  it("links only execution records owned by the imported daemon to available Codex workspaces", async () => {
    const directory = await mkdtemp(join(tmpdir(), "carniceria-legacy-"));
    try {
      const daemonId = randomUUID();
      const threadId = randomUUID();
      const executionId = randomUUID();
      const missingId = randomUUID();
      const agents = join(directory, "agents");
      const cwd = join(directory, "workspace");
      const workspaceAlias = join(directory, "workspace-alias");
      const index = join(directory, "executions.json");
      await mkdir(join(agents, "project"), { recursive: true });
      await mkdir(cwd);
      await symlink(cwd, workspaceAlias);
      const record = {
        id: "original-agent",
        provider: "codex",
        cwd: workspaceAlias,
        owner: { kind: "daemon", daemonId },
        persistence: { provider: "codex", sessionId: threadId },
      };
      await Promise.all([
        writeFile(
          join(directory, "hub-relationship.json"),
          JSON.stringify({
            version: 2,
            state: "active",
            relationship: { daemonId, permissions: ["hub.execute"] },
            credential: { secret: "a".repeat(32) },
          }),
        ),
        writeFile(join(agents, "project", "original.json"), JSON.stringify(record)),
        writeFile(
          join(agents, "unowned.json"),
          JSON.stringify({
            ...record,
            id: "unowned-agent",
            owner: { kind: "daemon", daemonId: randomUUID() },
          }),
        ),
        writeFile(
          index,
          JSON.stringify([
            { executionId, agentId: "original-agent" },
            { executionId: missingId, agentId: "unowned-agent" },
          ]),
        ),
      ]);
      const result = await prepareLegacyImport(directory, index);
      assert.equal(result.daemonId, daemonId);
      assert.deepEqual(result.sessions, { "original-agent": { threadId, cwd } });
      assert.deepEqual(result.executions, { [executionId]: { threadId, cwd } });
      assert.deepEqual(result.missing, [missingId]);
      const verified = await prepareLegacyImport(directory, index, async (sessions) => {
        assert.deepEqual([...sessions.keys()], ["original-agent"]);
        return new Set(["original-agent"]);
      });
      assert.deepEqual(verified.sessions, {});
      assert.deepEqual(verified.executions, {});
      assert.deepEqual(verified.missing, [executionId, missingId]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
