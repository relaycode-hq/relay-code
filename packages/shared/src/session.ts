import type { SessionId, ThreadId, Timestamp, WorkspaceId } from "./ids";

export const SESSION_STATUSES = ["starting", "active", "ended", "error"] as const;

export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface Session {
  id: SessionId;
  workspaceId: WorkspaceId;

  threadId: ThreadId | null;
  status: SessionStatus;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
