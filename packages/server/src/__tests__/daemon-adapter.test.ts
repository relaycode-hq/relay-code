import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_HANDLE_PATTERN,
  isRelayEvent,
  type AgentProfile,
  type RelayEvent,
} from "@relay/shared";
import { PtyFallbackAdapter, buildPtyLaunch } from "../adapters/pty-fallback-adapter";
import { StructuredStreamAdapter } from "../adapters/structured-stream-adapter";
import { createDaemon, type Daemon } from "../server";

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

function testAgent(overrides: Partial<AgentProfile>): AgentProfile {
  const now = new Date().toISOString();
  return {
    handle: "@tester",
    displayName: "Tester",
    adapterType: "codex",
    model: "default",
    status: "offline",
    role: null,
    command: process.execPath,
    args: [],
    connectedAt: now,
    lastSeenAt: now,
    ...overrides,
  };
}

describe("Stream adapters", () => {
  test("structured adapter normalizes JSON line output into shared events", async () => {
    const dir = tempDir("relay-cli-");
    const script = join(dir, "fake-structured.js");
    writeFileSync(
      script,
      `
const lines = [
  { type: "message.delta", delta: "Hello " },
  { type: "message.delta", delta: "world" },
  { type: "message.completed", content: "Hello world" },
  { type: "tool_call.started", toolCall: { id: "tc1", name: "bash", input: { cmd: "ls" } } },
  { type: "tool_call.output", toolCallId: "tc1", chunk: "a.txt\\n" },
  { type: "tool_call.completed", toolCall: { id: "tc1", name: "bash", status: "completed", output: "a.txt\\n" } },
  { type: "approval.requested", approval: { id: "a1", toolCallId: "tc2", title: "Run tests", details: { cmd: "bun test" } } }
];
for (const line of lines) console.log(JSON.stringify(line));
console.error("stderr note");
`,
    );
    const adapter = new StructuredStreamAdapter("codex");
    expect(adapter.mode).toBe("structured");
    const events: RelayEvent[] = [];
    const session = adapter.spawn(
      {
        threadId: "thr_1",
        agent: testAgent({ args: [script] }),
        prompt: "say hello",
      },
      (type, payload) => {
        events.push({
          id: `evt_${events.length + 1}`,
          type,
          sessionId: "sess_1",
          sequence: events.length + 1,
          timestamp: new Date().toISOString(),
          payload,
        } as unknown as RelayEvent);
      },
    );
    const exit = await session.exit;
    expect(exit.code).toBe(0);
    const types = events.map((e) => e.type);
    expect(types).toContain("message.delta");
    expect(types).toContain("message.completed");
    expect(types).toContain("tool_call.started");
    expect(types).toContain("tool_call.output");
    expect(types).toContain("tool_call.completed");
    expect(types).toContain("approval.requested");

    const completed = events.find((e) => e.type === "message.completed");
    expect(completed?.type).toBe("message.completed");
    if (completed?.type === "message.completed") {
      expect(completed.payload.message.content).toBe("Hello world");
      expect(completed.payload.message.role).toBe("assistant");
    }
    const toolDone = events.find((e) => e.type === "tool_call.completed");
    if (toolDone?.type === "tool_call.completed") {
      expect(toolDone.payload.toolCall.status).toBe("completed");
      expect(toolDone.payload.toolCall.output).toBe("a.txt\n");
    }

    expect(
      events.some(
        (e) =>
          e.type === "message.delta" &&
          e.payload.threadId === "thr_1" &&
          e.payload.delta.includes("stderr note"),
      ),
    ).toBe(true);
    for (const event of events) {
      expect(isRelayEvent(event)).toBe(true);
    }
  });

  test("pty fallback adapter emits plain text deltas", async () => {
    const dir = tempDir("relay-cli-");
    const script = join(dir, "fake-plain.js");
    writeFileSync(script, `console.log("line one"); console.log("line two");`);
    const adapter = new PtyFallbackAdapter("aider", { usePty: false });
    expect(adapter.mode).toBe("pty");
    const events: { type: string; delta?: string; content?: string }[] = [];
    const session = adapter.spawn(
      {
        threadId: "thr_2",
        agent: testAgent({ adapterType: "aider", args: [script] }),
        prompt: "go",
      },
      (type, payload) => {
        if (type === "message.delta") {
          events.push({ type, delta: (payload as { delta: string }).delta });
        } else if (type === "message.completed") {
          events.push({
            type,
            content: (payload as { message: { content: string } }).message.content,
          });
        }
      },
    );
    const exit = await session.exit;
    expect(exit.code).toBe(0);
    const completed = events.find((e) => e.type === "message.completed");
    expect(completed?.content).toContain("line one");
    expect(completed?.content).toContain("line two");
  });

  test("buildPtyLaunch wraps with script on unix and stays direct on win32", () => {
    const dir = tempDir("relay-bin-");
    const scriptPath = join(dir, "script");
    writeFileSync(scriptPath, "#!/bin/sh\n");
    const linux = buildPtyLaunch("aider", ["--yes"], {
      platform: "linux",
      pathEnv: dir,
    });
    expect(linux.wrapped).toBe(true);
    expect(linux.args[0]).toBe("-qfc");
    const darwin = buildPtyLaunch("aider", ["--yes"], {
      platform: "darwin",
      pathEnv: dir,
    });
    expect(darwin.wrapped).toBe(true);
    expect(darwin.args).toEqual(["-q", "/dev/null", "aider", "--yes"]);
    const win = buildPtyLaunch("aider", ["--yes"], {
      platform: "win32",
      pathEnv: dir,
    });
    expect(win.wrapped).toBe(false);
    expect(win.command).toBe("aider");
  });
});

describe("HTTP and WebSocket daemon", () => {
  test("serves REST routes and broadcasts events over WebSocket", async () => {
    const dir = tempDir("relay-daemon-");
    const daemon = createDaemon({
      host: "127.0.0.1",
      port: 0,
      relayHome: dir,
      dbPath: join(dir, "relay.sqlite"),
      agentsConfigPath: join(dir, "agents.json"),
    });
    daemons.push(daemon);

    const health = await fetch(`${daemon.url}/api/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { ok: boolean; status: string };
    expect(healthBody.ok).toBe(true);

    const wsRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "demo", rootPath: dir }),
    });
    expect(wsRes.status).toBe(201);
    const ws = (await wsRes.json()) as { id: string };

    const aliceRes = await fetch(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterType: "codex", model: "gpt-x" }),
    });
    expect(aliceRes.status).toBe(201);
    const alice = (await aliceRes.json()) as { handle: string; model: string };
    expect(alice.handle).toBe("@codex");
    expect(alice.model).toBe("gpt-x");

    const bobRes = await fetch(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterType: "antigravity", handle: "Reviewer", role: "reviewer" }),
    });
    expect(bobRes.status).toBe(201);
    const bob = (await bobRes.json()) as { handle: string; role: string };
    expect(bob.handle).toBe("@reviewer");
    expect(bob.role).toBe("reviewer");
    expect(AGENT_HANDLE_PATTERN.test(bob.handle)).toBe(true);

    const dup = await fetch(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterType: "codex", handle: "@codex" }),
    });
    expect(dup.status).toBe(409);

    const threadRes = await fetch(`${daemon.url}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: ws.id,
        title: "main",
        agentHandle: alice.handle,
      }),
    });
    expect(threadRes.status).toBe(201);
    const thread = (await threadRes.json()) as { id: string };

    const received: RelayEvent[] = [];
    const socket = new WebSocket(`${daemon.wsUrl}?since=0`);
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("ws error")));
    });
    socket.addEventListener("message", (event) => {
      try {
        received.push(JSON.parse(String(event.data)) as RelayEvent);
      } catch {

      }
    });
    await opened;

    const promptRes = await fetch(`${daemon.url}/api/threads/${thread.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "@codex implement the feature @reviewer review the diff",
      }),
    });
    expect(promptRes.status).toBe(200);
    const dispatched = (await promptRes.json()) as {
      tasks: { handle: string; childThreadId: string | null; instruction: string }[];
    };
    expect(dispatched.tasks.map((t) => t.handle)).toEqual(["@codex", "@reviewer"]);
    expect(dispatched.tasks.every((t) => t.childThreadId !== null)).toBe(true);

    const childrenRes = await fetch(
      `${daemon.url}/api/threads/${thread.id}/children`,
    );
    const children = (await childrenRes.json()) as {
      threads: { id: string; parentThreadId: string }[];
    };
    expect(children.threads.length).toBe(2);
    expect(children.threads.every((t) => t.parentThreadId === thread.id)).toBe(true);

    const messagesRes = await fetch(
      `${daemon.url}/api/threads/${dispatched.tasks[0].childThreadId}/messages`,
    );
    const messages = (await messagesRes.json()) as {
      messages: { content: string; role: string }[];
    };
    expect(messages.messages[0].content).toBe("implement the feature");

    const unknownRes = await fetch(`${daemon.url}/api/threads/${thread.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "@ghost do something" }),
    });
    expect(unknownRes.status).toBe(400);
    const unknownBody = (await unknownRes.json()) as { unknown: string[] };
    expect(unknownBody.unknown).toEqual(["@ghost"]);

    const approvalRes = await fetch(`${daemon.url}/api/approvals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: dispatched.tasks[0].childThreadId,
        toolCallId: "tc_1",
        title: "Run tests",
        details: { cmd: "bun test" },
      }),
    });
    expect(approvalRes.status).toBe(201);
    const approval = (await approvalRes.json()) as { id: string; status: string };

    const pendingRes = await fetch(`${daemon.url}/api/approvals?status=pending`);
    const pending = (await pendingRes.json()) as { approvals: { id: string }[] };
    expect(pending.approvals.map((a) => a.id)).toContain(approval.id);

    const resolveRes = await fetch(
      `${daemon.url}/api/approvals/${approval.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", note: "looks good" }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as {
      status: string;
      resolutionNote: string;
      resolvedAt: string | null;
    };
    expect(resolved.status).toBe("approved");
    expect(resolved.resolutionNote).toBe("looks good");
    expect(resolved.resolvedAt).not.toBeNull();

    const resolveAgain = await fetch(
      `${daemon.url}/api/approvals/${approval.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "denied" }),
      },
    );
    expect(resolveAgain.status).toBe(409);

    const checkpointRes = await fetch(`${daemon.url}/api/checkpoints`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: thread.id,
        workspaceId: ws.id,
        label: "baseline",
      }),
    });
    expect(checkpointRes.status).toBe(201);

    const statusRes = await fetch(`${daemon.url}/api/status`);
    const status = (await statusRes.json()) as {
      workspaces: number;
      threads: number;
      agents: number;
      pendingApprovals: number;
      connectedClients: number;
    };
    expect(status.workspaces).toBe(1);
    expect(status.threads).toBe(3);
    expect(status.agents).toBe(2);
    expect(status.pendingApprovals).toBe(0);
    expect(status.connectedClients).toBe(1);

    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      !(
        received.filter((e) => e.type === "thread.spawned").length >= 2 &&
        received.some((e) => e.type === "approval.requested") &&
        received.some((e) => e.type === "approval.resolved")
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const types = received.map((e) => e.type);
    expect(types.filter((t) => t === "thread.spawned").length).toBe(2);
    expect(types).toContain("approval.requested");
    expect(types).toContain("approval.resolved");
    for (const event of received) {
      expect(isRelayEvent(event)).toBe(true);
    }

    const sequences = received.map((e) => e.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));

    const lastSeq = daemon.bus.lastSequence;
    const latest = new WebSocket(`${daemon.wsUrl}?since=${lastSeq}`);
    await new Promise<void>((resolve, reject) => {
      latest.addEventListener("open", () => resolve());
      latest.addEventListener("error", () => reject(new Error("ws error")));
    });
    let replayCount = 0;
    latest.addEventListener("message", (event) => {
      const data = JSON.parse(String(event.data)) as { type?: string };
      if (data.type !== "pong") replayCount += 1;
    });
    latest.send(JSON.stringify({ type: "resync", since: lastSeq }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(replayCount).toBe(0);

    socket.close();
    latest.close();
  });
});
