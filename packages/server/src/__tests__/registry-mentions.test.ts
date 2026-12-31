import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent } from "@relay/shared";
import { openDatabase } from "../db";
import { discoverAgents } from "../discovery";
import { EventBus } from "../event-bus";
import {
  dispatchPrompt,
  MentionResolutionError,
  parseMentions,
} from "../mentions";
import { AgentRegistry, normalizeHandle } from "../registry";
import { Repository } from "../repository";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeExecutable(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  try {
    chmodSync(path, 0o755);
  } catch {

  }
  return path;
}

describe("Agent discovery and alias registry", () => {
  test("discovers PATH tools and config entries, assigns unique default handles", () => {
    const binDir = tempDir("relay-bin-");
    fakeExecutable(binDir, "claude");
    fakeExecutable(binDir, "codex");
    fakeExecutable(binDir, "aider");
    const home = tempDir("relay-home-");
    const configPath = join(home, "agents.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: [
          {
            handle: "reviewer",
            adapterType: "gemini-cli",
            command: "gemini",
            role: "reviewer",
            model: "gemini-2.5-pro",
          },
          {
            adapterType: "custom",
            command: "not-installed-cli",
            role: "docs",
          },
        ],
      }),
    );

    const discovery = discoverAgents({
      configPath,
      pathEnv: binDir,
      platform: process.platform,
    });
    const adapterTypes = discovery.discovered.map((d) => d.adapterType);

    expect(adapterTypes).toEqual(["claude-code", "codex", "aider", "gemini-cli", "custom"]);
    expect(discovery.discovered.find((d) => d.adapterType === "gemini-cli")?.path).toBeNull();

    const db = openDatabase(":memory:");
    const repo = new Repository(db);
    const registry = new AgentRegistry(repo, { configPath });

    const codex = registry.register({ adapterType: "codex", model: "gpt-5-codex" });
    expect(codex.handle).toBe("@codex");
    const second = registry.register({ adapterType: "codex" });
    expect(second.handle).toBe("@codex-2");

    const architect = registry.register({ adapterType: "codex", role: "architect" });
    expect(architect.handle).toBe("@codex-architect");
    expect(architect.displayName).toContain("architect");

    expect(normalizeHandle("My Agent!")).toBe("@my-agent");
    expect(() => normalizeHandle("   ")).toThrow();
    expect(() => registry.register({ adapterType: "codex", handle: "@codex" })).toThrow(
      /already exists/,
    );
    const reviewer2 = registry.register({
      adapterType: "codex",
      handle: "Codex Reviewer",
      role: "reviewer",
    });
    expect(reviewer2.handle).toBe("@codex-reviewer");

    const ws = repo.createWorkspace({ name: "w", rootPath: home });
    const thread = repo.createThread({
      workspaceId: ws.id,
      title: "t",
      agentHandle: "@codex",
    });
    const renamed = registry.update("@codex", { handle: "@builder", model: "gpt-6" });
    expect(renamed.handle).toBe("@builder");
    expect(repo.getThread(thread.id)?.agentHandle).toBe("@builder");
    expect(() => registry.update("@builder", { handle: "@codex-2" })).toThrow(
      /already exists/,
    );

    expect(registry.remove("@codex-2")).toBe(true);
    expect(registry.get("@codex-2")).toBeNull();
    db.close();
  });

  test("registers configured handles, model choices, and roles", () => {
    const home = tempDir("relay-home-");
    const configPath = join(home, "agents.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: [
          {
            handle: "reviewer",
            adapterType: "gemini-cli",
            command: "gemini",
            role: "reviewer",
            model: "gemini-2.5-pro",
          },
          { adapterType: "custom", command: "not-installed-cli", role: "docs" },
        ],
      }),
    );
    const db = openDatabase(":memory:");
    const repo = new Repository(db);
    const registry = new AgentRegistry(repo, { configPath, pathEnv: "" });
    const sync = registry.syncDiscovered();
    expect(sync.created.map((a) => a.handle).sort()).toEqual([
      "@custom-docs",
      "@reviewer",
    ]);
    expect(registry.get("@reviewer")?.model).toBe("gemini-2.5-pro");
    expect(registry.get("@reviewer")?.role).toBe("reviewer");
    expect(registry.get("@custom-docs")?.adapterType).toBe("custom");
    expect(registry.get("@custom-docs")?.role).toBe("docs");
    db.close();
  });

  test("syncDiscovered registers config agents and skips existing handles", () => {
    const home = tempDir("relay-home-");
    const configPath = join(home, "agents.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: [
          { handle: "builder", adapterType: "aider", command: "aider", model: "m1" },
          { handle: "builder2", adapterType: "goose", command: "goose" },
        ],
      }),
    );
    const db = openDatabase(":memory:");
    const repo = new Repository(db);
    const registry = new AgentRegistry(repo, { configPath, pathEnv: "" });
    const first = registry.syncDiscovered();
    expect(first.created.map((a) => a.handle).sort()).toEqual(["@builder", "@builder2"]);
    const second = registry.syncDiscovered();
    const builderSkip = second.skipped.find((s) => s.key.includes("builder"));
    expect(builderSkip).toBeDefined();
    expect(second.created.map((a) => a.handle)).not.toContain("@builder");
    db.close();
  });
});

describe("Inline @mention parser and dispatch", () => {
  test("splits multi-target prompts and merges repeated handles", () => {
    const parsed = parseMentions(
      "@codex implement the feature @antigravity review the diff @codex write tests",
    );
    expect(parsed.mentions).toEqual([
      {
        handle: "@codex",
        instruction: "implement the feature\n\nwrite tests",
      },
      { handle: "@antigravity", instruction: "review the diff" },
    ]);
  });

  test("attaches preamble text to the first target", () => {
    const parsed = parseMentions("Please @codex fix the bug @gemini check docs");
    expect(parsed.mentions[0]).toEqual({
      handle: "@codex",
      instruction: "Please fix the bug",
    });
    expect(parsed.mentions[1]).toEqual({
      handle: "@gemini",
      instruction: "check docs",
    });
    expect(parseMentions("no mentions here").mentions).toEqual([]);
  });

  test("dispatchPrompt creates parallel child threads and emits thread.spawned", () => {
    const db = openDatabase(":memory:");
    const repo = new Repository(db);
    const bus = new EventBus();
    const events: RelayEvent[] = [];
    bus.subscribe((event) => events.push(event));

    const registry = new AgentRegistry(repo, { configPath: "/nonexistent/agents.json" });
    const codex = registry.register({ adapterType: "codex" });
    const antigravity = registry.register({ adapterType: "antigravity" });

    const ws = repo.createWorkspace({ name: "w", rootPath: "/tmp/w" });
    const parent = repo.createThread({
      workspaceId: ws.id,
      title: "active thread",
      agentHandle: codex.handle,
      permissionMode: "auto-accept-edits",
    });

    const result = dispatchPrompt(
      repo,
      bus,
      parent.id,
      "@codex implement the feature @antigravity review the diff",
    );
    expect(result.tasks.map((t) => t.handle)).toEqual(["@codex", "@antigravity"]);
    expect(result.tasks.map((t) => t.instruction)).toEqual([
      "implement the feature",
      "review the diff",
    ]);
    const children = repo.listThreads({ parentThreadId: parent.id });
    expect(children.length).toBe(2);
    expect(children.map((c) => c.agentHandle).sort()).toEqual([
      antigravity.handle,
      codex.handle,
    ]);
    expect(children.every((c) => c.permissionMode === "auto-accept-edits")).toBe(true);
    expect(children.every((c) => c.workspaceId === ws.id)).toBe(true);
    expect(
      children
        .flatMap((c) => repo.listMessages(c.id).map((m) => m.content))
        .sort(),
    ).toEqual(["implement the feature", "review the diff"]);

    const spawned = events.filter((e) => e.type === "thread.spawned");
    expect(spawned.length).toBe(2);
    expect(events.map((e) => e.sequence)).toEqual([1, 2]);

    let caught: unknown;
    try {
      dispatchPrompt(repo, bus, parent.id, "@nobody do this");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MentionResolutionError);
    expect((caught as MentionResolutionError).unknown).toEqual(["@nobody"]);
    expect(repo.listThreads({ parentThreadId: parent.id }).length).toBe(2);

    const single = dispatchPrompt(repo, bus, parent.id, "plain instruction");
    expect(single.tasks.length).toBe(1);
    expect(single.tasks[0].childThreadId).toBeNull();
    expect(single.tasks[0].threadId).toBe(parent.id);
    expect(repo.listMessages(parent.id).map((m) => m.content)).toEqual([
      "plain instruction",
    ]);

    db.close();
  });
});
