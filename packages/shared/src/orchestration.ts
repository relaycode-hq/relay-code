import type { AgentHandle } from "./agent";
import type { ApprovalRequest } from "./approval";
import type { Diff } from "./diff";
import type {
  HandoffId,
  OrchestratorMessageId,
  ThreadId,
  Timestamp,
} from "./ids";
import type { JsonObject } from "./json";
import type { MessageRole } from "./message";
import type { Thread } from "./thread";

export const ORCHESTRATOR_MESSAGE_KINDS = [
  "message",
  "request",
  "response",
  "note",
  "artifact",
  "handoff",
  "diff",
] as const;

export type OrchestratorMessageKind = (typeof ORCHESTRATOR_MESSAGE_KINDS)[number];

export interface OrchestratorMessage {
  id: OrchestratorMessageId;
  fromThreadId: ThreadId | null;
  toThreadId: ThreadId | null;
  fromAgent: AgentHandle | null;
  toAgent: AgentHandle | null;
  kind: OrchestratorMessageKind;
  content: string;
  payload: JsonObject;
  createdAt: Timestamp;
}

export const HANDOFF_MODES = ["switch", "send"] as const;

export type HandoffMode = (typeof HANDOFF_MODES)[number];

export interface Handoff {
  id: HandoffId;
  sourceThreadId: ThreadId;
  targetThreadId: ThreadId;
  fromAgent: AgentHandle | null;
  toAgent: AgentHandle;
  mode: HandoffMode;
  message: string;
  context: JsonObject;
  diff: JsonObject | null;
  createdAt: Timestamp;
}

export interface ThreadDiffSummary {
  hasWorktree: boolean;
  branch: string | null;
  worktreePath: string | null;
  files: string[];
  untracked: string[];
  insertions: number;
  deletions: number;
  patch: string;
}

export interface ThreadContextMessage {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: Timestamp;
}

export interface ThreadContextPackage {
  thread: Thread;
  rootThreadId: ThreadId;
  parentThreadId: ThreadId | null;
  workspaceId: string;
  children: Thread[];
  messages: ThreadContextMessage[];
  pendingApprovals: ApprovalRequest[];
  diff: ThreadDiffSummary | null;
  worktreePath: string | null;
  branch: string | null;
}

export interface ThreadProgressSummary {
  totalThreads: number;
  activeThreads: number;
  idleThreads: number;
  archivedThreads: number;
  messageCount: number;
  toolCallCount: number;
  approvalCount: number;
  pendingApprovalCount: number;
  diffCount: number;
  changedFiles: string[];
}

export interface ThreadTreeNode {
  thread: Thread;
  depth: number;
  children: ThreadTreeNode[];
  progress: ThreadProgressSummary;
  approvals: ApprovalRequest[];
  diffs: Diff[];
}

export interface ThreadRollup extends ThreadProgressSummary {
  rootThreadId: ThreadId;
  threadIds: ThreadId[];
  threads: Thread[];
  pendingApprovals: ApprovalRequest[];
  approvals: ApprovalRequest[];
  diffs: Diff[];
}
