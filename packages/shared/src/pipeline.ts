import type { AgentHandle } from "./agent";
import type {
  PipelineId,
  PipelineRunId,
  ThreadId,
  Timestamp,
  WorkspaceId,
} from "./ids";
import type { JsonValue } from "./json";
import type { InteractionMode, PermissionMode } from "./modes";

export const PIPELINE_HANDOFF_TYPES = [
  "always",
  "on_success",
  "on_failure",
  "manual",
  "conditional",
] as const;

export type PipelineHandoffType = (typeof PIPELINE_HANDOFF_TYPES)[number];

export interface PipelineHandoffRule {
  type: PipelineHandoffType;
  nextStageId: string | null;
  onFailureStageId: string | null;
  passArtifacts: string[];
  condition: string | null;
  requireApproval: boolean;
}

export interface PipelineStage {
  id: string;
  name: string;
  agentHandle: AgentHandle;
  promptTemplate: string;
  artifactKind: string | null;
  handoffRule: PipelineHandoffRule;
  permissionMode: PermissionMode | null;
  interactionMode: InteractionMode | null;
}

export interface Pipeline {
  id: PipelineId;
  workspaceId: WorkspaceId | null;
  name: string;
  description: string;
  stages: PipelineStage[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export const PIPELINE_RUN_STATUSES = [
  "pending",
  "running",
  "waiting",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
] as const;

export type PipelineRunStatus = (typeof PIPELINE_RUN_STATUSES)[number];

export const PIPELINE_STAGE_STATUSES = [
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "skipped",
  "cancelled",
] as const;

export type PipelineStageStatus = (typeof PIPELINE_STAGE_STATUSES)[number];

export interface PipelineArtifact {
  id: string;
  kind: string;
  content: string;
  data: JsonValue | null;
  stageId: string;
  stageIndex: number;
  threadId: ThreadId | null;
  createdAt: Timestamp;
}

export interface PipelineStageState {
  index: number;
  stageId: string;
  name: string;
  agentHandle: AgentHandle;
  threadId: ThreadId | null;
  status: PipelineStageStatus;
  prompt: string | null;
  output: string | null;
  artifacts: PipelineArtifact[];
  error: string | null;
  startedAt: Timestamp | null;
  completedAt: Timestamp | null;
}

export interface PipelineRun {
  id: PipelineRunId;
  pipelineId: PipelineId;
  pipelineName: string;
  definition: Pipeline;
  workspaceId: WorkspaceId;
  parentThreadId: ThreadId | null;
  rootThreadId: ThreadId | null;
  status: PipelineRunStatus;
  currentStageIndex: number;
  input: string;
  stages: PipelineStageState[];
  artifacts: PipelineArtifact[];
  autoRun: boolean;
  permissionMode: PermissionMode;
  interactionMode: InteractionMode;
  error: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  completedAt: Timestamp | null;
}
