import type { CheckpointId, ThreadId, Timestamp, WorkspaceId } from "./ids";

export const CHECKPOINT_KINDS = ["git", "files", "conversation"] as const;

export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number];

export interface Checkpoint {
  id: CheckpointId;
  threadId: ThreadId;
  workspaceId: WorkspaceId;
  label: string;
  kind: CheckpointKind;
  worktreePath: string | null;
  branch: string | null;
  gitCommit: string | null;
  snapshotPath: string | null;
  messageIndex: number;
  createdAt: Timestamp;
}
