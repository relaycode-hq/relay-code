import type { ThreadId, Timestamp, ToolCallId } from "./ids";
import type { JsonValue } from "./json";

export const TOOL_CALL_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
] as const;

export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];

export interface ToolCall {
  id: ToolCallId;
  threadId: ThreadId;
  name: string;
  input: JsonValue;
  status: ToolCallStatus;
  output: JsonValue | null;
  error: string | null;
  startedAt: Timestamp | null;
  completedAt: Timestamp | null;
  createdAt: Timestamp;
}
