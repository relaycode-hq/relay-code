import type { ApprovalId, ThreadId, Timestamp, ToolCallId } from "./ids";
import type { JsonObject } from "./json";

export const APPROVAL_STATUSES = ["pending", "approved", "denied"] as const;

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export interface ApprovalRequest {
  id: ApprovalId;
  threadId: ThreadId;
  toolCallId: ToolCallId;
  title: string;
  description: string;

  details: JsonObject;
  status: ApprovalStatus;
  createdAt: Timestamp;
  resolvedAt: Timestamp | null;
  resolutionNote: string | null;
}
