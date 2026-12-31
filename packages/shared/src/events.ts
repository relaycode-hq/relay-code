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
