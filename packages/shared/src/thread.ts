import type { AgentHandle } from "./agent";
import type { ThreadId, Timestamp, ToolCallId, WorkspaceId } from "./ids";
import type { InteractionMode, PermissionMode } from "./modes";

export const THREAD_STATUSES = ["active", "idle", "archived"] as const;

export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export interface Thread {
  id: ThreadId;
  workspaceId: WorkspaceId;

  parentThreadId: ThreadId | null;

  spawnedByToolCallId: ToolCallId | null;
  title: string;

  agentHandle: AgentHandle;
  status: ThreadStatus;
  interactionMode: InteractionMode;
  permissionMode: PermissionMode;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
