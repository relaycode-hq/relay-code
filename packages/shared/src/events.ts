import type { AgentHandle, AgentStatus } from "./agent";
import type { ApprovalRequest } from "./approval";
import type { Diff } from "./diff";
import type {
  EventId,
  MessageId,
  SessionId,
  ThreadId,
  Timestamp,
  ToolCallId,
  WorkspaceId,
} from "./ids";
import type { Message } from "./message";
import type { OrchestratorMessage, Handoff } from "./orchestration";
import type { PipelineRun, PipelineStageState } from "./pipeline";
import type { Session } from "./session";
import type { Thread } from "./thread";
import type { ToolCall } from "./tool-call";

export interface RelayEventPayloads {

  "session.created": { session: Session };
  "session.updated": { session: Session };
  "session.ended": { sessionId: SessionId; reason: string | null };

  "message.delta": { threadId: ThreadId; messageId: MessageId; delta: string };
  "message.completed": { message: Message };

  "tool_call.started": { toolCall: ToolCall };
  "tool_call.output": { threadId: ThreadId; toolCallId: ToolCallId; chunk: string };
  "tool_call.completed": { toolCall: ToolCall };

  "approval.requested": { approval: ApprovalRequest };
  "approval.resolved": { approval: ApprovalRequest };

  "worktree.updated": {
    workspaceId: WorkspaceId;
    threadId: ThreadId;
    worktreePath: string;
    branch: string | null;
  };
  "diff.updated": { diff: Diff };

  "thread.spawned": {
    thread: Thread;
    parentThreadId: ThreadId;
    spawnedByToolCallId: ToolCallId | null;
  };

  "agent.status.changed": {
    handle: AgentHandle;
    status: AgentStatus;
    lastSeenAt: Timestamp;
  };

  "task.delegated": {
    parentThreadId: ThreadId;
    childThreadId: ThreadId;
    fromAgent: AgentHandle | null;
    toAgent: AgentHandle;
    instruction: string;
    title: string;
    depth: number;
    permissionMode: string;
  };
  "task.started": {
    threadId: ThreadId;
    agentHandle: AgentHandle;
    parentThreadId: ThreadId | null;
  };
  "task.completed": {
    threadId: ThreadId;
    agentHandle: AgentHandle;
    exitCode: number | null;
  };
  "task.failed": {
    threadId: ThreadId;
    agentHandle: AgentHandle;
    error: string;
  };

  "orchestrator.message.sent": { message: OrchestratorMessage };
  "thread.handoff": { handoff: Handoff };

  "pipeline.run.started": { run: PipelineRun };
  "pipeline.run.updated": { run: PipelineRun };
  "pipeline.run.completed": { run: PipelineRun };
  "pipeline.run.failed": { run: PipelineRun };
  "pipeline.stage.started": { run: PipelineRun; stage: PipelineStageState };
  "pipeline.stage.completed": { run: PipelineRun; stage: PipelineStageState };
  "pipeline.stage.failed": { run: PipelineRun; stage: PipelineStageState };
}

export type RelayEventType = keyof RelayEventPayloads;

export const RELAY_EVENT_TYPES = [
  "session.created",
  "session.updated",
  "session.ended",
  "message.delta",
  "message.completed",
  "tool_call.started",
  "tool_call.output",
  "tool_call.completed",
  "approval.requested",
  "approval.resolved",
  "worktree.updated",
  "diff.updated",
  "thread.spawned",
  "agent.status.changed",
  "task.delegated",
  "task.started",
  "task.completed",
  "task.failed",
  "orchestrator.message.sent",
  "thread.handoff",
  "pipeline.run.started",
  "pipeline.run.updated",
  "pipeline.run.completed",
  "pipeline.run.failed",
  "pipeline.stage.started",
  "pipeline.stage.completed",
  "pipeline.stage.failed",
] as const satisfies readonly RelayEventType[];

export interface EventEnvelope<TType extends RelayEventType, TPayload> {
  id: EventId;
  type: TType;
  sessionId: SessionId;

  sequence: number;
  timestamp: Timestamp;
  payload: TPayload;
}

export type RelayEvent = {
  [K in RelayEventType]: EventEnvelope<K, RelayEventPayloads[K]>;
}[RelayEventType];

export type RelayEventOf<T extends RelayEventType> = EventEnvelope<
  T,
  RelayEventPayloads[T]
>;
