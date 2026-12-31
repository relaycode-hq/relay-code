import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent } from "@relay/shared";
import { openDatabase } from "../db";
import { EventBus } from "../event-bus";
import { OrchestratorService } from "../orchestrator";
import { AgentRegistry } from "../registry";
import { Repository } from "../repository";
import { TaskScheduler } from "../scheduler";
import { createDaemon, type Daemon } from "../server";
import { WorktreeManager } from "../worktree-manager";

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

    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function startDaemon() {
  const dir = tempDir("relay-orch-");
  const daemon = createDaemon({
    host: "127.0.0.1",
    port: 0,
    relayHome: dir,
    dbPath: join(dir, "relay.sqlite"),
    agentsConfigPath: join(dir, "agents.json"),
  });
  daemons.push(daemon);
  const base = daemon.url;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const get = (path: string) => fetch(`${base}${path}`);
  const patch = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { daemon, dir, base, post, get, patch };
}

describe("Milestone 4 orchestration", () => {
  test("delegates nested tasks, rolls up trees, injects env, and handles MCP plus handoffs", async () => {
    const fx = startDaemon();
    const wsRes = await fx.post("/api/workspaces", {
      name: "orch",
      rootPath: fx.dir,
    });
    const ws = (await wsRes.json()) as { id: string };
    await fx.post("/api/agents", { adapterType: "codex", handle: "coder" });
    await fx.post("/api/agents", { adapterType: "codex", handle: "reviewer" });
    const threadRes = await fx.post("/api/threads", {
      workspaceId: ws.id,
      title: "root",
      agentHandle: "@coder",
      permissionMode: "auto",
      interactionMode: "normal",
    });
    const root = (await threadRes.json()) as { id: string };

    const grownRes = await fx.post("/api/threads", {
      workspaceId: ws.id,
      parentThreadId: root.id,
      title: "manual child",
      agentHandle: "@reviewer",
      permissionMode: "full-access",
    });
    expect(grownRes.status).toBe(201);
    const grown = (await grownRes.json()) as { id: string; permissionMode: string };
    expect(grown.permissionMode).toBe("auto");

    const delegateRes = await fx.post(`/api/threads/${root.id}/delegate`, {
      agent: "@reviewer",
      instruction: "Inspect the implementation",
      permissionMode: "auto-accept-edits",
      execute: false,
      context: { area: "parser" },
    });
    expect(delegateRes.status).toBe(200);
    const delegated = (await delegateRes.json()) as {
      childThreadId: string;
      parentThreadId: string;
      permissionMode: string;
      depth: number;
      task: { status: string };
    };
    expect(delegated.parentThreadId).toBe(root.id);
    expect(delegated.depth).toBe(1);
    expect(delegated.permissionMode).toBe("auto-accept-edits");
    expect(delegated.task.status).toBe("pending");

    const childMessages = (await (
      await fx.get(`/api/threads/${delegated.childThreadId}/messages`)
    ).json()) as { messages: { content: string }[] };
    expect(childMessages.messages[0].content).toContain("Inspect the implementation");
    expect(childMessages.messages[0].content).toContain('"area": "parser"');

    const tree = (await (
      await fx.get(`/api/threads/${root.id}/tree`)
    ).json()) as {
      thread: { id: string };
      children: { thread: { id: string } }[];
      progress: { totalThreads: number; messageCount: number };
    };
    expect(tree.thread.id).toBe(root.id);
    expect(tree.children.length).toBe(2);
    expect(tree.progress.totalThreads).toBe(3);

    const envScript = join(fx.dir, "env.js");
    const envOut = join(fx.dir, "env.json");
    writeFileSync(
      envScript,
      `require("node:fs").writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));`,
    );
    await fx.post("/api/agents", {
      adapterType: "codex",
      handle: "envcheck",
      command: process.execPath,
      args: [envScript],
    });
    const envThreadRes = await fx.post("/api/threads", {
      workspaceId: ws.id,
      parentThreadId: root.id,
      title: "env",
      agentHandle: "@envcheck",
    });
    const envThread = (await envThreadRes.json()) as { id: string };
    const events: RelayEvent[] = [];
    fx.daemon.bus.listen((event) => events.push(event));
    const exit = await fx.daemon.runner.run({
      agentHandle: "@envcheck",
      threadId: envThread.id,
      prompt: "capture env",
    });
    expect(exit.code).toBe(0);
    const captured = JSON.parse(readFileSync(envOut, "utf8")) as Record<
      string,
      string
    >;
    expect(captured.RELAY_THREAD_ID).toBe(envThread.id);
    expect(captured.RELAY_AGENT_HANDLE).toBe("@envcheck");
    expect(captured.RELAY_MCP_URL).toContain("/mcp");
    expect(captured.RELAY_MCP_URL).toContain(envThread.id);
    const injected = JSON.parse(captured.RELAY_THREAD_CONTEXT) as {
      threadId: string;
      parentThreadId: string;
      rootThreadId: string;
      children: unknown[];
    };
    expect(injected.threadId).toBe(envThread.id);
    expect(injected.parentThreadId).toBe(root.id);
    expect(injected.rootThreadId).toBe(root.id);
    expect(Array.isArray(injected.children)).toBe(true);

    const mcpMeta = (await (await fx.get("/mcp")).json()) as {
      tools: string[];
    };
    expect(mcpMeta.tools).toContain("list_peers");
    expect(mcpMeta.tools).toContain("delegate_task");
    expect(mcpMeta.tools).toContain("inspect_diff");
    expect(mcpMeta.tools).toContain("send_message");

    const rpc = (body: unknown) =>
      fetch(`${fx.base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((res) => res.json() as Promise<Record<string, any>>);

    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.result.serverInfo.name).toBe("relay-orchestrator");
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.result.tools.length).toBeGreaterThanOrEqual(8);
    const peers = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_peers", arguments: { threadId: root.id } },
    });
    expect(peers.result.structuredContent.peers.map((p: { handle: string }) => p.handle)).toContain(
      "@reviewer",
    );
    expect(
      peers.result.structuredContent.peers.map((p: { handle: string }) => p.handle),
    ).not.toContain("@coder");
    const mcpDelegated = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "delegate_task",
        arguments: {
          threadId: root.id,
          agent: "@reviewer",
          instruction: "MCP subtask",
          execute: false,
        },
      },
    });
    expect(mcpDelegated.result.structuredContent.depth).toBe(1);
    const mcpChildId = mcpDelegated.result.structuredContent.threadId as string;
    const mcpMessage = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: {
          threadId: mcpChildId,
          toThreadId: root.id,
          content: "review complete",
          kind: "response",
          includeContext: true,
          includeDiff: false,
        },
      },
    });
    expect(mcpMessage.result.structuredContent.message.toThreadId).toBe(root.id);
    const rootMessages = (await (
      await fx.get(`/api/threads/${root.id}/messages`)
    ).json()) as { messages: { content: string }[] };
    expect(rootMessages.messages.some((m) => m.content.includes("review complete"))).toBe(
      true,
    );

    const switchRes = await fx.post(`/api/threads/${root.id}/handoff`, {
      agent: "@reviewer",
      mode: "switch",
      message: "Take over the thread",
    });
    expect(switchRes.status).toBe(200);
    const switched = (await switchRes.json()) as {
      thread: { id: string; agentHandle: string };
      handoff: { mode: string; diff: unknown };
    };
    expect(switched.thread.id).toBe(root.id);
    expect(switched.thread.agentHandle).toBe("@reviewer");
    expect(switched.handoff.mode).toBe("switch");
    const sendRes = await fx.post(`/api/threads/${root.id}/handoff`, {
      agent: "@coder",
      mode: "send",
      message: "Please implement the fixes",
      includeDiff: false,
    });
    const sent = (await sendRes.json()) as {
      targetThread: { id: string; parentThreadId: string; agentHandle: string };
      handoff: { mode: string; context: { messages?: unknown[] } };
    };
    expect(sent.handoff.mode).toBe("send");
    expect(sent.targetThread.agentHandle).toBe("@coder");
    expect(sent.targetThread.parentThreadId).toBe(root.id);
    expect(Array.isArray(sent.handoff.context.messages)).toBe(true);

    const handoffList = (await (
      await fx.get(`/api/threads/${root.id}/handoffs`)
    ).json()) as { handoffs: unknown[] };
    expect(handoffList.handoffs.length).toBe(2);
    expect(events.some((event) => event.type === "thread.handoff")).toBe(true);
    expect(events.some((event) => event.type === "orchestrator.message.sent")).toBe(true);

    const rootState = await fx.get(`/api/threads/${root.id}`);
    expect(((await rootState.json()) as { agentHandle: string }).agentHandle).toBe(
      "@reviewer",
    );
  }, 30000);

  test("runs declarative pipelines with artifact handoff, manual steps, and approvals", async () => {
    const fx = startDaemon();
    const wsRes = await fx.post("/api/workspaces", {
      name: "pipeline",
      rootPath: fx.dir,
    });
    const ws = (await wsRes.json()) as { id: string };
    await fx.post("/api/agents", { adapterType: "codex", handle: "planner" });
    await fx.post("/api/agents", { adapterType: "codex", handle: "builder" });
    await fx.post("/api/agents", { adapterType: "codex", handle: "reviewer" });

    const pipelineRes = await fx.post("/api/pipelines", {
      name: "plan-build-review-fix",
      description: "Default delivery pipeline",
      stages: [
        {
          id: "plan",
          name: "Plan",
          agent: "@planner",
          promptTemplate: "Plan the work: {{input}}",
          artifactKind: "plan",
          handoffRule: { type: "always", passArtifacts: ["plan"] },
        },
        {
          id: "build",
          name: "Build",
          agent: "@builder",
          promptTemplate: "Build from plan:\n{{plan}}",
          artifactKind: "output",
          handoffRule: { type: "manual" },
        },
        {
          id: "review",
          name: "Review",
          agent: "@reviewer",
          promptTemplate: "Review this build:\n{{previous}}",
          artifactKind: "review",
          handoffRule: { type: "always", requireApproval: true },
        },
        {
          id: "fix",
          name: "Fix",
          agent: "@builder",
          promptTemplate: "Fix review notes:\n{{review}}",
          artifactKind: "notes",
          handoffRule: { type: "always" },
        },
      ],
    });
    expect(pipelineRes.status).toBe(201);
    const pipeline = (await pipelineRes.json()) as {
      id: string;
      stages: { id: string; promptTemplate: string }[];
    };
    expect(pipeline.stages.map((stage) => stage.id)).toEqual([
      "plan",
      "build",
      "review",
      "fix",
    ]);

    const runRes = await fx.post(`/api/pipelines/${pipeline.id}/run`, {
      workspaceId: ws.id,
      input: "Ship milestone four",
      execute: false,
    });
    expect(runRes.status).toBe(201);
    const started = (await runRes.json()) as {
      id: string;
      status: string;
      completedAt: string | null;
      currentStageIndex: number;
      stages: {
        stageId: string;
        status: string;
        threadId: string | null;
        prompt: string | null;
        artifacts: { kind: string; content: string }[];
      }[];
      artifacts: { kind: string; content: string }[];
    };
    expect(started.status).toBe("running");
    expect(started.stages[0].status).toBe("running");
    expect(started.stages[0].prompt).toContain("Ship milestone four");
    expect(started.stages[0].threadId).not.toBeNull();

    const afterPlan = (await (
      await fx.post(`/api/pipeline-runs/${started.id}/advance`, {
        output: "PLAN-123",
        artifacts: [{ kind: "plan", content: "Detailed plan body" }],
      })
    ).json()) as typeof started;
    expect(afterPlan.currentStageIndex).toBe(1);
    expect(afterPlan.stages[0].status).toBe("completed");
    expect(afterPlan.stages[1].status).toBe("running");
    expect(afterPlan.stages[1].prompt).toContain("PLAN-123");
    expect(afterPlan.stages[1].prompt).toContain("Detailed plan body");

    const afterBuild = (await (
      await fx.post(`/api/pipeline-runs/${started.id}/advance`, {
        output: "BUILT-456",
      })
    ).json()) as typeof started;
    expect(afterBuild.status).toBe("waiting");
    expect(afterBuild.stages[1].status).toBe("completed");
    const resumed = (await (
      await fx.post(`/api/pipeline-runs/${started.id}/advance`, {})
    ).json()) as typeof started;
    expect(resumed.status).toBe("running");
    expect(resumed.currentStageIndex).toBe(2);
    expect(resumed.stages[2].prompt).toContain("BUILT-456");

    const afterReview = (await (
      await fx.post(`/api/pipeline-runs/${started.id}/advance`, {
        output: "REVIEW-789",
      })
    ).json()) as typeof started;
    expect(afterReview.status).toBe("awaiting_approval");
    expect(afterReview.stages[2].status).toBe("completed");

    const pending = (await (
      await fx.get(
        `/api/approvals?status=pending&threadId=${afterReview.stages[2].threadId}`,
      )
    ).json()) as { approvals: { id: string; details: { pipelineRunId: string } }[] };
    expect(pending.approvals.length).toBe(1);
    expect(pending.approvals[0].details.pipelineRunId).toBe(started.id);
    const resolved = await fx.post(
      `/api/approvals/${pending.approvals[0].id}/resolve`,
      { decision: "approved" },
    );
    expect(resolved.status).toBe(200);

    const afterApproval = (await (
      await fx.get(`/api/pipeline-runs/${started.id}`)
    ).json()) as typeof started & { run: typeof started };
    expect(afterApproval.status).toBe("running");
    expect(afterApproval.currentStageIndex).toBe(3);
    expect(afterApproval.stages[3].status).toBe("running");
    expect(afterApproval.stages[3].prompt).toContain("REVIEW-789");

    const completed = (await (
      await fx.post(`/api/pipeline-runs/${started.id}/advance`, {
        output: "FIXED-000",
      })
    ).json()) as typeof started;
    expect(completed.status).toBe("completed");
    expect(completed.completedAt).toBeTruthy();
    expect(completed.artifacts.map((artifact) => artifact.kind)).toEqual(
      expect.arrayContaining(["plan", "review", "notes"]),
    );

    const runs = (await (
      await fx.get(`/api/pipelines/${pipeline.id}/runs`)
    ).json()) as { runs: { id: string; status: string }[] };
    expect(runs.runs.length).toBe(1);
    expect(runs.runs[0].status).toBe("completed");

    const updated = await fx.patch(`/api/pipelines/${pipeline.id}`, {
      description: "Updated description",
    });
    expect(updated.status).toBe(200);
    const deleted = await fetch(`${fx.base}/api/pipelines/${pipeline.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
  }, 30000);

  test("scheduler enforces concurrency and nested permission ceilings", async () => {
    const db = openDatabase(":memory:");
    const repo = new Repository(db);
    const bus = new EventBus();
    const worktrees = new WorktreeManager(repo, bus, {
      relayHome: tempDir("relay-sched-"),
    });
    const orchestrator = new OrchestratorService(repo, bus, worktrees);
    const ws = repo.createWorkspace({ name: "w", rootPath: tempDir("relay-ws-") });
    const registry = new AgentRegistry(repo, {
      configPath: join(tempDir("relay-cfg-"), "agents.json"),
    });
    registry.register({
      adapterType: "codex",
      handle: "@a",
      command: "noop",
    });
    registry.register({
      adapterType: "codex",
      handle: "@b",
      command: "noop",
    });
    const root = repo.createThread({
      workspaceId: ws.id,
      title: "root",
      agentHandle: "@a",
      permissionMode: "auto",
    });
    let active = 0;
    let peak = 0;
    const runCalls: string[] = [];
    const fakeRunner = {
      async run(input: { threadId: string }) {
        active += 1;
        peak = Math.max(peak, active);
        runCalls.push(input.threadId);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return { threadId: input.threadId, code: 0, signal: null };
      },
    };
    const scheduler = new TaskScheduler(
      repo,
      bus,
      fakeRunner as unknown as import("../agent-runner").AgentRunner,
      orchestrator,
      { maxConcurrency: 2, autoRun: true },
    );
    const results: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = scheduler.delegate({
        parentThreadId: root.id,
        agentHandle: "@b",
        instruction: `task ${i}`,
        permissionMode: i === 0 ? "full-access" : "supervised",
        onComplete: (done) => results.push(done.taskId),
      });
      expect(result.permissionMode).toBe(i === 0 ? "auto" : "supervised");
      const nested = scheduler.delegate({
        parentThreadId: result.thread.id,
        agentHandle: "@a",
        instruction: `nested ${i}`,
        permissionMode: "full-access",
        execute: false,
      });
      expect(nested.depth).toBe(2);
      expect(nested.permissionMode).toBe(result.permissionMode);
    }
    expect(scheduler.stats().queued).toBe(2);
    expect(scheduler.stats().running).toBe(2);
    await scheduler.waitIdle();
    expect(peak).toBe(2);
    expect(results.length).toBe(4);
    expect(runCalls.length).toBe(4);
    expect(scheduler.stats().completed).toBe(4);
    db.close();
  });
});
