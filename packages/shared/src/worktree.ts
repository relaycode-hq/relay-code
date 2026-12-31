import type { ThreadId, Timestamp, WorkspaceId } from "./ids";

export const WORKTREE_MODES = ["git", "scratch"] as const;

export type WorktreeMode = (typeof WORKTREE_MODES)[number];

export interface ThreadWorktree {
  threadId: ThreadId;
  workspaceId: WorkspaceId;
  path: string;
  branch: string | null;
  baseRef: string | null;
  baseCommit: string | null;
  mode: WorktreeMode;
  createdAt: Timestamp;
}
