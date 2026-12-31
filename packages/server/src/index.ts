import { loadConfig } from "./config";
import { createDaemon } from "./server";

export { loadConfig, DEFAULT_PORT, type DaemonConfig } from "./config";
export { openDatabase } from "./db";
export { EventBus, type EventSubscriber } from "./event-bus";
export { Repository } from "./repository";
export {
  AgentRegistry,
  normalizeHandle,
  normalizeHandleBody,
  type RegisterAgentInput,
  type SyncResult,
  type UpdateAgentPatch,
} from "./registry";
export {
  KNOWN_AGENTS,
  discoverAgents,
  findExecutable,
  readAgentConfig,
  type AgentConfigEntry,
  type DiscoveredAgent,
  type DiscoveryResult,
} from "./discovery";
export {
  MENTION_PATTERN,
  MentionResolutionError,
  dispatchPrompt,
  parseMentions,
  resolveMentions,
  type DispatchResult,
  type DispatchedTask,
  type ParsedMention,
  type ParsedPrompt,
  type ResolvedMention,
} from "./mentions";
export {
  AgentRunner,
  type AgentRunnerOptions,
  type RunAgentInput,
} from "./agent-runner";
export {
  OrchestratorService,
  buildDelegationPrompt,
  effectivePermissionMode,
  stricterPermissionMode,
  type DelegateInput,
  type DelegationResult,
  type HandoffInput,
  type HandoffResult,
  type OrchestratorOptions,
  type SendMessageInput,
  type SendMessageResult,
  type ThreadDiffFile,
  type ThreadDiffResult,
} from "./orchestrator";
export {
  TaskScheduler,
  type DelegateTaskInput,
  type ScheduledTaskSnapshot,
  type ScheduledTaskStatus,
  type SchedulerDelegateResult,
  type SchedulerOptions,
  type SchedulerStats,
  type SubmitTaskInput,
  type TaskExecutionResult,
} from "./scheduler";
export {
  PipelineService,
  evaluateHandoffCondition,
  type AdvanceRunInput,
  type CompleteStageInput,
  type PipelineArtifactInput,
  type PipelineInput,
  type PipelineStageInput,
  type StartRunInput,
} from "./pipeline-service";
export {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  ORCHESTRATOR_MCP_TOOLS,
  OrchestratorMcpServer,
  type McpDependencies,
  type McpToolDefinition,
} from "./mcp";
export { GitError, runGit } from "./git";
export {
  WorktreeManager,
  createScratchWorkspace,
  sanitizeBranchSegment,
  sanitizePathSegment,
  type FileDiffStat,
  type MergeBackOptions,
  type MergeResult,
  type ProvisionOptions,
  type RemoveWorktreeOptions,
  type RevertOptions,
  type ScopedDiff,
} from "./worktree-manager";
export {
  CheckpointService,
  type CreateCheckpointOptions,
  type RewindOptions,
  type RewindResult,
} from "./checkpoint-service";
export {
  Gatekeeper,
  GATE_TOOL_KINDS,
  isRiskyCommand,
  isRoutineCommand,
  type GateResult,
  type GateToolKind,
  type ResolveApprovalInput,
  type ResolveDecision,
  type ToolExecutionRequest,
} from "./gatekeeper";
export { HttpError, badRequest, conflict, notFound } from "./errors";
export { createDaemon, type Daemon, type DaemonContext } from "./server";
export { StreamNormalizer, type EmitEvent } from "./adapters/normalizer";
export {
  StructuredStreamAdapter,
  structuredStreamArgs,
} from "./adapters/structured-stream-adapter";
export {
  PtyFallbackAdapter,
  buildPtyLaunch,
} from "./adapters/pty-fallback-adapter";
export {
  createAdapter,
  defaultAdapterMode,
  STRUCTURED_ADAPTER_TYPES,
  PTY_ADAPTER_TYPES,
  type CreateAdapterOptions,
} from "./adapters/factory";
export type {
  AdapterExit,
  AdapterMode,
  AdapterRunRequest,
  AdapterSession,
  AgentAdapter,
} from "./adapters/types";

if (import.meta.main) {
  const config = loadConfig();
  const daemon = createDaemon(config);
  console.log(
    `Relay daemon listening on ${daemon.url} (ws: ${daemon.wsUrl})`,
  );
  console.log(`Database: ${config.dbPath}`);
  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
