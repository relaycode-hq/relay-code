import type { AgentAdapterType } from "@relay/shared";
import { PtyFallbackAdapter } from "./pty-fallback-adapter";
import { StructuredStreamAdapter } from "./structured-stream-adapter";
import type { AdapterMode, AgentAdapter } from "./types";

const STRUCTURED_ADAPTER_TYPES: readonly AgentAdapterType[] = [
  "claude-code",
  "codex",
  "antigravity",
  "gemini-cli",
  "opencode",
  "copilot",
];

const PTY_ADAPTER_TYPES: readonly AgentAdapterType[] = [
  "aider",
  "goose",
  "custom",
];

export function defaultAdapterMode(adapterType: AgentAdapterType): AdapterMode {
  return STRUCTURED_ADAPTER_TYPES.includes(adapterType) ? "structured" : "pty";
}

export interface CreateAdapterOptions {

  mode?: AdapterMode;
  usePty?: boolean;
}

export function createAdapter(
  adapterType: AgentAdapterType,
  options: CreateAdapterOptions = {},
): AgentAdapter {
  const mode = options.mode ?? defaultAdapterMode(adapterType);
  if (mode === "structured") {
    return new StructuredStreamAdapter(adapterType);
  }
  return new PtyFallbackAdapter(adapterType, { usePty: options.usePty });
}

export { STRUCTURED_ADAPTER_TYPES, PTY_ADAPTER_TYPES };
