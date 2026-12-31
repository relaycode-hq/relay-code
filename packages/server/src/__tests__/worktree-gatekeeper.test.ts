import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentProfile,
  PermissionMode,
  RelayEvent,
} from "@relay/shared";
import { CheckpointService } from "../checkpoint-service";
import { openDatabase } from "../db";
import { EventBus } from "../event-bus";
import { Gatekeeper } from "../gatekeeper";
import { GitError, getCurrentBranch, runGit } from "../git";
import { Repository } from "../repository";
import { createDaemon, type Daemon } from "../server";
import {
  WorktreeManager,
  createScratchWorkspace,
} from "../worktree-manager";

const tempDirs: string[] = [];
const daemons: Daemon[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const daemon of daemons.splice(0)) {
    try {
      daemon.stop();
    } catch {
      void 0;
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(args: string[], cwd: string): string {
  return runGit(args, { cwd }).stdout.trim();
}

function initRepo(): { dir: string; branch: string } {
  const dir = tempDir("relay-git-");
  runGit(["init"], { cwd: dir });
  runGit(["config", "user.email", "test@relay.local"], { cwd: dir });
  runGit(["config", "user.name", "Relay Test"], { cwd: dir });
  runGit(["config", "core.autocrlf", "false"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "one\n");
  runGit(["add", "-A"], { cwd: dir });
  runGit(["commit", "-m", "initial"], { cwd: dir });
  const branch = getCurrentBranch(dir);
  if (!branch) throw new Error("repo has no branch");
  return { dir, branch };
}

function agent(handle: `@${string}`): AgentProfile {
  const now = new Date().toISOString();
  return {
    handle,
    displayName: handle.slice(1),
    adapterType: "codex",
    model: "default",
    status: "offline",
    role: null,
    command: "codex",
    args: [],
    connectedAt: now,
    lastSeenAt: now,
  };
}

interface Fixture {
  relayHome: string;
  repo: Repository;
  bus: EventBus;
  worktrees: WorktreeManager;
  checkpoints: CheckpointService;
  workspaceId: string;
  rootThreadId: string;
}

function makeFixture(
  rootPath: string,
  options: { workspaceName?: string } = {},
): Fixture {
  const relayHome = tempDir("relay-home-");
  const repo = new Repository(openDatabase(":memory:"));
  const bus = new EventBus();
  repo.createAgent(agent("@codex"));
  const workspace = repo.createWorkspace({
    name: options.workspaceName ?? "demo",
    rootPath,
  });
  const thread = repo.createThread({
    workspaceId: workspace.id,
    title: "main thread",
    agentHandle: "@codex",
  });
  return {
    relayHome,
    repo,
    bus,
    worktrees: new WorktreeManager(repo, bus, { relayHome }),
    checkpoints: new CheckpointService(repo, { relayHome }),
    workspaceId: workspace.id,
    rootThreadId: thread.id,
  };
}

describe("Git worktree manager", () => {
  test("provisions an isolated worktree, computes diffs, stages, reverts, and merges back", async () => {
    const { dir: repoDir, branch: mainBranch } = initRepo();
    const fx = makeFixture(repoDir);
    const events: RelayEvent[] = [];
    fx.bus.subscribe((event) => events.push(event));

    const worktree = fx.worktrees.provision(fx.rootThreadId);
    expect(worktree.mode).toBe("git");
    expect(worktree.branch).not.toBe(mainBranch);
    expect(worktree.baseRef).toBe(mainBranch);
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("one\n");
    expect(events.some((e) => e.type === "worktree.updated")).toBe(true);
    expect(fx.worktrees.provision(fx.rootThreadId).path).toBe(worktree.path);

    writeFileSync(join(worktree.path, "a.txt"), "two\n");
    writeFileSync(join(worktree.path, "b.txt"), "hello\n");

    const all = fx.worktrees.diff(fx.rootThreadId, "all");
    const paths = all.files.map((f) => f.path).sort();
    expect(paths).toEqual(["a.txt", "b.txt"]);
    expect(all.files.find((f) => f.path === "b.txt")?.kind).toBe("added");
    expect(all.files.find((f) => f.path === "a.txt")?.kind).toBe("modified");
    expect(all.untracked).toContain("b.txt");
    expect(all.insertions).toBeGreaterThan(0);
    expect(all.patch).toContain("+two");
    const sharedDiffs = fx.worktrees.buildSharedDiffs(fx.rootThreadId, "all");
    expect(sharedDiffs.length).toBe(2);

    fx.worktrees.stage(fx.rootThreadId, ["a.txt"]);
    const staged = fx.worktrees.diff(fx.rootThreadId, "staged");
    expect(staged.files.map((f) => f.path)).toEqual(["a.txt"]);

    fx.worktrees.revert(fx.rootThreadId, { paths: ["a.txt"] });
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(worktree.path, "b.txt"))).toBe(true);

    writeFileSync(join(worktree.path, "a.txt"), "two\n");
    const merged = fx.worktrees.mergeBack(fx.rootThreadId, {
      message: "merge work",
    });
    expect(merged.merged).toBe(true);
    expect(merged.targetBranch).toBe(mainBranch);
    expect(readFileSync(join(repoDir, "a.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(repoDir, "b.txt"), "utf8")).toBe("hello\n");
    expect(git(["log", "-1", "--pretty=%s"], repoDir)).toBe("merge work");
    expect(git(["status", "--porcelain"], repoDir)).toBe("");

    fx.worktrees.remove(fx.rootThreadId, { force: true, deleteBranch: true });
    expect(fx.worktrees.get(fx.rootThreadId)).toBeNull();
    expect(existsSync(worktree.path)).toBe(false);
  }, 30000);

  test("reports merge conflicts, dirty main tree, and detached HEAD cleanly", async () => {
    const { dir: repoDir, branch: mainBranch } = initRepo();
    const fx = makeFixture(repoDir);

    const conflictThread = fx.repo.createThread({
      workspaceId: fx.workspaceId,
      title: "conflict thread",
      agentHandle: "@codex",
    });
    const wt = fx.worktrees.provision(conflictThread.id);
    writeFileSync(join(wt.path, "a.txt"), "worktree change\n");
    writeFileSync(join(repoDir, "a.txt"), "main change\n");
    runGit(["add", "-A"], { cwd: repoDir });
    runGit(["commit", "-m", "main change"], { cwd: repoDir });

    let conflict: unknown;
    try {
      fx.worktrees.mergeBack(conflictThread.id);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(GitError);
    expect((conflict as GitError).code).toBe("merge_conflict");
    expect((conflict as GitError).details.conflicts).toEqual(["a.txt"]);
    expect(git(["status", "--porcelain"], repoDir)).toBe("");

    const dirtyThread = fx.repo.createThread({
      workspaceId: fx.workspaceId,
      title: "dirty thread",
      agentHandle: "@codex",
    });
    const dirtyWt = fx.worktrees.provision(dirtyThread.id);
    writeFileSync(join(dirtyWt.path, "c.txt"), "c\n");
    writeFileSync(join(repoDir, "uncommitted.txt"), "dirty\n");
    let dirtyError: unknown;
    try {
      fx.worktrees.mergeBack(dirtyThread.id);
    } catch (error) {
      dirtyError = error;
    }
    expect(dirtyError).toBeInstanceOf(GitError);
    expect((dirtyError as GitError).code).toBe("dirty_working_tree");
    rmSync(join(repoDir, "uncommitted.txt"));

    runGit(["checkout", "--detach", "HEAD"], { cwd: repoDir });
    let detached: unknown;
    try {
      fx.worktrees.mergeBack(dirtyThread.id);
    } catch (error) {
      detached = error;
    }
    expect(detached).toBeInstanceOf(GitError);
    expect((detached as GitError).code).toBe("detached_head");
    runGit(["checkout", mainBranch], { cwd: repoDir });

    let wrongBranch: unknown;
    try {
      fx.worktrees.mergeBack(dirtyThread.id, { targetBranch: "some-other" });
    } catch (error) {
      wrongBranch = error;
    }
    expect(wrongBranch).toBeInstanceOf(GitError);
    expect((wrongBranch as GitError).code).toBe("wrong_branch");
  }, 30000);
});

describe("Scratch mode and checkpoints", () => {
  test("scratch workspace and scratch thread worktree work without Git", () => {
    const relayHome = tempDir("relay-home-");
    const repo = new Repository(openDatabase(":memory:"));
    const bus = new EventBus();
    repo.createAgent(agent("@codex"));
    const workspace = createScratchWorkspace(repo, relayHome, "Quick Exp");
    expect(workspace.rootPath.startsWith(join(relayHome, "scratch"))).toBe(true);
    expect(existsSync(workspace.rootPath)).toBe(true);

    const thread = repo.createThread({
      workspaceId: workspace.id,
      title: "scratch thread",
      agentHandle: "@codex",
    });
    const worktrees = new WorktreeManager(repo, bus, { relayHome });
    const checkpoints = new CheckpointService(repo, { relayHome });
    const wt = worktrees.provision(thread.id);
    expect(wt.mode).toBe("scratch");
    expect(wt.branch).toBeNull();
    expect(existsSync(wt.path)).toBe(true);

    writeFileSync(join(wt.path, "note.txt"), "v1\n");
    const diff = worktrees.diff(thread.id);
    expect(diff.untracked).toEqual(["note.txt"]);

    repo.createMessage({ threadId: thread.id, role: "user", content: "first" });
    const checkpoint = checkpoints.createTurnCheckpoint(thread.id, {
      label: "before change",
    });
    expect(checkpoint.kind).toBe("files");
    expect(checkpoint.gitCommit).toBeNull();
    expect(checkpoint.snapshotPath).not.toBeNull();
    expect(checkpoint.messageIndex).toBe(1);

    writeFileSync(join(wt.path, "note.txt"), "v2\n");
    writeFileSync(join(wt.path, "extra.txt"), "new\n");
    repo.createMessage({ threadId: thread.id, role: "assistant", content: "second" });

    const conversationOnly = checkpoints.rewind(thread.id, checkpoint.id, {
      files: false,
      conversation: true,
    });
    expect(conversationOnly.filesRewound).toBe(false);
    expect(conversationOnly.messagesRemoved).toBe(1);
    expect(readFileSync(join(wt.path, "note.txt"), "utf8")).toBe("v2\n");
    expect(repo.listMessages(thread.id).map((m) => m.content)).toEqual(["first"]);

    repo.createMessage({ threadId: thread.id, role: "assistant", content: "again" });
    const both = checkpoints.rewind(thread.id, checkpoint.id, {
      files: true,
      conversation: true,
    });
    expect(both.filesRewound).toBe(true);
    expect(both.messagesRemoved).toBe(1);
    expect(readFileSync(join(wt.path, "note.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(wt.path, "extra.txt"))).toBe(false);
    expect(repo.listMessages(thread.id).map((m) => m.content)).toEqual(["first"]);

    worktrees.revert(thread.id, { paths: ["note.txt"] });
    expect(existsSync(join(wt.path, "note.txt"))).toBe(false);
  });

  test("git checkpoints snapshot working tree and rewind files and conversation", async () => {
    const { dir: repoDir } = initRepo();
    const fx = makeFixture(repoDir);
    const wt = fx.worktrees.provision(fx.rootThreadId);

    writeFileSync(join(wt.path, "a.txt"), "two\n");
    fx.repo.createMessage({
      threadId: fx.rootThreadId,
      role: "user",
      content: "turn one",
    });
    const checkpoint = fx.checkpoints.createTurnCheckpoint(fx.rootThreadId, {
      label: "before turn one",
    });
    expect(checkpoint.kind).toBe("git");
    expect(checkpoint.gitCommit).not.toBeNull();
    expect(checkpoint.worktreePath).toBe(wt.path);
    expect(checkpoint.branch).toBe(wt.branch);
    expect(checkpoint.messageIndex).toBe(1);

    writeFileSync(join(wt.path, "a.txt"), "three\n");
    writeFileSync(join(wt.path, "new.txt"), "new\n");
    fx.repo.createMessage({
      threadId: fx.rootThreadId,
      role: "assistant",
      content: "turn two",
    });
    fx.repo.createMessage({
      threadId: fx.rootThreadId,
      role: "assistant",
      content: "turn three",
    });

    const conversationOnly = fx.checkpoints.rewind(
      fx.rootThreadId,
      checkpoint.id,
      { files: false, conversation: true },
    );
    expect(conversationOnly.messagesRemoved).toBe(2);
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("three\n");
    expect(fx.repo.listMessages(fx.rootThreadId).length).toBe(1);

    const all = fx.checkpoints.rewind(fx.rootThreadId, checkpoint.id, {
      files: true,
      conversation: true,
    });
    expect(all.filesRewound).toBe(true);
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("two\n");
    expect(existsSync(join(wt.path, "new.txt"))).toBe(false);

    const mainThread = fx.repo.createThread({
      workspaceId: fx.workspaceId,
      title: "main repo thread",
      agentHandle: "@codex",
    });
    writeFileSync(join(repoDir, "a.txt"), "dirty snapshot\n");
    fx.repo.createMessage({
      threadId: mainThread.id,
      role: "user",
      content: "before",
    });
    const mainCheckpoint = fx.checkpoints.createTurnCheckpoint(mainThread.id);
    expect(mainCheckpoint.kind).toBe("git");
    expect(mainCheckpoint.worktreePath).toBeNull();
    writeFileSync(join(repoDir, "a.txt"), "after\n");
    fx.repo.createMessage({
      threadId: mainThread.id,
      role: "assistant",
      content: "after",
    });
    fx.checkpoints.rewind(mainThread.id, mainCheckpoint.id, {
      files: true,
      conversation: true,
    });
    expect(readFileSync(join(repoDir, "a.txt"), "utf8")).toBe("dirty snapshot\n");
    expect(fx.repo.listMessages(mainThread.id).length).toBe(1);

    const plainDir = tempDir("relay-plain-");
    const plainFx = makeFixture(plainDir);
    const plainCheckpoint = plainFx.checkpoints.createTurnCheckpoint(
      plainFx.rootThreadId,
    );
    expect(plainCheckpoint.kind).toBe("conversation");
    expect(() =>
      plainFx.checkpoints.rewind(plainFx.rootThreadId, plainCheckpoint.id, {
        files: true,
        conversation: false,
      }),
    ).toThrow(/no file snapshot/i);
  }, 30000);
});

describe("Permission gatekeeper", () => {
  function threadWithMode(
    fx: Fixture,
    permissionMode: PermissionMode,
  ): string {
    return fx.repo.createThread({
      workspaceId: fx.workspaceId,
      title: `thread ${permissionMode}`,
      agentHandle: "@codex",
      permissionMode,
    }).id;
  }

  test("supervised mode prompts for every file edit and shell command", async () => {
    const root = tempDir("relay-ws-");
    const fx = makeFixture(root);
    const gate = new Gatekeeper(fx.repo, fx.bus);
    const events: RelayEvent[] = [];
    fx.bus.subscribe((event) => events.push(event));
    const threadId = threadWithMode(fx, "supervised");

    const editPromise = gate.authorize({
      threadId,
      kind: "file_edit",
      toolName: "write_file",
      path: "src/app.ts",
      toolCallId: "corr-edit",
    });
    const pending = fx.repo.listApprovals({ status: "pending" });
    expect(pending.length).toBe(1);
    expect(pending[0].toolCallId).toBe("corr-edit");
    expect(pending[0].details.correlationId).toBe("corr-edit");
    expect(events.some((e) => e.type === "approval.requested")).toBe(true);
    expect(gate.pendingCount()).toBe(1);

    const resolved = gate.resolveApproval(pending[0].id, {
      decision: "approve_once",
      note: "ok",
    });
    expect(resolved.status).toBe("approved");
    expect(resolved.resolutionKind).toBe("approve_once");
    const editResult = await editPromise;
    expect(editResult.allowed).toBe(true);
    expect(editResult.outcome).toBe("approved");
    expect(editResult.approvalId).toBe(pending[0].id);
    expect(editResult.correlationId).toBe("corr-edit");
    expect(gate.pendingCount()).toBe(0);

    const shellPromise = gate.authorize({
      threadId,
      kind: "shell_command",
      toolName: "bash",
      command: "ls -la",
    });
    const shellPending = fx.repo.listApprovals({ status: "pending" });
    expect(shellPending.length).toBe(1);
    gate.resolveApproval(shellPending[0].id, { decision: "deny" });
    const shellResult = await shellPromise;
    expect(shellResult.allowed).toBe(false);
    expect(shellResult.outcome).toBe("denied");
  });

  test("auto-accept-edits allows in-workspace edits and prompts for shell and outside edits", async () => {
    const root = tempDir("relay-ws-");
    const fx = makeFixture(root);
    const gate = new Gatekeeper(fx.repo, fx.bus);
    const threadId = threadWithMode(fx, "auto-accept-edits");

    const inside = await gate.authorize({
      threadId,
      kind: "file_edit",
      path: "src/inside.ts",
    });
    expect(inside.allowed).toBe(true);
    expect(inside.outcome).toBe("auto_approved");
    expect(inside.approvalId).toBeNull();
    expect(fx.repo.listApprovals({ status: "pending" }).length).toBe(0);

    const outsidePromise = gate.authorize({
      threadId,
      kind: "file_edit",
      path: join(tmpdir(), "outside-relay.txt"),
    });
    const outsidePending = fx.repo.listApprovals({ status: "pending" });
    expect(outsidePending.length).toBe(1);
    gate.resolveApproval(outsidePending[0].id, { decision: "deny" });
    expect((await outsidePromise).allowed).toBe(false);

    const shellPromise = gate.authorize({
      threadId,
      kind: "shell_command",
      command: "ls",
    });
    const shellPending = fx.repo.listApprovals({ status: "pending" });
    expect(shellPending.length).toBe(1);
    gate.resolveApproval(shellPending[0].id, { decision: "approve_once" });
    expect((await shellPromise).allowed).toBe(true);
  });

  test("auto mode allows routine checks and escalates risky or out-of-scope actions", async () => {
    const root = tempDir("relay-ws-");
    const fx = makeFixture(root);
    const gate = new Gatekeeper(fx.repo, fx.bus);
    const threadId = threadWithMode(fx, "auto");

    for (const command of ["git status", "bun test", "ls -la", "rg foo src"]) {
      const result = await gate.authorize({
        threadId,
        kind: "shell_command",
        command,
      });
      expect(result.allowed).toBe(true);
      expect(result.outcome).toBe("auto_approved");
    }
    const inside = await gate.authorize({
      threadId,
      kind: "file_edit",
      path: "src/app.ts",
    });
    expect(inside.allowed).toBe(true);

    const riskyPromise = gate.authorize({
      threadId,
      kind: "shell_command",
      command: "sudo rm -rf /",
    });
    let pending = fx.repo.listApprovals({ status: "pending" });
    expect(pending.length).toBe(1);
    gate.resolveApproval(pending[0].id, { decision: "deny" });
    expect((await riskyPromise).allowed).toBe(false);

    const outOfScopePromise = gate.authorize({
      threadId,
      kind: "file_edit",
      path: "../outside.txt",
    });
    pending = fx.repo.listApprovals({ status: "pending" });
    expect(pending.length).toBe(1);
    gate.resolveApproval(pending[0].id, { decision: "deny" });
    expect((await outOfScopePromise).allowed).toBe(false);
  });

  test("full access skips prompts and always-allow grants persist for the session pattern", async () => {
    const root = tempDir("relay-ws-");
    const fx = makeFixture(root);
    const gate = new Gatekeeper(fx.repo, fx.bus);

    const fullThread = fx.repo.createThread({
      workspaceId: fx.workspaceId,
      title: "full",
      agentHandle: "@codex",
      permissionMode: "full-access",
    });
    const fullResult = await gate.authorize({
      threadId: fullThread.id,
      kind: "shell_command",
      command: "rm -rf build",
    });
    expect(fullResult.allowed).toBe(true);
    expect(fullResult.outcome).toBe("auto_approved");
    expect(fx.repo.listApprovals({ status: "pending" }).length).toBe(0);

    const threadId = threadWithMode(fx, "supervised");
    const firstPromise = gate.authorize({
      threadId,
      kind: "shell_command",
      command: "bun test",
      toolCallId: "corr-bun",
    });
    const pending = fx.repo.listApprovals({ status: "pending" });
    expect(pending.length).toBe(1);
    const approval = gate.resolveApproval(pending[0].id, {
      decision: "always_allow",
    });
    expect(approval.status).toBe("approved");
    expect(approval.resolutionKind).toBe("always_allow");
    expect(approval.resolutionPattern).toBe("bun");
    const first = await firstPromise;
    expect(first.allowed).toBe(true);
    expect(first.outcome).toBe("approved");

    const granted = await gate.authorize({
      threadId,
      kind: "shell_command",
      command: "bun run lint",
    });
    expect(granted.allowed).toBe(true);
    expect(granted.outcome).toBe("auto_approved");
    expect(fx.repo.listApprovals({ status: "pending" }).length).toBe(0);

    const otherPromise = gate.authorize({
      threadId,
      kind: "shell_command",
      command: "git status",
    });
    const otherPending = fx.repo.listApprovals({ status: "pending" });
    expect(otherPending.length).toBe(1);
    gate.resolveApproval(otherPending[0].id, { decision: "deny" });
    expect((await otherPromise).allowed).toBe(false);
  });
});

describe("Milestone 3 HTTP routes", () => {
  test("worktree, diff, checkpoint, rewind, authorize, and scratch workspace routes", async () => {
    const { dir: repoDir } = initRepo();
    const home = tempDir("relay-daemon-");
    const daemon = createDaemon({
      host: "127.0.0.1",
      port: 0,
      relayHome: home,
      dbPath: join(home, "relay.sqlite"),
      agentsConfigPath: join(home, "agents.json"),
    });
    daemons.push(daemon);
    const base = daemon.url;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const ws = (await (
      await post("/api/workspaces", { name: "git ws", rootPath: repoDir })
    ).json()) as { id: string };
    await post("/api/agents", { adapterType: "codex", handle: "@codex" });
    const thread = (await (
      await post("/api/threads", {
        workspaceId: ws.id,
        title: "isolated work",
        agentHandle: "@codex",
        permissionMode: "supervised",
      })
    ).json()) as { id: string };

    const wtRes = await post(`/api/threads/${thread.id}/worktree`, {});
    expect(wtRes.status).toBe(201);
    const wt = (await wtRes.json()) as { mode: string; path: string };
    expect(wt.mode).toBe("git");

    writeFileSync(join(wt.path, "a.txt"), "two\n");
    writeFileSync(join(wt.path, "b.txt"), "new\n");
    const diffRes = await fetch(
      `${base}/api/threads/${thread.id}/diff?scope=all&publish=1`,
    );
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as {
      files: { path: string }[];
      diffs: { path: string }[];
      patch: string;
    };
    expect(diffBody.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
    expect(diffBody.diffs.length).toBe(2);
    expect(diffBody.patch).toContain("+two");

    const cpRes = await post(`/api/threads/${thread.id}/checkpoints`, {
      label: "before edits",
    });
    expect(cpRes.status).toBe(201);
    const checkpoint = (await cpRes.json()) as { id: string; kind: string };
    expect(checkpoint.kind).toBe("git");

    const authorizePromise = post(`/api/threads/${thread.id}/authorize`, {
      kind: "shell_command",
      command: "rm -rf build",
      toolCallId: "corr-http",
    });
    let approvalId = "";
    for (let i = 0; i < 50; i++) {
      const pendingRes = await fetch(`${base}/api/approvals?status=pending`);
      const body = (await pendingRes.json()) as {
        approvals: { id: string; toolCallId: string }[];
      };
      if (body.approvals.length > 0) {
        expect(body.approvals[0].toolCallId).toBe("corr-http");
        approvalId = body.approvals[0].id;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(approvalId.length).toBeGreaterThan(0);
    const resolveRes = await post(`/api/approvals/${approvalId}/resolve`, {
      decision: "approve_once",
    });
    expect(resolveRes.status).toBe(200);
    const authorized = (await (await authorizePromise).json()) as {
      allowed: boolean;
      outcome: string;
      approvalId: string;
    };
    expect(authorized.allowed).toBe(true);
    expect(authorized.outcome).toBe("approved");
    expect(authorized.approvalId).toBe(approvalId);

    writeFileSync(join(wt.path, "a.txt"), "three\n");
    const rewindRes = await post(`/api/threads/${thread.id}/rewind`, {
      checkpointId: checkpoint.id,
      files: true,
      conversation: false,
    });
    expect(rewindRes.status).toBe(200);
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(wt.path, "b.txt"), "utf8")).toBe("new\n");

    const mergeRes = await post(`/api/threads/${thread.id}/merge`, {
      message: "http merge",
    });
    expect(mergeRes.status).toBe(200);
    expect(readFileSync(join(repoDir, "a.txt"), "utf8")).toBe("two\n");

    const scratchWsRes = await post("/api/workspaces", { name: "scratch pad" });
    expect(scratchWsRes.status).toBe(201);
    const scratchWs = (await scratchWsRes.json()) as {
      id: string;
      rootPath: string;
    };
    expect(scratchWs.rootPath.startsWith(join(home, "scratch"))).toBe(true);
    expect(existsSync(scratchWs.rootPath)).toBe(true);
  }, 30000);
});
