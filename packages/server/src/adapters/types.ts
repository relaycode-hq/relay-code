import type { AgentAdapterType, AgentProfile, ThreadId } from "@relay/shared";
import type { EmitEvent } from "./normalizer";

export type AdapterMode = "structured" | "pty";

export interface AdapterRunRequest {
  threadId: ThreadId;
  agent: AgentProfile;
  prompt: string;

  cwd?: string;

  env?: Record<string, string>;
}

export interface AdapterExit {
  threadId: ThreadId;
  code: number | null;
  signal: string | null;
}

export interface AdapterSession {
  readonly threadId: ThreadId;

  readonly exit: Promise<AdapterExit>;

  stop(): Promise<void>;
}

export interface AgentAdapter {
  readonly adapterType: AgentAdapterType | "generic";
  readonly mode: AdapterMode;
  spawn(request: AdapterRunRequest, emit: EmitEvent): AdapterSession;
}
