import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProfile } from "@relay/shared";
import { openDatabase } from "../db";
import { Repository } from "../repository";

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-repo-"));
  tempDirs.push(dir);
  return join(dir, "relay.sqlite");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAgent(handle: `@${string}`, model = "default"): AgentProfile {
  const now = new Date().toISOString();
  return {
    handle,
    displayName: handle.slice(1),
    adapterType: "codex",
    model,
    status: "offline",
    role: null,
    command: "codex",
    args: [],
    connectedAt: now,
    lastSeenAt: now,
  };
}

describe("Repository", () => {
  test("uses WAL mode and persists workspaces, threads, messages, tools, approvals, checkpoints", () => {
    const dbPath = tempDbPath();
    let db = openDatabase(dbPath);
    const mode = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe("wal");

    let repo = new Repository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: "/tmp/demo" });
    const root = repo.createThread({
      workspaceId: ws.id,
      title: "root thread",
      agentHandle: "@codex",
    });
    const child = repo.createThread({
      workspaceId: ws.id,
      parentThreadId: root.id,
      title: "child thread",
      agentHandle: "@codex",
    });
    expect(child.parentThreadId).toBe(root.id);
    expect(repo.listThreads({ parentThreadId: root.id }).map((t) => t.id)).toEqual([
      child.id,
    ]);
    expect(repo.listThreads({ parentThreadId: null }).map((t) => t.id)).toEqual([
      root.id,
    ]);

    const msg = repo.createMessage({
      threadId: child.id,
      role: "user",
      content: "hello",
    });
    expect(repo.listMessages(child.id).map((m) => m.id)).toEqual([msg.id]);

    const tool = repo.createToolCall({
      threadId: child.id,
      name: "bash",
      input: { cmd: "ls" },
    });
    const running = repo.updateToolCall(tool.id, {
      status: "running",
      startedAt: new Date().toISOString(),
    });
    expect(running?.status).toBe("running");

    const approval = repo.createApproval({
      threadId: child.id,
      toolCallId: tool.id,
      title: "Run ls",
      details: { cmd: "ls" },
    });
    expect(repo.listApprovals({ status: "pending" }).length).toBe(1);
    const resolved = repo.resolveApproval(approval.id, "approved", "ok");
    expect(resolved?.status).toBe("approved");
    expect(resolved?.resolvedAt).not.toBeNull();

    const checkpoint = repo.createCheckpoint({
      threadId: child.id,
      workspaceId: ws.id,
      label: "before change",
      gitCommit: "abc123",
    });
    expect(repo.listCheckpoints({ threadId: child.id }).map((c) => c.id)).toEqual([
      checkpoint.id,
    ]);

    repo.createAgent(makeAgent("@codex", "gpt-x"));
    expect(repo.counts()).toEqual({
      workspaces: 1,
      threads: 2,
      agents: 1,
      pendingApprovals: 0,
      messages: 1,
      checkpoints: 1,
    });

    db.close();
    db = openDatabase(dbPath);
    repo = new Repository(db);
    const agent = repo.getAgent("@codex");
    expect(agent?.model).toBe("gpt-x");
    expect(repo.getThread(child.id)?.parentThreadId).toBe(root.id);
    expect(repo.listApprovals({ status: "approved" }).length).toBe(1);

    repo.createThread({
      workspaceId: ws.id,
      title: "second",
      agentHandle: "@codex",
    });
    const renamed = repo.renameAgent("@codex", "@builder");
    expect(renamed?.handle).toBe("@builder");
    expect(repo.getAgent("@codex")).toBeNull();
    expect(repo.getAgent("@builder")).not.toBeNull();
    expect(repo.listThreads().every((t) => t.agentHandle === "@builder")).toBe(true);

    expect(repo.deleteThread(root.id)).toBe(true);
    expect(repo.getThread(child.id)).toBeNull();
    expect(repo.listMessages(child.id)).toEqual([]);
    db.close();
  });
});
