import type { CheckpointId, ThreadId, Timestamp, WorkspaceId } from "./ids";

export interface Checkpoint {
  id: CheckpointId;
  threadId: ThreadId;
  workspaceId: WorkspaceId;
  label: string;

  worktreePath: string | null;

  gitCommit: string | null;
  createdAt: Timestamp;
}
