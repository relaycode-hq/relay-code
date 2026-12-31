import type { Timestamp, WorkspaceId } from "./ids";

export interface Workspace {
  id: WorkspaceId;
  name: string;

  rootPath: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
