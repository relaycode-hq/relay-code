import type { Server, ServerWebSocket } from "bun";
import {
  ORCHESTRATOR_MESSAGE_KINDS,
  ValidationError,
  type AgentAdapterType,
  type AgentHandle,
  type AgentStatus,
  type ApprovalStatus,
  type HandoffMode,
  type InteractionMode,
  type JsonObject,
  type JsonValue,
  type OrchestratorMessageKind,
  type PermissionMode,
  type PipelineRunStatus,
  type RelayEvent,
  type ThreadId,
  type ThreadStatus,
  type WorkspaceId,
} from "@relay/shared";
import { AgentRunner } from "./agent-runner";
import { CheckpointService } from "./checkpoint-service";
import type { DaemonConfig } from "./config";
import { openDatabase } from "./db";
import {
  badRequest,
  HttpError,
  notFound,
} from "./errors";
import { EventBus } from "./event-bus";
import {
  GATE_TOOL_KINDS,
  Gatekeeper,
  type GateToolKind,
  type ResolveDecision,
} from "./gatekeeper";
import { GitError } from "./git";
import { ORCHESTRATOR_MCP_TOOLS, OrchestratorMcpServer } from "./mcp";
import { dispatchPrompt, MentionResolutionError } from "./mentions";
import {
  effectivePermissionMode,
  OrchestratorService,
} from "./orchestrator";
import {
  PipelineService,
  type AdvanceRunInput,
  type PipelineArtifactInput,
  type PipelineInput,
  type PipelineStageInput,
  type StartRunInput,
} from "./pipeline-service";
import { AgentRegistry, normalizeHandle, type UpdateAgentPatch } from "./registry";
import { Repository } from "./repository";
import { TaskScheduler } from "./scheduler";
import {
  WorktreeManager,
  createScratchWorkspace,
} from "./worktree-manager";

const DAEMON_VERSION = "0.1.0";

interface WsData {
  since: number;
  unsubscribe: (() => void) | null;
}

export interface DaemonContext {
  config: DaemonConfig;
  repo: Repository;
  bus: EventBus;
  registry: AgentRegistry;
  runner: AgentRunner;
  worktrees: WorktreeManager;
  checkpoints: CheckpointService;
  gatekeeper: Gatekeeper;
  orchestrator: OrchestratorService;
  scheduler: TaskScheduler;
  pipelines: PipelineService;
  mcp: OrchestratorMcpServer;
  startedAt: number;
}

export interface Daemon {
  config: DaemonConfig;
  server: Server<WsData>;
  repo: Repository;
  bus: EventBus;
  registry: AgentRegistry;
  runner: AgentRunner;
  worktrees: WorktreeManager;
  checkpoints: CheckpointService;
  gatekeeper: Gatekeeper;
  orchestrator: OrchestratorService;
  orchestratorService: OrchestratorService;
  scheduler: TaskScheduler;
  taskScheduler: TaskScheduler;
  pipelines: PipelineService;
  pipelineService: PipelineService;
  mcp: OrchestratorMcpServer;
  mcpServer: OrchestratorMcpServer;

  readonly url: string;

  readonly wsUrl: string;
  stop(): void;
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`"${key}" is required and must be a non-empty string`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw badRequest(`"${key}" must be a string`);
  }
  return value;
}

function optionalNullableString(
  body: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw badRequest(`"${key}" must be a string or null`);
  }
  return value;
}

function optionalBoolean(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw badRequest(`"${key}" must be a boolean`);
  }
  return value;
}

function optionalNumber(
  body: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`"${key}" must be a number`);
  }
  return value;
}

function optionalStringArray(
  body: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw badRequest(`"${key}" must be an array of strings`);
  }
  return value as string[];
}

function optionalObject(
  body: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest(`"${key}" must be an object`);
  }
  return value as Record<string, unknown>;
}

function apiErrorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json(
      { error: error.message, details: error.details ?? null },
      error.status,
    );
  }
  if (error instanceof ValidationError) {
    return json({ error: "Validation failed", issues: error.issues }, 400);
  }
  if (error instanceof MentionResolutionError) {
    return json({ error: error.message, unknown: error.unknown }, 400);
  }
  if (error instanceof GitError) {
    const status =
      error.code === "merge_conflict" ||
      error.code === "dirty_working_tree" ||
      error.code === "branch_exists" ||
      error.code === "worktree_exists" ||
      error.code === "detached_head" ||
      error.code === "wrong_branch"
        ? 409
        : 400;
    return json(
      { error: error.message, code: error.code, details: error.details },
      status,
    );
  }
  console.error("[relay-daemon] Unhandled request error:", error);
  return json({ error: "Internal server error" }, 500);
}

function parseSince(value: string | null): number {
  if (!value) return 0;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function requireAgent(ctx: DaemonContext, rawHandle: string): AgentHandle {
  const handle = normalizeHandle(rawHandle);
  if (!ctx.repo.getAgent(handle)) {
    throw badRequest(`Unknown agent handle ${handle}. Register it first with POST /api/agents`);
  }
  return handle;
}

function pickString(
  body: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function requirePickString(
  body: Record<string, unknown>,
  keys: string[],
  label: string,
): string {
  const value = pickString(body, keys);
  if (value === undefined) {
    throw badRequest(`"${label}" is required and must be a non-empty string`);
  }
  return value;
}

function pickOptionalJsonValue(
  body: Record<string, unknown>,
  keys: string[],
): JsonValue | undefined {
  for (const key of keys) {
    if (body[key] !== undefined) return body[key] as JsonValue;
  }
  return undefined;
}

function pickOptionalObject(
  body: Record<string, unknown>,
  keys: string[],
): JsonObject | undefined {
  for (const key of keys) {
    const value = body[key];
    if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      return value as JsonObject;
    }
  }
  return undefined;
}

function parseMessageKind(raw: string | undefined): OrchestratorMessageKind | undefined {
  if (raw === undefined) return undefined;
  if (!(ORCHESTRATOR_MESSAGE_KINDS as readonly string[]).includes(raw)) {
    throw badRequest(
      `"kind" must be one of: ${ORCHESTRATOR_MESSAGE_KINDS.join(", ")}`,
    );
  }
  return raw as OrchestratorMessageKind;
}

function parseHandoffMode(raw: string | undefined): HandoffMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "switch" && raw !== "send") {
    throw badRequest('"mode" must be switch or send');
  }
  return raw;
}

function parseScope(value: string | null): "all" | "staged" | "unstaged" {
  const scope = value ?? "all";
  if (scope !== "all" && scope !== "staged" && scope !== "unstaged") {
    throw badRequest('"scope" must be all, staged, or unstaged');
  }
  return scope;
}

function parseStageInputs(value: unknown): PipelineStageInput[] {
  if (!Array.isArray(value)) {
    throw badRequest('"stages" must be an array');
  }
  return value as PipelineStageInput[];
}

function orchestrationDelegateResponse(result: {
  thread: unknown;
  parentThreadId: string;
  handle: string;
  instruction: string;
  prompt: string;
  title: string;
  depth: number;
  permissionMode: string;
  interactionMode: string;
  task: unknown;
  scheduled: boolean;
  queued: boolean;
}): Record<string, unknown> {
  const thread = result.thread as { id?: string };
  return {
    ...result,
    threadId: thread.id ?? null,
    childThreadId: thread.id ?? null,
    agentHandle: result.handle,
    delegation: result,
  };
}

async function handleRequest(
  req: Request,
  url: URL,
  ctx: DaemonContext,
): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  const rawSegments = url.pathname.split("/").filter(Boolean);

  let segments: string[] = [];
  for (const part of rawSegments) {
    try {
      segments.push(decodeURIComponent(part));
    } catch {
      throw badRequest("Malformed URL path");
    }
  }
  if (segments[0] !== "api") throw notFound("Not found");
  if (segments[1] === "pipelines" && segments[2] === "runs") {
    segments = ["api", "pipeline-runs", ...segments.slice(3)];
  }
  if (segments[1] === "orchestration") {
    segments = ["api", "orchestrator", ...segments.slice(2)];
  }
  const resource = segments[1];
  const id = segments[2];
  const sub = segments[3];

  switch (resource) {

    case "health": {
      if (method !== "GET" || id !== undefined) break;
      return json({
        ok: true,
        status: "ok",
        name: "relay-daemon",
        version: DAEMON_VERSION,
        uptimeMs: Date.now() - ctx.startedAt,
        sessionId: ctx.bus.sessionId,
        lastEventSequence: ctx.bus.lastSequence,
      });
    }

    case "status": {
      if (method !== "GET" || id !== undefined) break;
      return json({
        ...ctx.repo.counts(),
        connectedClients: ctx.bus.subscriberCount(),
        sessionId: ctx.bus.sessionId,
        lastEventSequence: ctx.bus.lastSequence,
        uptimeMs: Date.now() - ctx.startedAt,
        relayHome: ctx.config.relayHome,
        agentsConfigPath: ctx.config.agentsConfigPath,
      });
    }

    case "workspaces": {
      if (id === undefined) {
        if (method === "GET") {
          return json({ workspaces: ctx.repo.listWorkspaces() });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const name = requiredString(body, "name");
          const rootPath = optionalString(body, "rootPath");
          const workspace =
            rootPath === undefined || rootPath.trim().length === 0
              ? createScratchWorkspace(ctx.repo, ctx.config.relayHome, name)
              : ctx.repo.createWorkspace({ name, rootPath });
          return json(workspace, 201);
        }
        break;
      }
      if (sub !== undefined) break;
      const workspaceId = id;
      if (method === "GET") {
        const workspace = ctx.repo.getWorkspace(workspaceId);
        if (!workspace) throw notFound(`Workspace ${workspaceId} not found`);
        return json(workspace);
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const updated = ctx.repo.updateWorkspace(workspaceId, {
          name: optionalString(body, "name"),
          rootPath: optionalString(body, "rootPath"),
        });
        if (!updated) throw notFound(`Workspace ${workspaceId} not found`);
        return json(updated);
      }
      if (method === "DELETE") {
        if (!ctx.repo.deleteWorkspace(workspaceId)) {
          throw notFound(`Workspace ${workspaceId} not found`);
        }
        return new Response(null, { status: 204 });
      }
      break;
    }

    case "threads": {
      if (id === undefined) {
        if (method === "GET") {
          const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
          const parentParam = url.searchParams.get("parentThreadId");
          const rootOnly = url.searchParams.get("rootOnly");
          const filter: {
            workspaceId?: string;
            parentThreadId?: string | null;
          } = {};
          if (workspaceId) filter.workspaceId = workspaceId;
          if (parentParam) filter.parentThreadId = parentParam;
          else if (rootOnly === "true" || rootOnly === "1") {
            filter.parentThreadId = null;
          }
          return json({ threads: ctx.repo.listThreads(filter) });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const workspaceId = requiredString(body, "workspaceId");
          if (!ctx.repo.getWorkspace(workspaceId)) {
            throw notFound(`Workspace ${workspaceId} not found`);
          }
          const agentHandle = requireAgent(ctx, requiredString(body, "agentHandle"));
          const parentThreadId = optionalNullableString(body, "parentThreadId") ?? null;
          const parentThread =
            parentThreadId !== null ? ctx.repo.getThread(parentThreadId) : null;
          if (parentThreadId !== null && !parentThread) {
            throw notFound(`Parent thread ${parentThreadId} not found`);
          }
          if (parentThread && parentThread.workspaceId !== workspaceId) {
            throw badRequest("Child thread must belong to the parent workspace");
          }
          const spawnedByToolCallId =
            optionalNullableString(body, "spawnedByToolCallId") ?? null;
          const requestedPermission = optionalString(body, "permissionMode") as
            | PermissionMode
            | undefined;
          const permissionMode = parentThread
            ? effectivePermissionMode(parentThread.permissionMode, requestedPermission)
            : requestedPermission;
          const interactionMode = (optionalString(body, "interactionMode") as
            | InteractionMode
            | undefined) ?? parentThread?.interactionMode;
          const thread = ctx.repo.createThread({
            workspaceId,
            parentThreadId,
            spawnedByToolCallId,
            title: requiredString(body, "title"),
            agentHandle,
            status: optionalString(body, "status") as ThreadStatus | undefined,
            interactionMode,
            permissionMode,
          });
          if (thread.parentThreadId !== null) {
            ctx.bus.publish("thread.spawned", {
              thread,
              parentThreadId: thread.parentThreadId,
              spawnedByToolCallId: thread.spawnedByToolCallId,
            });
          }
          return json(thread, 201);
        }
        break;
      }

      const threadId: ThreadId = id;
      if (sub === undefined) {
        if (method === "GET") {
          const thread = ctx.repo.getThread(threadId);
          if (!thread) throw notFound(`Thread ${threadId} not found`);
          return json(thread);
        }
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const existingThread = ctx.repo.getThread(threadId);
          if (!existingThread) {
            throw notFound(`Thread ${threadId} not found`);
          }
          const agentHandleRaw = optionalString(body, "agentHandle");
          const requestedPermission = optionalString(body, "permissionMode") as
            | PermissionMode
            | undefined;
          let permissionMode = requestedPermission;
          if (existingThread.parentThreadId && requestedPermission) {
            const parent = ctx.repo.getThread(existingThread.parentThreadId);
            if (parent) {
              permissionMode = effectivePermissionMode(
                parent.permissionMode,
                requestedPermission,
              );
            }
          }
          const updated = ctx.repo.updateThread(threadId, {
            title: optionalString(body, "title"),
            agentHandle:
              agentHandleRaw === undefined
                ? undefined
                : requireAgent(ctx, agentHandleRaw),
            status: optionalString(body, "status") as ThreadStatus | undefined,
            interactionMode: optionalString(body, "interactionMode") as
              | InteractionMode
              | undefined,
            permissionMode,
          });
          if (!updated) throw notFound(`Thread ${threadId} not found`);
          return json(updated);
        }
        if (method === "DELETE") {
          if (!ctx.repo.deleteThread(threadId)) {
            throw notFound(`Thread ${threadId} not found`);
          }
          return new Response(null, { status: 204 });
        }
        break;
      }

      if (sub === "children" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({ threads: ctx.repo.listThreads({ parentThreadId: threadId }) });
      }
      if (sub === "messages" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({ messages: ctx.repo.listMessages(threadId) });
      }
      if (sub === "messages" && method === "POST") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const body = await readJsonBody(req);
        const content = requirePickString(body, ["content", "message", "text"], "content");
        const result = ctx.orchestrator.sendMessage({
          fromThreadId: threadId,
          toThreadId: pickString(body, ["toThreadId", "targetThreadId"]),
          toAgent: pickString(body, ["toAgent", "agent", "agentHandle", "handle"]),
          kind: parseMessageKind(optionalString(body, "kind")),
          content,
          payload: pickOptionalObject(body, ["payload"]),
          includeContext: optionalBoolean(body, "includeContext"),
          includeDiff:
            optionalBoolean(body, "includeDiff") ?? optionalBoolean(body, "attachDiff"),
          context: pickOptionalObject(body, ["context"]),
        });
        return json({
          ...result,
          orchestratorMessage: result.message,
          toThreadId: result.thread.id,
          fromThreadId: result.message.fromThreadId,
        });
      }
      if (sub === "tool-calls" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({ toolCalls: ctx.repo.listToolCalls(threadId) });
      }
      if (sub === "prompt" && method === "POST") {
        const body = await readJsonBody(req);
        const prompt = requiredString(body, "prompt");
        const checkpoint =
          body.checkpoint === false
            ? null
            : ctx.checkpoints.createTurnCheckpoint(threadId, {
                label: "Before prompt",
              });
        const execute =
          optionalBoolean(body, "execute") ??
          optionalBoolean(body, "run") ??
          false;
        const dispatched = dispatchPrompt(ctx.repo, ctx.bus, threadId, prompt, {
          scheduler: ctx.scheduler,
          execute,
          maxDepth: ctx.scheduler.maxDepth,
        });
        return json({ ...dispatched, checkpoint });
      }
      if (sub === "worktree") {
        if (method === "GET") {
          const worktree = ctx.worktrees.get(threadId);
          if (!worktree) throw notFound(`Thread ${threadId} has no worktree`);
          return json(worktree);
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const worktree = ctx.worktrees.provision(threadId, {
            baseRef: optionalString(body, "baseRef"),
            branch: optionalString(body, "branch"),
          });
          return json(worktree, 201);
        }
        if (method === "DELETE") {
          const forceRaw = url.searchParams.get("force");
          const deleteBranchRaw = url.searchParams.get("deleteBranch");
          ctx.worktrees.remove(threadId, {
            force: forceRaw === "true" || forceRaw === "1",
            deleteBranch: deleteBranchRaw === "true" || deleteBranchRaw === "1",
          });
          return new Response(null, { status: 204 });
        }
      }
      if (sub === "diff" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const scopeRaw = parseScope(url.searchParams.get("scope"));
        const includeParam =
          url.searchParams.get("includeChildren") ??
          url.searchParams.get("recursive") ??
          url.searchParams.get("rollup");
        const includeChildren =
          includeParam === "1" ||
          includeParam === "true" ||
          includeParam === "yes";
        const inspected = ctx.orchestrator.inspectDiff(
          threadId,
          scopeRaw,
          includeChildren,
        );
        const publish = url.searchParams.get("publish");
        if (publish === "1" || publish === "true") {
          for (const diff of inspected.diffs ?? []) {
            ctx.bus.publish("diff.updated", { diff });
          }
        }
        return json(inspected);
      }
      if (sub === "stage" && method === "POST") {
        const body = await readJsonBody(req);
        return json(ctx.worktrees.stage(threadId, optionalStringArray(body, "paths")));
      }
      if (sub === "revert" && method === "POST") {
        const body = await readJsonBody(req);
        return json(
          ctx.worktrees.revert(threadId, {
            paths: optionalStringArray(body, "paths"),
            includeUntracked: optionalBoolean(body, "includeUntracked"),
          }),
        );
      }
      if (sub === "merge" && method === "POST") {
        const body = await readJsonBody(req);
        return json(
          ctx.worktrees.mergeBack(threadId, {
            message: optionalString(body, "message"),
            targetBranch: optionalString(body, "targetBranch"),
            cleanup: optionalBoolean(body, "cleanup"),
          }),
        );
      }
      if (sub === "checkpoints" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({ checkpoints: ctx.repo.listCheckpoints({ threadId }) });
      }
      if (sub === "checkpoints" && method === "POST") {
        const body = await readJsonBody(req);
        const checkpoint = ctx.checkpoints.createTurnCheckpoint(threadId, {
          label: optionalString(body, "label"),
        });
        return json(checkpoint, 201);
      }
      if (sub === "rewind" && method === "POST") {
        const body = await readJsonBody(req);
        const result = ctx.checkpoints.rewind(
          threadId,
          requiredString(body, "checkpointId"),
          {
            files: optionalBoolean(body, "files"),
            conversation: optionalBoolean(body, "conversation"),
          },
        );
        return json(result);
      }
      if (sub === "authorize" && method === "POST") {
        const body = await readJsonBody(req);
        const kind = requiredString(body, "kind");
        if (!(GATE_TOOL_KINDS as readonly string[]).includes(kind)) {
          throw badRequest(
            `"kind" must be one of: ${GATE_TOOL_KINDS.join(", ")}`,
          );
        }
        const result = await ctx.gatekeeper.authorize({
          threadId,
          kind: kind as GateToolKind,
          toolName: optionalString(body, "toolName"),
          toolCallId: optionalNullableString(body, "toolCallId") ?? undefined,
          path: optionalNullableString(body, "path") ?? null,
          command: optionalNullableString(body, "command") ?? null,
          summary: optionalString(body, "summary"),
          input: body.input as JsonValue | undefined,
        });
        return json(result);
      }
      if (sub === "context" && method === "GET") {
        const threadContext = ctx.orchestrator.getContext(threadId);
        const tree = ctx.orchestrator.getThreadTree(threadId);
        return json({ ...threadContext, threadId, tree });
      }
      if (sub === "tree" && method === "GET") {
        const tree = ctx.orchestrator.getThreadTree(threadId);
        const rollup = ctx.orchestrator.getThreadRollup(threadId);
        return json({ ...tree, threadId, tree, rollup });
      }
      if ((sub === "rollup" || sub === "progress") && method === "GET") {
        const rollup = ctx.orchestrator.getThreadRollup(threadId);
        return json({ ...rollup, threadId, rollup });
      }
      if (sub === "approvals" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const includeParam =
          url.searchParams.get("includeChildren") ??
          url.searchParams.get("rollup");
        const includeChildren =
          includeParam === "1" ||
          includeParam === "true" ||
          includeParam === "yes";
        const status = url.searchParams.get("status") ?? undefined;
        const filter: { threadId?: string; status?: ApprovalStatus } = {};
        if (status) filter.status = status as ApprovalStatus;
        if (includeChildren) {
          const tree = ctx.orchestrator.getThreadTree(threadId);
          const approvals = filter.status
            ? tree.approvals.filter((approval) => approval.status === filter.status)
            : tree.approvals;
          return json({
            approvals,
            pendingApprovals: approvals.filter(
              (approval) => approval.status === "pending",
            ),
          });
        }
        filter.threadId = threadId;
        const approvals = ctx.repo.listApprovals(filter);
        return json({
          approvals,
          pendingApprovals: approvals.filter(
            (approval) => approval.status === "pending",
          ),
        });
      }
      if (sub === "handoff" && method === "POST") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const body = await readJsonBody(req);
        const agentRaw = requirePickString(
          body,
          [
            "agent",
            "agentHandle",
            "toAgent",
            "handle",
            "alias",
            "to",
            "target",
            "targetAgent",
          ],
          "agent",
        );
        const result = ctx.orchestrator.handoff(threadId, {
          agentHandle: agentRaw,
          mode: parseHandoffMode(optionalString(body, "mode")),
          message: optionalString(body, "message") ?? optionalString(body, "content"),
          messageId: optionalString(body, "messageId"),
          includeContext: optionalBoolean(body, "includeContext"),
          includeDiff:
            optionalBoolean(body, "includeDiff") ?? optionalBoolean(body, "attachDiff"),
          context: pickOptionalObject(body, ["context"]),
          diff: pickOptionalObject(body, ["diff"]),
          toThreadId: optionalString(body, "toThreadId"),
          title: optionalString(body, "title"),
        });
        return json(result);
      }
      if (sub === "handoffs" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({
          handoffs: ctx.repo.listHandoffs({ threadId }),
        });
      }
      if (
        (sub === "orchestrator-messages" || sub === "delegations") &&
        method === "GET"
      ) {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({
          messages: ctx.repo.listOrchestratorMessages({ threadId }),
        });
      }
      if (sub === "delegate" && method === "POST") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const body = await readJsonBody(req);
        const agentRaw = requirePickString(
          body,
          ["agent", "agentHandle", "handle", "toAgent", "to"],
          "agent",
        );
        const instruction = requirePickString(
          body,
          ["instruction", "prompt", "task", "message"],
          "instruction",
        );
        const result = ctx.scheduler.delegate({
          parentThreadId: threadId,
          agentHandle: agentRaw,
          instruction,
          title: optionalString(body, "title"),
          spawnedByToolCallId:
            optionalNullableString(body, "spawnedByToolCallId") ?? null,
          permissionMode: optionalString(body, "permissionMode") as
            | PermissionMode
            | undefined,
          interactionMode: optionalString(body, "interactionMode") as
            | InteractionMode
            | undefined,
          context: pickOptionalJsonValue(body, ["context"]),
          artifacts: pickOptionalJsonValue(body, ["artifacts"]),
          execute:
            optionalBoolean(body, "execute") ?? optionalBoolean(body, "run"),
        });
        return json(orchestrationDelegateResponse(result));
      }
      if (sub === "pipeline-run" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const found = ctx.pipelines.findRunByThread(threadId);
        if (!found) {
          throw notFound(`Thread ${threadId} is not part of a pipeline run`);
        }
        return json({ ...found, run: found.run });
      }
      if (
        (sub === "complete-stage" ||
          sub === "pipeline-run" ||
          sub === "complete-pipeline-stage") &&
        method === "POST"
      ) {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        const body = await readJsonBody(req);
        const rawArtifacts = body.artifacts;
        const artifacts = Array.isArray(rawArtifacts)
          ? (rawArtifacts as PipelineArtifactInput[])
          : undefined;
        const found = ctx.pipelines.findRunByThread(threadId);
        if (!found) {
          throw notFound(`Thread ${threadId} is not part of a pipeline run`);
        }
        const advance =
          optionalBoolean(body, "advance") === true ||
          sub === "complete-pipeline-stage";
        if (advance) {
          const input: AdvanceRunInput = {
            output: optionalString(body, "output") ?? optionalString(body, "result"),
            status:
              optionalString(body, "status") === "failed"
                ? "failed"
                : optionalString(body, "status") === "completed"
                  ? "completed"
                  : undefined,
            error: optionalString(body, "error"),
            artifacts,
            outputKind: optionalString(body, "outputKind"),
            nextStageIndex: optionalNumber(body, "nextStageIndex"),
            approve: optionalBoolean(body, "approve"),
          };
          const run = ctx.pipelines.advanceRun(found.run.id, {
            ...input,
            stageIndex: found.stageIndex,
          });
          return json({ ...run, run });
        }
        const run = ctx.pipelines.completeStage(found.run.id, found.stageIndex, {
          output: optionalString(body, "output") ?? optionalString(body, "result"),
          status:
            optionalString(body, "status") === "failed"
              ? "failed"
              : optionalString(body, "status") === "completed"
                ? "completed"
                : undefined,
          error: optionalString(body, "error"),
          artifacts,
          outputKind: optionalString(body, "outputKind"),
        });
        return json({ ...run, run });
      }
      break;
    }

    case "agents": {
      if (id === undefined) {
        if (method === "GET") {
          return json({ agents: ctx.registry.list() });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const adapterType = requiredString(body, "adapterType") as AgentAdapterType;
          const profile = ctx.registry.register({
            adapterType,
            handle: optionalString(body, "handle"),
            displayName: optionalString(body, "displayName"),
            model: optionalString(body, "model"),
            role: optionalNullableString(body, "role"),
            command: optionalNullableString(body, "command"),
            args: optionalStringArray(body, "args"),
            status: optionalString(body, "status") as AgentStatus | undefined,
          });
          return json(profile, 201);
        }
        break;
      }
      if (id === "discover" && sub === undefined && method === "POST") {
        return json(ctx.registry.syncDiscovered());
      }
      if (id === "discovered" && sub === undefined && method === "GET") {
        return json(ctx.registry.discover());
      }
      if (sub !== undefined) break;

      if (method === "GET") {
        const agent = ctx.registry.get(id);
        if (!agent) throw notFound(`Agent ${id} not found`);
        return json(agent);
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const patch: UpdateAgentPatch = {
          handle: optionalString(body, "handle"),
          displayName: optionalString(body, "displayName"),
          model: optionalString(body, "model"),
          role: optionalNullableString(body, "role"),
          command: optionalNullableString(body, "command"),
          args: optionalStringArray(body, "args"),
          status: optionalString(body, "status") as AgentStatus | undefined,
          adapterType: optionalString(body, "adapterType") as
            | AgentAdapterType
            | undefined,
        };
        return json(ctx.registry.update(id, patch));
      }
      if (method === "DELETE") {
        ctx.registry.remove(id);
        return new Response(null, { status: 204 });
      }
      break;
    }

    case "approvals": {
      if (id === undefined) {
        if (method === "GET") {
          const status = url.searchParams.get("status") ?? undefined;
          const threadId = url.searchParams.get("threadId") ?? undefined;
          const rollupParam =
            url.searchParams.get("includeChildren") ??
            url.searchParams.get("rollup");
          const includeChildren =
            rollupParam === "1" ||
            rollupParam === "true" ||
            rollupParam === "yes";
          if (threadId && includeChildren) {
            const tree = ctx.orchestrator.getThreadTree(threadId);
            const approvals = status
              ? tree.approvals.filter((approval) => approval.status === status)
              : tree.approvals;
            return json({ approvals });
          }
          return json({
            approvals: ctx.repo.listApprovals({
              status: status as ApprovalStatus | undefined,
              threadId,
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const threadId = requiredString(body, "threadId");
          if (!ctx.repo.getThread(threadId)) {
            throw notFound(`Thread ${threadId} not found`);
          }
          const details = (optionalObject(body, "details") ?? {}) as JsonObject;
          const approval = ctx.repo.createApproval({
            threadId,
            toolCallId: requiredString(body, "toolCallId"),
            title: requiredString(body, "title"),
            description: optionalString(body, "description") ?? "",
            details,
          });
          ctx.bus.publish("approval.requested", { approval });
          return json(approval, 201);
        }
        break;
      }
      if (sub !== undefined) break;

      if (method === "GET") {
        const approval = ctx.repo.getApproval(id);
        if (!approval) throw notFound(`Approval ${id} not found`);
        return json(approval);
      }
      break;
    }

    case "checkpoints": {
      if (id === undefined) {
        if (method === "GET") {
          return json({
            checkpoints: ctx.repo.listCheckpoints({
              threadId: url.searchParams.get("threadId") ?? undefined,
              workspaceId: url.searchParams.get("workspaceId") ?? undefined,
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const threadId = requiredString(body, "threadId");
          const workspaceId = requiredString(body, "workspaceId");
          const thread = ctx.repo.getThread(threadId);
          if (!thread) throw notFound(`Thread ${threadId} not found`);
          if (!ctx.repo.getWorkspace(workspaceId)) {
            throw notFound(`Workspace ${workspaceId} not found`);
          }
          if (thread.workspaceId !== workspaceId) {
            throw badRequest("Thread does not belong to the given workspace");
          }
          const checkpoint = ctx.repo.createCheckpoint({
            threadId,
            workspaceId,
            label: requiredString(body, "label"),
            worktreePath: optionalNullableString(body, "worktreePath") ?? null,
            gitCommit: optionalNullableString(body, "gitCommit") ?? null,
          });
          return json(checkpoint, 201);
        }
        break;
      }
      if (sub !== undefined) break;
      if (method === "GET") {
        const checkpoint = ctx.repo.getCheckpoint(id);
        if (!checkpoint) throw notFound(`Checkpoint ${id} not found`);
        return json(checkpoint);
      }
      break;
    }

    case "orchestrator": {
      if (id === undefined) {
        if (method === "GET") {
          return json({
            ...ctx.orchestrator.listPeers(),
            stats: ctx.scheduler.stats(),
          });
        }
        break;
      }
      if (id === "tools" || id === "mcp-tools") {
        if (method !== "GET") break;
        return json({ tools: ORCHESTRATOR_MCP_TOOLS });
      }
      if (id === "agents" || id === "peers" || id === "list_agents" || id === "list_peers") {
        if (method !== "GET") break;
        const threadId = url.searchParams.get("threadId") ?? undefined;
        const peers = ctx.orchestrator.listPeers(threadId);
        return json({ ...peers, count: peers.agents.length });
      }
      if (id === "messages") {
        if (method === "GET") {
          return json({
            messages: ctx.repo.listOrchestratorMessages({
              threadId: url.searchParams.get("threadId") ?? undefined,
              fromThreadId: url.searchParams.get("fromThreadId") ?? undefined,
              toThreadId: url.searchParams.get("toThreadId") ?? undefined,
              kind: parseMessageKind(url.searchParams.get("kind") ?? undefined),
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const content = requirePickString(
            body,
            ["content", "message", "text"],
            "content",
          );
          const result = ctx.orchestrator.sendMessage({
            fromThreadId:
              pickString(body, ["fromThreadId", "sourceThreadId", "threadId"]) ??
              null,
            toThreadId: pickString(body, ["toThreadId", "targetThreadId"]),
            toAgent: pickString(body, [
              "toAgent",
              "agent",
              "agentHandle",
              "handle",
              "to",
            ]),
            kind: parseMessageKind(optionalString(body, "kind")),
            content,
            payload: pickOptionalObject(body, ["payload"]),
            includeContext: optionalBoolean(body, "includeContext"),
            includeDiff:
              optionalBoolean(body, "includeDiff") ??
              optionalBoolean(body, "attachDiff"),
            context: pickOptionalObject(body, ["context"]),
          });
          return json({
            ...result,
            orchestratorMessage: result.message,
            toThreadId: result.thread.id,
            fromThreadId: result.message.fromThreadId,
          });
        }
        break;
      }
      if (id === "delegate" || id === "delegate_task") {
        if (method !== "POST") break;
        const body = await readJsonBody(req);
        const parentThreadId = requirePickString(
          body,
          ["parentThreadId", "threadId", "fromThreadId", "sourceThreadId"],
          "parentThreadId",
        );
        const agentRaw = requirePickString(
          body,
          ["agent", "agentHandle", "handle", "toAgent", "to"],
          "agent",
        );
        const instruction = requirePickString(
          body,
          ["instruction", "prompt", "task", "message", "content"],
          "instruction",
        );
        const result = ctx.scheduler.delegate({
          parentThreadId,
          agentHandle: agentRaw,
          instruction,
          title: optionalString(body, "title"),
          spawnedByToolCallId:
            optionalNullableString(body, "spawnedByToolCallId") ??
            optionalNullableString(body, "toolCallId") ??
            null,
          permissionMode: optionalString(body, "permissionMode") as
            | PermissionMode
            | undefined,
          interactionMode: optionalString(body, "interactionMode") as
            | InteractionMode
            | undefined,
          context: pickOptionalJsonValue(body, ["context"]),
          artifacts: pickOptionalJsonValue(body, ["artifacts"]),
          execute:
            optionalBoolean(body, "execute") ?? optionalBoolean(body, "run"),
        });
        return json(orchestrationDelegateResponse(result));
      }
      if (id === "diff" || id === "inspect_diff" || id === "thread_diff") {
        if (method !== "GET" && method !== "POST") break;
        const body = method === "POST" ? await readJsonBody(req) : {};
        const threadId =
          pickString(body, ["threadId", "sourceThreadId", "fromThreadId"]) ??
          url.searchParams.get("threadId") ??
          url.searchParams.get("sourceThreadId");
        if (!threadId) {
          throw badRequest('"threadId" is required');
        }
        const scope = parseScope(
          pickString(body, ["scope"]) ?? url.searchParams.get("scope"),
        );
        const includeParam =
          optionalBoolean(body, "includeChildren") ??
          optionalBoolean(body, "recursive") ??
          optionalBoolean(body, "rollup");
        const includeChildren =
          includeParam ??
          ["1", "true", "yes"].includes(
            url.searchParams.get("includeChildren") ??
              url.searchParams.get("recursive") ??
              url.searchParams.get("rollup") ??
              "",
          );
        return json(
          ctx.orchestrator.inspectDiff(threadId, scope, includeChildren),
        );
      }
      if (id === "context" || id === "thread_context") {
        if (method !== "GET") break;
        const threadId =
          url.searchParams.get("threadId") ??
          url.searchParams.get("sourceThreadId");
        if (!threadId) throw badRequest('"threadId" is required');
        const threadContext = ctx.orchestrator.getContext(threadId);
        const tree = ctx.orchestrator.getThreadTree(threadId);
        return json({ ...threadContext, threadId, tree });
      }
      if (id === "tree" || id === "thread_tree") {
        if (method !== "GET") break;
        const threadId =
          url.searchParams.get("threadId") ??
          url.searchParams.get("sourceThreadId");
        if (!threadId) throw badRequest('"threadId" is required');
        const tree = ctx.orchestrator.getThreadTree(threadId);
        const rollup = ctx.orchestrator.getThreadRollup(threadId);
        return json({ ...tree, threadId, tree, rollup });
      }
      if (
        id === "rollup" ||
        id === "thread_rollup" ||
        id === "get_thread_rollup"
      ) {
        if (method !== "GET") break;
        const threadId =
          url.searchParams.get("threadId") ??
          url.searchParams.get("sourceThreadId");
        if (!threadId) throw badRequest('"threadId" is required');
        const rollup = ctx.orchestrator.getThreadRollup(threadId);
        return json({ ...rollup, threadId, rollup });
      }
      if (id === "handoff" || id === "switch_agent" || id === "send_to_agent") {
        if (method !== "POST") break;
        const body = await readJsonBody(req);
        const sourceThreadId = requirePickString(
          body,
          ["sourceThreadId", "threadId", "fromThreadId"],
          "threadId",
        );
        const agentRaw = requirePickString(
          body,
          [
            "agent",
            "agentHandle",
            "toAgent",
            "handle",
            "alias",
            "to",
            "target",
            "targetAgent",
          ],
          "agent",
        );
        const mode =
          parseHandoffMode(optionalString(body, "mode")) ??
          (id === "switch_agent"
            ? "switch"
            : id === "send_to_agent"
              ? "send"
              : undefined);
        const result = ctx.orchestrator.handoff(sourceThreadId, {
          agentHandle: agentRaw,
          mode,
          message: optionalString(body, "message") ?? optionalString(body, "content"),
          messageId: optionalString(body, "messageId"),
          includeContext: optionalBoolean(body, "includeContext"),
          includeDiff:
            optionalBoolean(body, "includeDiff") ?? optionalBoolean(body, "attachDiff"),
          context: pickOptionalObject(body, ["context"]),
          diff: pickOptionalObject(body, ["diff"]),
          toThreadId: optionalString(body, "toThreadId"),
          title: optionalString(body, "title"),
        });
        return json(result);
      }
      if (id === "handoffs") {
        if (method === "GET") {
          return json({
            handoffs: ctx.repo.listHandoffs({
              threadId: url.searchParams.get("threadId") ?? undefined,
              sourceThreadId:
                url.searchParams.get("sourceThreadId") ?? undefined,
              targetThreadId:
                url.searchParams.get("targetThreadId") ?? undefined,
              mode: parseHandoffMode(
                url.searchParams.get("mode") ?? undefined,
              ),
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const sourceThreadId = requirePickString(
            body,
            ["sourceThreadId", "threadId", "fromThreadId"],
            "sourceThreadId",
          );
          const agentRaw = requirePickString(
            body,
            [
            "agent",
            "agentHandle",
            "toAgent",
            "handle",
            "alias",
            "to",
            "target",
            "targetAgent",
          ],
            "agent",
          );
          const result = ctx.orchestrator.handoff(sourceThreadId, {
            agentHandle: agentRaw,
            mode: parseHandoffMode(optionalString(body, "mode")),
            message:
              optionalString(body, "message") ?? optionalString(body, "content"),
            messageId: optionalString(body, "messageId"),
            includeContext: optionalBoolean(body, "includeContext"),
            includeDiff:
              optionalBoolean(body, "includeDiff") ??
              optionalBoolean(body, "attachDiff"),
            context: pickOptionalObject(body, ["context"]),
            diff: pickOptionalObject(body, ["diff"]),
            toThreadId: optionalString(body, "toThreadId"),
            title: optionalString(body, "title"),
          });
          return json(result);
        }
        break;
      }
      if (id === "tasks" || id === "scheduler") {
        if (method === "GET") {
          const stats = ctx.scheduler.stats();
          return json({
            ...stats,
            stats,
            tasks: ctx.scheduler.listTasks(),
          });
        }
        if (id === "tasks" && method === "POST") {
          const body = await readJsonBody(req);
          const threadId = requirePickString(
            body,
            ["threadId", "parentThreadId"],
            "threadId",
          );
          if (!ctx.repo.getThread(threadId)) {
            throw notFound(`Thread ${threadId} not found`);
          }
          const prompt = requirePickString(
            body,
            ["prompt", "instruction", "task", "message"],
            "prompt",
          );
          const task = ctx.scheduler.submit({
            threadId,
            agentHandle: ctx.repo.getThread(threadId)!.agentHandle,
            prompt,
            execute: optionalBoolean(body, "execute") ?? true,
          });
          return json(task, 201);
        }
        break;
      }
      break;
    }

    case "pipelines": {
      if (id === undefined) {
        if (method === "GET") {
          return json({
            pipelines: ctx.pipelines.listPipelines({
              workspaceId: url.searchParams.get("workspaceId") ?? undefined,
              name: url.searchParams.get("name") ?? undefined,
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const input: PipelineInput = {
            name: requiredString(body, "name"),
            description: optionalString(body, "description"),
            workspaceId: optionalNullableString(body, "workspaceId"),
            stages: parseStageInputs(body.stages),
          };
          return json(ctx.pipelines.createPipeline(input), 201);
        }
        break;
      }
      if (sub === undefined) {
        if (method === "GET") {
          return json(ctx.pipelines.getPipeline(id));
        }
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const input: PipelineInput = {
            name: optionalString(body, "name"),
            description: optionalString(body, "description"),
            workspaceId: optionalNullableString(body, "workspaceId"),
            stages:
              body.stages === undefined
                ? undefined
                : parseStageInputs(body.stages),
          };
          return json(ctx.pipelines.updatePipeline(id, input));
        }
        if (method === "DELETE") {
          ctx.pipelines.deletePipeline(id);
          return new Response(null, { status: 204 });
        }
        break;
      }
      if ((sub === "run" || sub === "start" || sub === "runs") && method === "POST") {
        const body = await readJsonBody(req);
        const input: StartRunInput = {
          workspaceId: optionalString(body, "workspaceId"),
          threadId: optionalString(body, "threadId"),
          rootThreadId: optionalString(body, "rootThreadId"),
          parentThreadId: optionalString(body, "parentThreadId"),
          input: pickString(body, ["input", "prompt", "task", "instruction"]),
          permissionMode: optionalString(body, "permissionMode") as
            | PermissionMode
            | undefined,
          interactionMode: optionalString(body, "interactionMode") as
            | InteractionMode
            | undefined,
          execute:
            optionalBoolean(body, "execute") ??
            optionalBoolean(body, "autoRun") ??
            optionalBoolean(body, "autoExecute"),
          context: pickOptionalJsonValue(body, ["context"]),
          artifacts: pickOptionalJsonValue(body, ["artifacts"]),
        };
        const run = ctx.pipelines.startRun(id, input);
        return json({ ...run, run }, 201);
      }
      if (sub === "runs" && method === "GET") {
        const runs = ctx.pipelines.listRuns({ pipelineId: id });
        return json({ runs, pipelineRuns: runs });
      }
      break;
    }

    case "pipeline-runs":
    case "runs": {
      if (id === undefined) {
        if (method === "GET") {
          const runs = ctx.pipelines.listRuns({
            pipelineId: url.searchParams.get("pipelineId") ?? undefined,
            workspaceId: url.searchParams.get("workspaceId") ?? undefined,
            status:
              (url.searchParams.get("status") as PipelineRunStatus | null) ??
              undefined,
            rootThreadId: url.searchParams.get("rootThreadId") ?? undefined,
          });
          return json({ runs, pipelineRuns: runs });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          let pipelineId = optionalString(body, "pipelineId");
          if (!pipelineId) {
            const name = optionalString(body, "pipelineName") ??
              optionalString(body, "name");
            if (!name) throw badRequest('"pipelineId" or "pipelineName" is required');
            const found = ctx.pipelines.findPipelineByName(
              name,
              optionalString(body, "workspaceId"),
            );
            if (!found) throw notFound(`Pipeline "${name}" not found`);
            pipelineId = found.id;
          }
          const input: StartRunInput = {
            workspaceId: optionalString(body, "workspaceId"),
            threadId: optionalString(body, "threadId"),
            rootThreadId: optionalString(body, "rootThreadId"),
            parentThreadId: optionalString(body, "parentThreadId"),
            input: pickString(body, ["input", "prompt", "task", "instruction"]),
            permissionMode: optionalString(body, "permissionMode") as
              | PermissionMode
              | undefined,
            interactionMode: optionalString(body, "interactionMode") as
              | InteractionMode
              | undefined,
            execute:
              optionalBoolean(body, "execute") ??
              optionalBoolean(body, "autoRun") ??
              optionalBoolean(body, "autoExecute"),
            context: pickOptionalJsonValue(body, ["context"]),
            artifacts: pickOptionalJsonValue(body, ["artifacts"]),
          };
          const run = ctx.pipelines.startRun(pipelineId, input);
          return json({ ...run, run }, 201);
        }
        break;
      }
      if (sub === undefined) {
        if (method === "GET") {
          const run = ctx.pipelines.getRun(id);
          return json({ ...run, run });
        }
        break;
      }
      if (sub === "advance" || sub === "complete" || sub === "approve") {
        if (method !== "POST") break;
        const body = await readJsonBody(req);
        const rawArtifacts = body.artifacts;
        const artifacts = Array.isArray(rawArtifacts)
          ? (rawArtifacts as PipelineArtifactInput[])
          : undefined;
        const statusRaw = optionalString(body, "status");
        if (
          statusRaw !== undefined &&
          statusRaw !== "completed" &&
          statusRaw !== "failed"
        ) {
          throw badRequest('"status" must be completed or failed');
        }
        const input: AdvanceRunInput = {
          stageIndex: optionalNumber(body, "stageIndex"),
          nextStageIndex: optionalNumber(body, "nextStageIndex"),
          output: optionalString(body, "output") ?? optionalString(body, "result"),
          result: optionalString(body, "result"),
          status: statusRaw as "completed" | "failed" | undefined,
          error: optionalString(body, "error"),
          artifacts,
          outputKind: optionalString(body, "outputKind"),
          approve:
            optionalBoolean(body, "approve") ?? (sub === "approve" ? true : undefined),
        };
        let run;
        if (sub === "complete" && input.stageIndex !== undefined) {
          const {
            nextStageIndex: _ignoredNext,
            approve: _ignoredApprove,
            ...completeInput
          } = input;
          void _ignoredNext;
          void _ignoredApprove;
          run = ctx.pipelines.completeStage(id, input.stageIndex, completeInput);
        } else {
          run = ctx.pipelines.advanceRun(id, input);
        }
        return json({ ...run, run });
      }
      if (sub === "cancel" && method === "POST") {
        const body = await readJsonBody(req);
        const run = ctx.pipelines.cancelRun(id, optionalString(body, "reason"));
        return json({ ...run, run });
      }
      if (sub === "artifacts" && method === "POST") {
        const body = await readJsonBody(req);
        const existing = ctx.pipelines.getRun(id);
        const stageIndex =
          optionalNumber(body, "stageIndex") ?? existing.currentStageIndex;
        const result = ctx.pipelines.addArtifact(id, stageIndex, {
          kind: optionalString(body, "kind"),
          content: optionalString(body, "content") ?? "",
          data: pickOptionalJsonValue(body, ["data"]),
        });
        return json({ ...result.run, run: result.run, artifact: result.artifact });
      }
      break;
    }

    case "handoffs": {
      if (id === undefined) {
        if (method === "GET") {
          return json({
            handoffs: ctx.repo.listHandoffs({
              threadId: url.searchParams.get("threadId") ?? undefined,
              sourceThreadId:
                url.searchParams.get("sourceThreadId") ?? undefined,
              targetThreadId:
                url.searchParams.get("targetThreadId") ?? undefined,
              mode: parseHandoffMode(
                url.searchParams.get("mode") ?? undefined,
              ),
            }),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const sourceThreadId = requirePickString(
            body,
            ["sourceThreadId", "threadId", "fromThreadId"],
            "sourceThreadId",
          );
          const agentRaw = requirePickString(
            body,
            [
            "agent",
            "agentHandle",
            "toAgent",
            "handle",
            "alias",
            "to",
            "target",
            "targetAgent",
          ],
            "agent",
          );
          const result = ctx.orchestrator.handoff(sourceThreadId, {
            agentHandle: agentRaw,
            mode: parseHandoffMode(optionalString(body, "mode")),
            message:
              optionalString(body, "message") ?? optionalString(body, "content"),
            messageId: optionalString(body, "messageId"),
            includeContext: optionalBoolean(body, "includeContext"),
            includeDiff:
              optionalBoolean(body, "includeDiff") ??
              optionalBoolean(body, "attachDiff"),
            context: pickOptionalObject(body, ["context"]),
            diff: pickOptionalObject(body, ["diff"]),
            toThreadId: optionalString(body, "toThreadId"),
            title: optionalString(body, "title"),
          });
          return json(result);
        }
        break;
      }
      if (sub === undefined && method === "GET") {
        const handoff = ctx.repo.getHandoff(id);
        if (!handoff) throw notFound(`Handoff ${id} not found`);
        return json(handoff);
      }
      break;
    }

    case "tasks": {
      if (id === undefined) {
        if (method === "GET") {
          const stats = ctx.scheduler.stats();
          return json({
            ...stats,
            stats,
            tasks: ctx.scheduler.listTasks(),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const threadId = requirePickString(
            body,
            ["threadId", "parentThreadId"],
            "threadId",
          );
          const thread = ctx.repo.getThread(threadId);
          if (!thread) throw notFound(`Thread ${threadId} not found`);
          const prompt = requirePickString(
            body,
            ["prompt", "instruction", "task", "message"],
            "prompt",
          );
          const task = ctx.scheduler.submit({
            threadId,
            agentHandle: thread.agentHandle,
            prompt,
            execute: optionalBoolean(body, "execute") ?? true,
          });
          return json(task, 201);
        }
        break;
      }
      if (sub === undefined && method === "GET") {
        const thread = ctx.repo.getThread(id);
        if (!thread) throw notFound(`Thread ${id} not found`);
        const task = ctx.scheduler.getTask(id);
        if (!task) throw notFound(`Task for thread ${id} not found`);
        return json(task);
      }
      break;
    }

    default:
      break;
  }

  throw notFound(`Route not found: ${method} ${url.pathname}`);
}

async function handleResolveApproval(
  req: Request,
  approvalId: string,
  ctx: DaemonContext,
): Promise<Response> {
  const body = await readJsonBody(req);
  const decision = requiredString(body, "decision");
  const allowed = [
    "approved",
    "denied",
    "approve_once",
    "deny",
    "always_allow",
  ];
  if (!allowed.includes(decision)) {
    throw badRequest(
      '"decision" must be one of: approved, denied, approve_once, deny, always_allow',
    );
  }
  const approval = ctx.gatekeeper.resolveApproval(approvalId, {
    decision: decision as ResolveDecision,
    note: optionalNullableString(body, "note") ?? null,
    pattern: optionalNullableString(body, "pattern") ?? null,
  });
  return json(approval);
}

export function createDaemon(config: DaemonConfig): Daemon {
  const db = openDatabase(config.dbPath);
  const repo = new Repository(db);
  const bus = new EventBus();
  const registry = new AgentRegistry(repo, {
    configPath: config.agentsConfigPath,
  });
  const worktrees = new WorktreeManager(repo, bus, {
    relayHome: config.relayHome,
  });
  const checkpoints = new CheckpointService(repo, {
    relayHome: config.relayHome,
  });
  const gatekeeper = new Gatekeeper(repo, bus);
  const orchestrator = new OrchestratorService(repo, bus, worktrees);
  let mcpBaseUrl: string | null = null;
  const runner = new AgentRunner(repo, bus, {
    orchestrator,
    mcpEndpoint: () => (mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null),
  });
  const scheduler = new TaskScheduler(repo, bus, runner, orchestrator);
  const pipelines = new PipelineService(
    repo,
    bus,
    orchestrator,
    worktrees,
    scheduler,
  );
  const mcp = new OrchestratorMcpServer({
    repo,
    orchestrator,
    scheduler,
    pipelines,
    worktrees,
  });
  const ctx: DaemonContext = {
    config,
    repo,
    bus,
    registry,
    runner,
    worktrees,
    checkpoints,
    gatekeeper,
    orchestrator,
    scheduler,
    pipelines,
    mcp,
    startedAt: Date.now(),
  };

  const server = Bun.serve<WsData>({
    hostname: config.host,
    port: config.port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      const corsHeaders: Record<string, string> = {
        "access-control-allow-origin": origin ?? "*",
        "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers":
          "content-type,authorization,x-relay-thread-id,x-relay-agent-handle,mcp-session-id",
        vary: "Origin",
      };

      if (url.pathname === "/ws") {
        const since = parseSince(url.searchParams.get("since"));
        if (srv.upgrade(req, { data: { since, unsubscribe: null } })) {
          return undefined;
        }
        return json({ error: "WebSocket upgrade failed" }, 400, corsHeaders);
      }

      if (
        url.pathname === "/mcp" ||
        url.pathname === "/api/mcp" ||
        url.pathname === "/api/orchestrator/mcp"
      ) {
        let mcpResponse: Response;
        try {
          mcpResponse = await mcp.handle(req, url);
        } catch (error) {
          mcpResponse = apiErrorResponse(error);
        }
        for (const [key, value] of Object.entries(corsHeaders)) {
          mcpResponse.headers.set(key, value);
        }
        return mcpResponse;
      }

      let response: Response;
      try {

        const parts = url.pathname.split("/").filter(Boolean);
        if (
          req.method.toUpperCase() === "POST" &&
          parts.length === 4 &&
          parts[0] === "api" &&
          parts[1] === "approvals" &&
          parts[3] === "resolve"
        ) {
          response = await handleResolveApproval(
            req,
            decodeURIComponent(parts[2]),
            ctx,
          );
        } else {
          response = await handleRequest(req, url, ctx);
        }
      } catch (error) {
        response = apiErrorResponse(error);
      }
      for (const [key, value] of Object.entries(corsHeaders)) {
        response.headers.set(key, value);
      }
      return response;
    },
    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        const { since } = ws.data;
        for (const event of bus.replaySince(since)) {
          ws.send(JSON.stringify(event));
        }
        ws.data.unsubscribe = bus.subscribe((event: RelayEvent) => {
          try {
            ws.send(JSON.stringify(event));
          } catch {

          }
        });
      },
      message(ws: ServerWebSocket<WsData>, raw: string | Buffer) {
        let message: unknown;
        try {
          const text = typeof raw === "string" ? raw : raw.toString("utf8");
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (typeof message !== "object" || message === null) return;
        const m = message as Record<string, unknown>;
        if (m.type === "ping") {
          ws.send(
            JSON.stringify({
              type: "pong",
              sessionId: bus.sessionId,
              lastEventSequence: bus.lastSequence,
            }),
          );
          return;
        }
        if (m.type === "resync") {
          const since =
            typeof m.since === "number" && Number.isInteger(m.since) && m.since >= 0
              ? m.since
              : 0;
          for (const event of bus.replaySince(since)) {
            ws.send(JSON.stringify(event));
          }
        }
      },
      close(ws: ServerWebSocket<WsData>) {
        if (ws.data.unsubscribe) {
          ws.data.unsubscribe();
          ws.data.unsubscribe = null;
        }
      },
    },
  });

  const advertisedHost =
    config.host === "0.0.0.0" || config.host === "::"
      ? "127.0.0.1"
      : config.host;
  mcpBaseUrl = `http://${advertisedHost}:${server.port}`;

  return {
    config,
    server,
    repo,
    bus,
    registry,
    runner,
    worktrees,
    checkpoints,
    gatekeeper,
    orchestrator,
    orchestratorService: orchestrator,
    scheduler,
    taskScheduler: scheduler,
    pipelines,
    pipelineService: pipelines,
    mcp,
    mcpServer: mcp,
    get url() {
      return `http://${config.host}:${server.port}`;
    },
    get wsUrl() {
      return `ws://${config.host}:${server.port}/ws`;
    },
    stop() {
      server.stop(true);
      try {
        db.close();
      } catch {

      }
    },
  };
}
