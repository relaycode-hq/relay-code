import {
  AGENT_ADAPTER_TYPES,
  AGENT_HANDLE_PATTERN,
  AGENT_STATUSES,
  type AgentAdapterType,
  type AgentHandle,
  type AgentProfile,
  type AgentStatus,
} from "./agent";
import {
  APPROVAL_RESOLUTION_KINDS,
  APPROVAL_STATUSES,
  type ApprovalRequest,
} from "./approval";
import { CHECKPOINT_KINDS, type Checkpoint } from "./checkpoint";
import { DIFF_KINDS, type Diff } from "./diff";
import type { RelayEvent, RelayEventPayloads, RelayEventType } from "./events";
import type { JsonObject, JsonValue } from "./json";
import { MESSAGE_ROLES, type Message } from "./message";
import { INTERACTION_MODES, PERMISSION_MODES } from "./modes";
import {
  HANDOFF_MODES,
  ORCHESTRATOR_MESSAGE_KINDS,
  type Handoff,
  type OrchestratorMessage,
} from "./orchestration";
import {
  PIPELINE_HANDOFF_TYPES,
  PIPELINE_RUN_STATUSES,
  PIPELINE_STAGE_STATUSES,
  type Pipeline,
  type PipelineArtifact,
  type PipelineHandoffRule,
  type PipelineRun,
  type PipelineStage,
  type PipelineStageState,
} from "./pipeline";
import { SESSION_STATUSES, type Session } from "./session";
import { THREAD_STATUSES, type Thread } from "./thread";
import { TOOL_CALL_STATUSES, type ToolCall } from "./tool-call";
import type { Workspace } from "./workspace";
import { WORKTREE_MODES, type ThreadWorktree } from "./worktree";

export class ValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid Relay payload: ${issues.join("; ")}`);
    this.name = "ValidationError";
    this.issues = issues;
  }
}

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function fail(path: string, message: string): never {
  throw new ValidationError([`${path}: ${message}`]);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "expected an object");
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "expected a string");
  return value as string;
}

function expectNonEmptyString(value: unknown, path: string): string {
  const s = expectString(value, path);
  if (s.length === 0) fail(path, "expected a non-empty string");
  return s;
}

function expectNullableString(value: unknown, path: string): string | null {
  if (value === null) return null;
  return expectString(value, path);
}

function expectTimestamp(value: unknown, path: string): string {
  const s = expectString(value, path);
  if (!ISO_TIMESTAMP_PATTERN.test(s) || Number.isNaN(Date.parse(s))) {
    fail(path, "expected an ISO 8601 timestamp");
  }
  return s;
}

function expectNullableTimestamp(value: unknown, path: string): string | null {
  if (value === null) return null;
  return expectTimestamp(value, path);
}

function expectEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    fail(path, `expected one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function expectStringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) fail(path, "expected an array of strings");
  return (value as unknown[]).map((item, index) =>
    expectString(item, `${path}[${index}]`),
  );
}

function expectNonNegativeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    fail(path, "expected a non-negative integer");
  }
  return value as number;
}

function expectPositiveInteger(value: unknown, path: string): number {
  const n = expectNonNegativeInteger(value, path);
  if (n < 1) fail(path, "expected an integer >= 1");
  return n;
}

function expectJsonValue(value: unknown, path: string, depth = 0): JsonValue {
  if (depth > 64) fail(path, "JSON nesting is too deep");
  if (value === undefined) fail(path, "undefined is not JSON-serializable");
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(path, "expected a finite number");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      expectJsonValue(item, `${path}[${index}]`, depth + 1),
    );
  }
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = expectJsonValue(entry, `${path}.${key}`, depth + 1);
    }
    return out;
  }
  return fail(path, "expected a JSON value");
}

function expectJsonObject(value: unknown, path: string): JsonObject {
  const record = expectRecord(value, path);
  return expectJsonValue(record, path) as JsonObject;
}

function expectNullableJsonValue(value: unknown, path: string): JsonValue | null {
  if (value === null) return null;
  return expectJsonValue(value, path);
}

function expectNullableJsonObject(value: unknown, path: string): JsonObject | null {
  if (value === null) return null;
  return expectJsonObject(value, path);
}

function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(path, "expected a boolean");
  return value as boolean;
}

export function isJsonSerializable(value: unknown): value is JsonValue {
  try {
    expectJsonValue(value, "value");
    return true;
  } catch {
    return false;
  }
}

export function parseAgentHandle(value: unknown, path = "handle"): AgentHandle {
  const s = expectString(value, path);
  if (!AGENT_HANDLE_PATTERN.test(s)) {
    fail(path, "expected a lowercase @alias handle");
  }
  return s as AgentHandle;
}

export function parseAgentProfile(
  value: unknown,
  path = "agent",
): AgentProfile {
  const o = expectRecord(value, path);
  return {
    handle: parseAgentHandle(o.handle, `${path}.handle`),
    displayName: expectNonEmptyString(o.displayName, `${path}.displayName`),
    adapterType: expectEnum<AgentAdapterType>(
      o.adapterType,
      AGENT_ADAPTER_TYPES,
      `${path}.adapterType`,
    ),
    model: expectNonEmptyString(o.model, `${path}.model`),
    status: expectEnum<AgentStatus>(o.status, AGENT_STATUSES, `${path}.status`),
    role: expectNullableString(o.role, `${path}.role`),
    command: expectNullableString(o.command, `${path}.command`),
    args: expectStringArray(o.args, `${path}.args`),
    connectedAt: expectTimestamp(o.connectedAt, `${path}.connectedAt`),
    lastSeenAt: expectTimestamp(o.lastSeenAt, `${path}.lastSeenAt`),
  };
}

export function parseWorkspace(value: unknown, path = "workspace"): Workspace {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    name: expectNonEmptyString(o.name, `${path}.name`),
    rootPath: expectNonEmptyString(o.rootPath, `${path}.rootPath`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(o.updatedAt, `${path}.updatedAt`),
  };
}

export function parseThread(value: unknown, path = "thread"): Thread {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    parentThreadId:
      o.parentThreadId === null
        ? null
        : expectNonEmptyString(o.parentThreadId, `${path}.parentThreadId`),
    spawnedByToolCallId:
      o.spawnedByToolCallId === null
        ? null
        : expectNonEmptyString(
            o.spawnedByToolCallId,
            `${path}.spawnedByToolCallId`,
          ),
    title: expectString(o.title, `${path}.title`),
    agentHandle: parseAgentHandle(o.agentHandle, `${path}.agentHandle`),
    status: expectEnum(o.status, THREAD_STATUSES, `${path}.status`),
    interactionMode: expectEnum(
      o.interactionMode,
      INTERACTION_MODES,
      `${path}.interactionMode`,
    ),
    permissionMode: expectEnum(
      o.permissionMode,
      PERMISSION_MODES,
      `${path}.permissionMode`,
    ),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(o.updatedAt, `${path}.updatedAt`),
  };
}

export function parseMessage(value: unknown, path = "message"): Message {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    role: expectEnum(o.role, MESSAGE_ROLES, `${path}.role`),
    content: expectString(o.content, `${path}.content`),
    toolCallId:
      o.toolCallId === null
        ? null
        : expectNonEmptyString(o.toolCallId, `${path}.toolCallId`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseToolCall(value: unknown, path = "toolCall"): ToolCall {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    name: expectNonEmptyString(o.name, `${path}.name`),
    input: expectJsonValue(o.input, `${path}.input`),
    status: expectEnum(o.status, TOOL_CALL_STATUSES, `${path}.status`),
    output: expectNullableJsonValue(o.output, `${path}.output`),
    error: expectNullableString(o.error, `${path}.error`),
    startedAt: expectNullableTimestamp(o.startedAt, `${path}.startedAt`),
    completedAt: expectNullableTimestamp(o.completedAt, `${path}.completedAt`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseApprovalRequest(
  value: unknown,
  path = "approval",
): ApprovalRequest {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    toolCallId: expectNonEmptyString(o.toolCallId, `${path}.toolCallId`),
    title: expectNonEmptyString(o.title, `${path}.title`),
    description: expectString(o.description, `${path}.description`),
    details: expectJsonObject(o.details, `${path}.details`),
    status: expectEnum(o.status, APPROVAL_STATUSES, `${path}.status`),
    resolutionKind:
      o.resolutionKind === null
        ? null
        : expectEnum(
            o.resolutionKind,
            APPROVAL_RESOLUTION_KINDS,
            `${path}.resolutionKind`,
          ),
    resolutionPattern: expectNullableString(
      o.resolutionPattern,
      `${path}.resolutionPattern`,
    ),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    resolvedAt: expectNullableTimestamp(o.resolvedAt, `${path}.resolvedAt`),
    resolutionNote: expectNullableString(
      o.resolutionNote,
      `${path}.resolutionNote`,
    ),
  };
}

export function parseDiff(value: unknown, path = "diff"): Diff {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    path: expectNonEmptyString(o.path, `${path}.path`),
    oldPath: expectNullableString(o.oldPath, `${path}.oldPath`),
    kind: expectEnum(o.kind, DIFF_KINDS, `${path}.kind`),
    patch: expectString(o.patch, `${path}.patch`),
    additions: expectNonNegativeInteger(o.additions, `${path}.additions`),
    deletions: expectNonNegativeInteger(o.deletions, `${path}.deletions`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseCheckpoint(value: unknown, path = "checkpoint"): Checkpoint {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    label: expectNonEmptyString(o.label, `${path}.label`),
    kind: expectEnum(o.kind, CHECKPOINT_KINDS, `${path}.kind`),
    worktreePath: expectNullableString(o.worktreePath, `${path}.worktreePath`),
    branch: expectNullableString(o.branch, `${path}.branch`),
    gitCommit: expectNullableString(o.gitCommit, `${path}.gitCommit`),
    snapshotPath: expectNullableString(o.snapshotPath, `${path}.snapshotPath`),
    messageIndex: expectNonNegativeInteger(o.messageIndex, `${path}.messageIndex`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseThreadWorktree(
  value: unknown,
  path = "worktree",
): ThreadWorktree {
  const o = expectRecord(value, path);
  return {
    threadId: expectNonEmptyString(o.threadId, `${path}.threadId`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    path: expectNonEmptyString(o.path, `${path}.path`),
    branch: expectNullableString(o.branch, `${path}.branch`),
    baseRef: expectNullableString(o.baseRef, `${path}.baseRef`),
    baseCommit: expectNullableString(o.baseCommit, `${path}.baseCommit`),
    mode: expectEnum(o.mode, WORKTREE_MODES, `${path}.mode`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseOrchestratorMessage(
  value: unknown,
  path = "orchestratorMessage",
): OrchestratorMessage {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    fromThreadId:
      o.fromThreadId === null
        ? null
        : expectNonEmptyString(o.fromThreadId, `${path}.fromThreadId`),
    toThreadId:
      o.toThreadId === null
        ? null
        : expectNonEmptyString(o.toThreadId, `${path}.toThreadId`),
    fromAgent:
      o.fromAgent === null
        ? null
        : parseAgentHandle(o.fromAgent, `${path}.fromAgent`),
    toAgent:
      o.toAgent === null
        ? null
        : parseAgentHandle(o.toAgent, `${path}.toAgent`),
    kind: expectEnum(o.kind, ORCHESTRATOR_MESSAGE_KINDS, `${path}.kind`),
    content: expectString(o.content, `${path}.content`),
    payload: expectJsonObject(o.payload, `${path}.payload`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parseHandoff(value: unknown, path = "handoff"): Handoff {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    sourceThreadId: expectNonEmptyString(
      o.sourceThreadId,
      `${path}.sourceThreadId`,
    ),
    targetThreadId: expectNonEmptyString(
      o.targetThreadId,
      `${path}.targetThreadId`,
    ),
    fromAgent:
      o.fromAgent === null
        ? null
        : parseAgentHandle(o.fromAgent, `${path}.fromAgent`),
    toAgent: parseAgentHandle(o.toAgent, `${path}.toAgent`),
    mode: expectEnum(o.mode, HANDOFF_MODES, `${path}.mode`),
    message: expectString(o.message, `${path}.message`),
    context: expectJsonObject(o.context, `${path}.context`),
    diff: expectNullableJsonObject(o.diff, `${path}.diff`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parsePipelineHandoffRule(
  value: unknown,
  path = "handoffRule",
): PipelineHandoffRule {
  const o = expectRecord(value, path);
  return {
    type: expectEnum(o.type, PIPELINE_HANDOFF_TYPES, `${path}.type`),
    nextStageId: expectNullableString(o.nextStageId, `${path}.nextStageId`),
    onFailureStageId: expectNullableString(
      o.onFailureStageId,
      `${path}.onFailureStageId`,
    ),
    passArtifacts: expectStringArray(o.passArtifacts, `${path}.passArtifacts`),
    condition: expectNullableString(o.condition, `${path}.condition`),
    requireApproval: expectBoolean(
      o.requireApproval,
      `${path}.requireApproval`,
    ),
  };
}

export function parsePipelineStage(
  value: unknown,
  path = "stage",
): PipelineStage {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    name: expectNonEmptyString(o.name, `${path}.name`),
    agentHandle: parseAgentHandle(o.agentHandle, `${path}.agentHandle`),
    promptTemplate: expectString(o.promptTemplate, `${path}.promptTemplate`),
    artifactKind:
      o.artifactKind === null
        ? null
        : expectNonEmptyString(o.artifactKind, `${path}.artifactKind`),
    handoffRule: parsePipelineHandoffRule(
      o.handoffRule,
      `${path}.handoffRule`,
    ),
    permissionMode:
      o.permissionMode === null
        ? null
        : expectEnum(o.permissionMode, PERMISSION_MODES, `${path}.permissionMode`),
    interactionMode:
      o.interactionMode === null
        ? null
        : expectEnum(
            o.interactionMode,
            INTERACTION_MODES,
            `${path}.interactionMode`,
          ),
  };
}

export function parsePipeline(value: unknown, path = "pipeline"): Pipeline {
  const o = expectRecord(value, path);
  if (!Array.isArray(o.stages)) fail(`${path}.stages`, "expected an array");
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    workspaceId:
      o.workspaceId === null
        ? null
        : expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    name: expectNonEmptyString(o.name, `${path}.name`),
    description: expectString(o.description, `${path}.description`),
    stages: (o.stages as unknown[]).map((stage, index) =>
      parsePipelineStage(stage, `${path}.stages[${index}]`),
    ),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(o.updatedAt, `${path}.updatedAt`),
  };
}

export function parsePipelineArtifact(
  value: unknown,
  path = "artifact",
): PipelineArtifact {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    kind: expectNonEmptyString(o.kind, `${path}.kind`),
    content: expectString(o.content, `${path}.content`),
    data: expectNullableJsonValue(o.data, `${path}.data`),
    stageId: expectNonEmptyString(o.stageId, `${path}.stageId`),
    stageIndex: expectNonNegativeInteger(o.stageIndex, `${path}.stageIndex`),
    threadId:
      o.threadId === null
        ? null
        : expectNonEmptyString(o.threadId, `${path}.threadId`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
  };
}

export function parsePipelineStageState(
  value: unknown,
  path = "stageState",
): PipelineStageState {
  const o = expectRecord(value, path);
  if (!Array.isArray(o.artifacts)) {
    fail(`${path}.artifacts`, "expected an array");
  }
  return {
    index: expectNonNegativeInteger(o.index, `${path}.index`),
    stageId: expectNonEmptyString(o.stageId, `${path}.stageId`),
    name: expectNonEmptyString(o.name, `${path}.name`),
    agentHandle: parseAgentHandle(o.agentHandle, `${path}.agentHandle`),
    threadId:
      o.threadId === null
        ? null
        : expectNonEmptyString(o.threadId, `${path}.threadId`),
    status: expectEnum(o.status, PIPELINE_STAGE_STATUSES, `${path}.status`),
    prompt: expectNullableString(o.prompt, `${path}.prompt`),
    output: expectNullableString(o.output, `${path}.output`),
    artifacts: (o.artifacts as unknown[]).map((artifact, index) =>
      parsePipelineArtifact(artifact, `${path}.artifacts[${index}]`),
    ),
    error: expectNullableString(o.error, `${path}.error`),
    startedAt: expectNullableTimestamp(o.startedAt, `${path}.startedAt`),
    completedAt: expectNullableTimestamp(o.completedAt, `${path}.completedAt`),
  };
}

export function parsePipelineRun(
  value: unknown,
  path = "pipelineRun",
): PipelineRun {
  const o = expectRecord(value, path);
  if (!Array.isArray(o.stages)) fail(`${path}.stages`, "expected an array");
  if (!Array.isArray(o.artifacts)) {
    fail(`${path}.artifacts`, "expected an array");
  }
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    pipelineId: expectNonEmptyString(o.pipelineId, `${path}.pipelineId`),
    pipelineName: expectNonEmptyString(o.pipelineName, `${path}.pipelineName`),
    definition: parsePipeline(o.definition, `${path}.definition`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    parentThreadId:
      o.parentThreadId === null
        ? null
        : expectNonEmptyString(o.parentThreadId, `${path}.parentThreadId`),
    rootThreadId:
      o.rootThreadId === null
        ? null
        : expectNonEmptyString(o.rootThreadId, `${path}.rootThreadId`),
    status: expectEnum(o.status, PIPELINE_RUN_STATUSES, `${path}.status`),
    currentStageIndex: expectNonNegativeInteger(
      o.currentStageIndex,
      `${path}.currentStageIndex`,
    ),
    input: expectString(o.input, `${path}.input`),
    stages: (o.stages as unknown[]).map((stage, index) =>
      parsePipelineStageState(stage, `${path}.stages[${index}]`),
    ),
    artifacts: (o.artifacts as unknown[]).map((artifact, index) =>
      parsePipelineArtifact(artifact, `${path}.artifacts[${index}]`),
    ),
    autoRun: expectBoolean(o.autoRun, `${path}.autoRun`),
    permissionMode: expectEnum(
      o.permissionMode,
      PERMISSION_MODES,
      `${path}.permissionMode`,
    ),
    interactionMode: expectEnum(
      o.interactionMode,
      INTERACTION_MODES,
      `${path}.interactionMode`,
    ),
    error: expectNullableString(o.error, `${path}.error`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(o.updatedAt, `${path}.updatedAt`),
    completedAt: expectNullableTimestamp(o.completedAt, `${path}.completedAt`),
  };
}

export function parseSession(value: unknown, path = "session"): Session {
  const o = expectRecord(value, path);
  return {
    id: expectNonEmptyString(o.id, `${path}.id`),
    workspaceId: expectNonEmptyString(o.workspaceId, `${path}.workspaceId`),
    threadId:
      o.threadId === null
        ? null
        : expectNonEmptyString(o.threadId, `${path}.threadId`),
    status: expectEnum(o.status, SESSION_STATUSES, `${path}.status`),
    createdAt: expectTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(o.updatedAt, `${path}.updatedAt`),
  };
}

const RELAY_EVENT_TYPE_SET: ReadonlySet<string> = new Set<RelayEventType>([
  "session.created",
  "session.updated",
  "session.ended",
  "message.delta",
  "message.completed",
  "tool_call.started",
  "tool_call.output",
  "tool_call.completed",
  "approval.requested",
  "approval.resolved",
  "worktree.updated",
  "diff.updated",
  "thread.spawned",
  "agent.status.changed",
  "task.delegated",
  "task.started",
  "task.completed",
  "task.failed",
  "orchestrator.message.sent",
  "thread.handoff",
  "pipeline.run.started",
  "pipeline.run.updated",
  "pipeline.run.completed",
  "pipeline.run.failed",
  "pipeline.stage.started",
  "pipeline.stage.completed",
  "pipeline.stage.failed",
]);

function parsePayload(type: RelayEventType, value: unknown): unknown {
  const path = "event.payload";
  const payload = expectRecord(value, path);

  switch (type) {
    case "session.created":
      return { session: parseSession(payload.session, `${path}.session`) };

    case "session.updated":
      return { session: parseSession(payload.session, `${path}.session`) };

    case "session.ended":
      return {
        sessionId: expectNonEmptyString(
          payload.sessionId,
          `${path}.sessionId`,
        ),
        reason: expectNullableString(payload.reason, `${path}.reason`),
      };

    case "message.delta":
      return {
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        messageId: expectNonEmptyString(payload.messageId, `${path}.messageId`),
        delta: expectString(payload.delta, `${path}.delta`),
      };

    case "message.completed":
      return { message: parseMessage(payload.message, `${path}.message`) };

    case "tool_call.started":
      return { toolCall: parseToolCall(payload.toolCall, `${path}.toolCall`) };

    case "tool_call.output":
      return {
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        toolCallId: expectNonEmptyString(
          payload.toolCallId,
          `${path}.toolCallId`,
        ),
        chunk: expectString(payload.chunk, `${path}.chunk`),
      };

    case "tool_call.completed":
      return { toolCall: parseToolCall(payload.toolCall, `${path}.toolCall`) };

    case "approval.requested":
      return {
        approval: parseApprovalRequest(payload.approval, `${path}.approval`),
      };

    case "approval.resolved":
      return {
        approval: parseApprovalRequest(payload.approval, `${path}.approval`),
      };

    case "worktree.updated":
      return {
        workspaceId: expectNonEmptyString(
          payload.workspaceId,
          `${path}.workspaceId`,
        ),
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        worktreePath: expectNonEmptyString(
          payload.worktreePath,
          `${path}.worktreePath`,
        ),
        branch: expectNullableString(payload.branch, `${path}.branch`),
      };

    case "diff.updated":
      return { diff: parseDiff(payload.diff, `${path}.diff`) };

    case "thread.spawned": {
      const thread = parseThread(payload.thread, `${path}.thread`);
      const parentThreadId = expectNonEmptyString(
        payload.parentThreadId,
        `${path}.parentThreadId`,
      );
      const spawnedByToolCallId =
        payload.spawnedByToolCallId === null
          ? null
          : expectNonEmptyString(
              payload.spawnedByToolCallId,
              `${path}.spawnedByToolCallId`,
            );
      if (thread.parentThreadId !== parentThreadId) {
        fail(`${path}.thread.parentThreadId`, "must match parentThreadId");
      }
      if (thread.spawnedByToolCallId !== spawnedByToolCallId) {
        fail(
          `${path}.thread.spawnedByToolCallId`,
          "must match spawnedByToolCallId",
        );
      }
      return { thread, parentThreadId, spawnedByToolCallId };
    }

    case "agent.status.changed":
      return {
        handle: parseAgentHandle(payload.handle, `${path}.handle`),
        status: expectEnum<AgentStatus>(
          payload.status,
          AGENT_STATUSES,
          `${path}.status`,
        ),
        lastSeenAt: expectTimestamp(payload.lastSeenAt, `${path}.lastSeenAt`),
      };

    case "task.delegated":
      return {
        parentThreadId: expectNonEmptyString(
          payload.parentThreadId,
          `${path}.parentThreadId`,
        ),
        childThreadId: expectNonEmptyString(
          payload.childThreadId,
          `${path}.childThreadId`,
        ),
        fromAgent:
          payload.fromAgent === null
            ? null
            : parseAgentHandle(payload.fromAgent, `${path}.fromAgent`),
        toAgent: parseAgentHandle(payload.toAgent, `${path}.toAgent`),
        instruction: expectString(payload.instruction, `${path}.instruction`),
        title: expectString(payload.title, `${path}.title`),
        depth: expectNonNegativeInteger(payload.depth, `${path}.depth`),
        permissionMode: expectNonEmptyString(
          payload.permissionMode,
          `${path}.permissionMode`,
        ),
      };

    case "task.started":
      return {
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        agentHandle: parseAgentHandle(
          payload.agentHandle,
          `${path}.agentHandle`,
        ),
        parentThreadId:
          payload.parentThreadId === null
            ? null
            : expectNonEmptyString(
                payload.parentThreadId,
                `${path}.parentThreadId`,
              ),
      };

    case "task.completed":
      return {
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        agentHandle: parseAgentHandle(
          payload.agentHandle,
          `${path}.agentHandle`,
        ),
        exitCode:
          payload.exitCode === null
            ? null
            : expectNonNegativeInteger(payload.exitCode, `${path}.exitCode`),
      };

    case "task.failed":
      return {
        threadId: expectNonEmptyString(payload.threadId, `${path}.threadId`),
        agentHandle: parseAgentHandle(
          payload.agentHandle,
          `${path}.agentHandle`,
        ),
        error: expectString(payload.error, `${path}.error`),
      };

    case "orchestrator.message.sent":
      return {
        message: parseOrchestratorMessage(
          payload.message,
          `${path}.message`,
        ),
      };

    case "thread.handoff":
      return {
        handoff: parseHandoff(payload.handoff, `${path}.handoff`),
      };

    case "pipeline.run.started":
    case "pipeline.run.updated":
    case "pipeline.run.completed":
    case "pipeline.run.failed":
      return {
        run: parsePipelineRun(payload.run, `${path}.run`),
      };

    case "pipeline.stage.started":
    case "pipeline.stage.completed":
    case "pipeline.stage.failed":
      return {
        run: parsePipelineRun(payload.run, `${path}.run`),
        stage: parsePipelineStageState(payload.stage, `${path}.stage`),
      };
  }
}

export function parseEventEnvelope(value: unknown): RelayEvent {
  const o = expectRecord(value, "event");
  const id = expectNonEmptyString(o.id, "event.id");
  const type = expectString(o.type, "event.type");
  if (!RELAY_EVENT_TYPE_SET.has(type)) {
    fail("event.type", `unknown event type "${type}"`);
  }
  const sessionId = expectNonEmptyString(o.sessionId, "event.sessionId");
  const sequence = expectPositiveInteger(o.sequence, "event.sequence");
  const timestamp = expectTimestamp(o.timestamp, "event.timestamp");
  const payload = parsePayload(type as RelayEventType, o.payload);

  return {
    id,
    type,
    sessionId,
    sequence,
    timestamp,
    payload,
  } as RelayEvent;
}

export function parseRelayEventJson(raw: string): RelayEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError(["event: invalid JSON"]);
  }
  return parseEventEnvelope(parsed);
}

export function isRelayEvent(value: unknown): value is RelayEvent {
  try {
    parseEventEnvelope(value);
    return true;
  } catch {
    return false;
  }
}

export function serializeRelayEvent(event: RelayEvent): string {
  return JSON.stringify(parseEventEnvelope(event));
}

export type { RelayEventPayloads, RelayEventType };
