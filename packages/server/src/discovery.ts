import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import {
  AGENT_ADAPTER_TYPES,
  type AgentAdapterType,
} from "@relay/shared";

export interface KnownAgentSpec {
  key: string;
  displayName: string;
  adapterType: AgentAdapterType;

  commands: string[];
  defaultHandle: string;
  defaultModel: string;
}

export const KNOWN_AGENTS: readonly KnownAgentSpec[] = [
  {
    key: "claude",
    displayName: "Claude Code",
    adapterType: "claude-code",
    commands: ["claude"],
    defaultHandle: "claude",
    defaultModel: "default",
  },
  {
    key: "codex",
    displayName: "Codex",
    adapterType: "codex",
    commands: ["codex"],
    defaultHandle: "codex",
    defaultModel: "default",
  },
  {
    key: "antigravity",
    displayName: "Antigravity",
    adapterType: "antigravity",
    commands: ["antigravity", "agy"],
    defaultHandle: "antigravity",
    defaultModel: "default",
  },
  {
    key: "gemini",
    displayName: "Gemini CLI",
    adapterType: "gemini-cli",
    commands: ["gemini"],
    defaultHandle: "gemini",
    defaultModel: "default",
  },
  {
    key: "opencode",
    displayName: "OpenCode",
    adapterType: "opencode",
    commands: ["opencode"],
    defaultHandle: "opencode",
    defaultModel: "default",
  },
  {
    key: "aider",
    displayName: "Aider",
    adapterType: "aider",
    commands: ["aider"],
    defaultHandle: "aider",
    defaultModel: "default",
  },
  {
    key: "goose",
    displayName: "Goose",
    adapterType: "goose",
    commands: ["goose"],
    defaultHandle: "goose",
    defaultModel: "default",
  },
  {
    key: "copilot",
    displayName: "Copilot CLI",
    adapterType: "copilot",
    commands: ["copilot", "github-copilot-cli"],
    defaultHandle: "copilot",
    defaultModel: "default",
  },
];

export function findKnownSpec(
  adapterType: AgentAdapterType,
): KnownAgentSpec | undefined {
  return KNOWN_AGENTS.find((spec) => spec.adapterType === adapterType);
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      accessSync(path, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findExecutable(
  command: string,
  pathEnv: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
  pathExt: string = process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM",
): string | null {
  if (command.length === 0) return null;
  const dirs = pathEnv.split(platform === "win32" ? ";" : delimiter);
  const extensions =
    platform === "win32"
      ? ["", ...pathExt.split(";").filter((ext) => ext.length > 0)]
      : [""];
  for (const dir of dirs) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (trimmed.length === 0) continue;
    for (const ext of extensions) {
      const candidate = `${trimmed}/${command}${ext}`;
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

export function resolveCommand(
  command: string,
  pathEnv: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (isAbsolute(command)) {
    return isExecutableFile(command, platform) ? command : null;
  }
  return findExecutable(command, pathEnv, platform);
}

export interface AgentConfigEntry {
  handle?: string;
  displayName?: string;
  adapterType: AgentAdapterType;
  command?: string;
  args?: string[];
  model?: string;
  role?: string;
}

export interface DiscoveredAgent {
  key: string;
  displayName: string;
  adapterType: AgentAdapterType;
  command: string;

  path: string | null;
  source: "path" | "config";
  configuredHandle: string | null;
  defaultHandle: string;
  args: string[];
  model: string | null;
  role: string | null;
}

export interface DiscoveryResult {
  discovered: DiscoveredAgent[];
  errors: string[];
}

export interface DiscoverOptions {
  configPath: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
}

export function readAgentConfig(configPath: string): {
  entries: AgentConfigEntry[];
  errors: string[];
} {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { entries: [], errors: [] };
    return {
      entries: [],
      errors: [`Could not read agent config ${configPath}: ${String(error)}`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      entries: [],
      errors: [`Agent config ${configPath} is not valid JSON`],
    };
  }

  const errors: string[] = [];
  const entries: AgentConfigEntry[] = [];
  const root =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  if (!root) {
    return {
      entries: [],
      errors: [`Agent config ${configPath} must be an object with an "agents" array`],
    };
  }
  const rawAgents = root.agents;
  if (rawAgents === undefined) {
    return { entries: [], errors: [] };
  }
  if (!Array.isArray(rawAgents)) {
    return {
      entries: [],
      errors: [`Agent config ${configPath}: "agents" must be an array`],
    };
  }

  rawAgents.forEach((item, index) => {
    const where = `agents[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      errors.push(`${where}: expected an object`);
      return;
    }
    const o = item as Record<string, unknown>;
    const adapterType = o.adapterType;
    if (
      typeof adapterType !== "string" ||
      !(AGENT_ADAPTER_TYPES as readonly string[]).includes(adapterType)
    ) {
      errors.push(
        `${where}.adapterType: expected one of ${AGENT_ADAPTER_TYPES.join(", ")}`,
      );
      return;
    }
    const entry: AgentConfigEntry = {
      adapterType: adapterType as AgentAdapterType,
    };
    if (typeof o.handle === "string") entry.handle = o.handle;
    if (typeof o.displayName === "string") entry.displayName = o.displayName;
    if (typeof o.command === "string") {
      if (o.command.trim().length === 0) {
        errors.push(`${where}.command: expected a non-empty string`);
        return;
      }
      entry.command = o.command;
    }
    if (typeof o.model === "string" && o.model.trim().length > 0) {
      entry.model = o.model;
    }
    if (typeof o.role === "string" && o.role.trim().length > 0) {
      entry.role = o.role;
    }
    if (Array.isArray(o.args)) {
      if (o.args.some((arg) => typeof arg !== "string")) {
        errors.push(`${where}.args: expected an array of strings`);
        return;
      }
      entry.args = o.args as string[];
    }
    entries.push(entry);
  });

  return { entries, errors };
}

export function discoverAgents(options: DiscoverOptions): DiscoveryResult {
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const platform = options.platform ?? process.platform;
  const discovered: DiscoveredAgent[] = [];

  for (const spec of KNOWN_AGENTS) {
    for (const command of spec.commands) {
      const path = findExecutable(command, pathEnv, platform);
      if (!path) continue;
      discovered.push({
        key: spec.key,
        displayName: spec.displayName,
        adapterType: spec.adapterType,
        command,
        path,
        source: "path",
        configuredHandle: null,
        defaultHandle: spec.defaultHandle,
        args: [],
        model: null,
        role: null,
      });
      break;
    }
  }

  const { entries, errors } = readAgentConfig(options.configPath);
  for (const entry of entries) {
    const spec = findKnownSpec(entry.adapterType);
    const command = entry.command ?? spec?.commands[0];
    if (!command) {
      errors.push(
        `Agent config entry for ${entry.adapterType} needs a "command" because it has no default executable`,
      );
      continue;
    }
    const resolved = resolveCommand(command, pathEnv, platform);
    const defaultHandle = spec?.defaultHandle ?? "agent";
    discovered.push({
      key: `config:${entry.handle ?? entry.adapterType}-${entry.role ?? "default"}`,
      displayName:
        entry.displayName ??
        spec?.displayName ??
        `${entry.adapterType} agent`,
      adapterType: entry.adapterType,
      command,
      path: resolved,
      source: "config",
      configuredHandle: entry.handle ?? null,
      defaultHandle,
      args: entry.args ?? [],
      model: entry.model ?? null,
      role: entry.role ?? null,
    });
  }

  return { discovered, errors };
}
