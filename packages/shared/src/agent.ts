import type { Timestamp } from "./ids";

export const AGENT_STATUSES = [
  "idle",
  "running",
  "awaiting_approval",
  "error",
  "offline",
] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const AGENT_ADAPTER_TYPES = [
  "claude-code",
  "codex",
  "antigravity",
  "gemini-cli",
  "opencode",
  "aider",
  "goose",
  "copilot",
  "custom",
] as const;

export type AgentAdapterType = (typeof AGENT_ADAPTER_TYPES)[number];

export type AgentHandle = `@${string}`;

export const AGENT_HANDLE_PATTERN = /^@[a-z][a-z0-9_-]{0,31}$/;

export interface AgentProfile {
  handle: AgentHandle;
  displayName: string;
  adapterType: AgentAdapterType;
  model: string;
  status: AgentStatus;

  role: string | null;

  command: string | null;

  args: string[];
  connectedAt: Timestamp;
  lastSeenAt: Timestamp;
}
