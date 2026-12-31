import type { MessageId, ThreadId, Timestamp, ToolCallId } from "./ids";

export const MESSAGE_ROLES = ["system", "user", "assistant", "tool"] as const;

export type MessageRole = (typeof MESSAGE_ROLES)[number];

export interface Message {
  id: MessageId;
  threadId: ThreadId;
  role: MessageRole;
  content: string;

  toolCallId: ToolCallId | null;
  createdAt: Timestamp;
}
