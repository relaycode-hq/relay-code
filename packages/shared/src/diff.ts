import type { DiffId, ThreadId, Timestamp, WorkspaceId } from "./ids";

export const DIFF_KINDS = ["added", "modified", "deleted", "renamed"] as const;

export type DiffKind = (typeof DIFF_KINDS)[number];

export interface Diff {
  id: DiffId;
  workspaceId: WorkspaceId;
  threadId: ThreadId;

  path: string;

  oldPath: string | null;
  kind: DiffKind;

  patch: string;
  additions: number;
  deletions: number;
  createdAt: Timestamp;
}
