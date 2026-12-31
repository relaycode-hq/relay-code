import {
  ORCHESTRATOR_MESSAGE_KINDS,
  ValidationError,
  type JsonObject,
  type JsonValue,
  type OrchestratorMessageKind,
  type PermissionMode,
  type InteractionMode,
} from "@relay/shared";
import { badRequest, HttpError } from "./errors";
import type { OrchestratorService } from "./orchestrator";
import type {
  AdvanceRunInput,
  PipelineArtifactInput,
  PipelineService,
} from "./pipeline-service";
import type { Repository } from "./repository";
import type { TaskScheduler } from "./scheduler";
import type { WorktreeManager } from "./worktree-manager";

export const MCP_SERVER_NAME = "relay-orchestrator";
export const MCP_SERVER_VERSION = "0.1.0";
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export const ORCHESTRATOR_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_agents",
    description:
      "List available @alias agents in the Relay registry that can be delegated to.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Current thread context id" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "list_peers",
    description:
      "List available @alias peers other than the calling agent for delegation.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Current thread context id" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "delegate_task",
    description:
      "Delegate a sub-task to another @alias agent, creating a linked child thread.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Target @alias agent handle" },
        agentHandle: { type: "string" },
        handle: { type: "string" },
        instruction: { type: "string", description: "Sub-task instruction" },
        prompt: { type: "string" },
        task: { type: "string" },
        title: { type: "string" },
        context: { type: "object" },
        artifacts: {},
        permissionMode: { type: "string" },
        interactionMode: { type: "string" },
        execute: { type: "boolean" },
        parentThreadId: { type: "string" },
        threadId: { type: "string" },
        toolCallId: { type: "string" },
      },
      required: ["agent", "instruction"],
      additionalProperties: true,
    },
  },
  {
    name: "get_thread_diff",
    description:
      "Inspect the Git diff and changed file list for a thread (or its subtree).",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        scope: { type: "string", enum: ["all", "staged", "unstaged"] },
        includeChildren: { type: "boolean" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "inspect_diff",
    description:
      "Inspect the Git diff, patch and changed files for a thread or its subtree.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        scope: { type: "string", enum: ["all", "staged", "unstaged"] },
        includeChildren: { type: "boolean" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "send_message",
    description:
      "Exchange a structured message with another thread or @alias agent.",
    inputSchema: {
      type: "object",
      properties: {
        toThreadId: { type: "string" },
        targetThreadId: { type: "string" },
        toAgent: { type: "string" },
        agent: { type: "string" },
        handle: { type: "string" },
        kind: { type: "string" },
        content: { type: "string" },
        message: { type: "string" },
        payload: { type: "object" },
        includeContext: { type: "boolean" },
        includeDiff: { type: "boolean" },
        context: { type: "object" },
        fromThreadId: { type: "string" },
        threadId: { type: "string" },
      },
      required: ["content"],
      additionalProperties: true,
    },
  },
  {
    name: "get_thread_context",
    description:
      "Get the current thread context, parent chain, children, messages, approvals and diff.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "handoff",
    description:
      "Switch the active @alias mid-thread or send a message and diff to another agent.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        agent: { type: "string" },
        agentHandle: { type: "string" },
        toAgent: { type: "string" },
        mode: { type: "string", enum: ["switch", "send"] },
        message: { type: "string" },
        includeContext: { type: "boolean" },
        includeDiff: { type: "boolean" },
        context: { type: "object" },
        diff: { type: "object" },
        toThreadId: { type: "string" },
        messageId: { type: "string" },
        title: { type: "string" },
      },
      required: ["agent"],
      additionalProperties: true,
    },
  },
  {
    name: "get_thread_rollup",
    description:
      "Get rolled up progress, approvals and diffs across a thread subtree.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "get_thread_tree",
    description:
      "Get the parent/child thread tree with rolled up progress, approvals and diffs.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "complete_stage",
    description:
      "Complete or advance the current pipeline stage for a pipeline thread or run.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        runId: { type: "string" },
        stageIndex: { type: "number" },
        status: { type: "string", enum: ["completed", "failed"] },
        output: { type: "string" },
        result: { type: "string" },
        error: { type: "string" },
        artifacts: { type: "array" },
        outputKind: { type: "string" },
        advance: { type: "boolean" },
        nextStageIndex: { type: "number" },
        approve: { type: "boolean" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "report_artifact",
    description:
      "Attach a structured artifact (plan, review notes, files, diff) to a pipeline run stage.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        runId: { type: "string" },
        stageIndex: { type: "number" },
        kind: { type: "string" },
        content: { type: "string" },
        data: {},
      },
      required: ["kind"],
      additionalProperties: true,
    },
  },
];

export interface McpDependencies {
  repo: Repository;
  orchestrator: OrchestratorService;
  scheduler: TaskScheduler;
  pipelines: PipelineService;
  worktrees: WorktreeManager;
}

interface McpRequestContext {
  threadId: string | null;
  agentHandle: string | null;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function mcpJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function pickString(
  args: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function pickBoolean(
  args: Record<string, unknown>,
  keys: string[],
): boolean | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function pickNumber(
  args: Record<string, unknown>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function pickJsonValue(
  args: Record<string, unknown>,
  keys: string[],
): JsonValue | undefined {
  for (const key of keys) {
    if (args[key] !== undefined) return args[key] as JsonValue;
  }
  return undefined;
}

function pickObject(
  args: Record<string, unknown>,
  keys: string[],
): JsonObject | undefined {
  for (const key of keys) {
    const value = args[key];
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

function extractContext(
  req: Request,
  url: URL,
  args: Record<string, unknown>,
): McpRequestContext {
  const threadId =
    pickString(args, ["threadId", "currentThreadId"]) ??
    url.searchParams.get("threadId") ??
    url.searchParams.get("thread") ??
    req.headers.get("x-relay-thread-id") ??
    null;
  const agentHandle =
    args.agentHandle !== undefined && typeof args.agentHandle === "string"
      ? args.agentHandle
      : url.searchParams.get("agentHandle") ??
        url.searchParams.get("agent") ??
        req.headers.get("x-relay-agent-handle") ??
        null;
  return { threadId, agentHandle };
}

function toolSuccess(result: unknown): Record<string, unknown> {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(result),
      },
    ],
    structuredContent: result,
    isError: false,
  };
}

function toolFailure(error: unknown): Record<string, unknown> {
  const message =
    error instanceof HttpError || error instanceof ValidationError
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error);
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { error: message },
    isError: true,
  };
}

export class OrchestratorMcpServer {
  constructor(private readonly deps: McpDependencies) {}

  handle(req: Request, url: URL): Promise<Response> {
    return this.handleRequest(req, url);
  }

  private async handleRequest(req: Request, url: URL): Promise<Response> {
    const method = req.method.toUpperCase();
    if (method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    if (method === "GET") {
      return mcpJson({
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
        protocolVersion: MCP_PROTOCOL_VERSION,
        transport: "http-json-rpc",
        endpoint: "/mcp",
        tools: ORCHESTRATOR_MCP_TOOLS.map((tool) => tool.name),
      });
    }
    if (method !== "POST") {
      return mcpJson({ error: "Method not allowed" }, 405);
    }
    let parsed: unknown;
    try {
      const text = await req.text();
      parsed = JSON.parse(text);
    } catch {
      return mcpJson({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    const baseContext = extractContext(req, url, {});
    if (Array.isArray(parsed)) {
      const responses: unknown[] = [];
      for (const item of parsed) {
        const response = await this.processMessage(item, baseContext);
        if (response !== null) responses.push(response);
      }
      if (responses.length === 0) return new Response(null, { status: 202 });
      return mcpJson(responses);
    }
    const response = await this.processMessage(parsed, baseContext);
    if (response === null) return new Response(null, { status: 202 });
    return mcpJson(response);
  }

  private async processMessage(
    raw: unknown,
    baseContext: McpRequestContext,
  ): Promise<Record<string, unknown> | null> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const message = raw as JsonRpcRequest;
    if (typeof message.method !== "string" || message.method.length === 0) {
      return {
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const hasId = message.id !== undefined && message.id !== null;
    const params = message.params ?? {};
    if (message.method === "notifications/initialized") return null;
    if (message.method === "notifications/cancelled") return null;
    let result: unknown;
    try {
      result = await this.dispatch(message.method, params, baseContext);
    } catch (error) {
      if (!hasId) return null;
      const code =
        error instanceof HttpError && error.status === 404 ? -32601 : -32603;
      return {
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id: message.id ?? null,
      result,
    };
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    baseContext: McpRequestContext,
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION;
        return {
          protocolVersion: requested,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
          instructions:
            "Use the Relay orchestrator tools to list peers, delegate work, inspect thread diffs, and exchange structured messages.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: ORCHESTRATOR_MCP_TOOLS };
      case "resources/list":
        return { resources: [] };
      case "prompts/list":
        return { prompts: [] };
      case "shutdown":
        return {};
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        if (name.length === 0) {
          return {
            content: [{ type: "text", text: "Tool name is required" }],
            isError: true,
          };
        }
        const rawArgs =
          typeof params.arguments === "object" &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const result = await this.callTool(name, rawArgs, baseContext);
          return toolSuccess(result);
        } catch (error) {
          return toolFailure(error);
        }
      }
      default:
        throw new HttpError(404, `Method not found: ${method}`);
    }
  }

  private resolveThreadId(
    args: Record<string, unknown>,
    context: McpRequestContext,
    keys: string[] = ["threadId", "parentThreadId", "fromThreadId"],
  ): string {
    const found = pickString(args, keys) ?? context.threadId;
    if (!found) {
      throw badRequest("A threadId context is required for this tool");
    }
    return found;
  }

  private async callTool(
    rawName: string,
    args: Record<string, unknown>,
    context: McpRequestContext,
  ): Promise<unknown> {
    const name = rawName.trim();
    if (
      name === "list_agents" ||
      name === "list_peers" ||
      name === "list_available_agents" ||
      name === "available_agents" ||
      name === "peers" ||
      name === "agents"
    ) {
      const threadId =
        pickString(args, ["threadId"]) ?? context.threadId ?? undefined;
      const result = this.deps.orchestrator.listPeers(threadId);
      return { ...result, count: result.agents.length };
    }
    if (
      name === "delegate_task" ||
      name === "delegate" ||
      name === "spawn_agent" ||
      name === "delegate_subtask"
    ) {
      const parentThreadId = this.resolveThreadId(args, context, [
        "parentThreadId",
        "threadId",
      ]);
      const agentRaw = pickString(args, [
        "agent",
        "agentHandle",
        "handle",
        "target",
        "targetAgent",
        "toAgent",
        "to",
      ]);
      if (!agentRaw) throw badRequest("An agent handle is required");
      const instruction = pickString(args, [
        "instruction",
        "prompt",
        "task",
        "message",
        "content",
      ]);
      if (!instruction) throw badRequest("An instruction is required");
      const contextValue = pickJsonValue(args, ["context"]);
      const artifacts = pickJsonValue(args, ["artifacts"]);
      const permissionMode = pickString(args, ["permissionMode"]) as
        | PermissionMode
        | undefined;
      const interactionMode = pickString(args, ["interactionMode"]) as
        | InteractionMode
        | undefined;
      const execute = pickBoolean(args, ["execute", "run", "autoRun"]);
      const result = this.deps.scheduler.delegate({
        parentThreadId,
        agentHandle: agentRaw,
        instruction,
        title: pickString(args, ["title"]),
        spawnedByToolCallId:
          pickString(args, ["toolCallId", "tool_call_id"]) ?? null,
        permissionMode,
        interactionMode,
        context: contextValue,
        artifacts,
        execute,
      });
      return {
        thread: result.thread,
        threadId: result.thread.id,
        childThreadId: result.thread.id,
        parentThreadId: result.parentThreadId,
        agentHandle: result.handle,
        handle: result.handle,
        instruction: result.instruction,
        prompt: result.prompt,
        title: result.title,
        depth: result.depth,
        permissionMode: result.permissionMode,
        interactionMode: result.interactionMode,
        task: result.task,
        scheduled: result.scheduled,
        queued: result.queued,
      };
    }
    if (
      name === "get_thread_diff" ||
      name === "inspect_thread_diff" ||
      name === "inspect_diff" ||
      name === "inspect_diffs" ||
      name === "get_diff" ||
      name === "thread_diff"
    ) {
      const threadId = this.resolveThreadId(args, context, ["threadId"]);
      const scopeRaw = pickString(args, ["scope"]) ?? "all";
      if (scopeRaw !== "all" && scopeRaw !== "staged" && scopeRaw !== "unstaged") {
        throw badRequest('"scope" must be all, staged, or unstaged');
      }
      const includeChildren = pickBoolean(args, [
        "includeChildren",
        "includeDescendants",
        "recursive",
        "rollup",
      ]);
      return this.deps.orchestrator.inspectDiff(
        threadId,
        scopeRaw,
        includeChildren ?? false,
      );
    }
    if (
      name === "send_message" ||
      name === "exchange_message" ||
      name === "exchange_messages" ||
      name === "send_structured_message"
    ) {
      const fromThreadId =
        pickString(args, ["fromThreadId", "sourceThreadId"]) ??
        context.threadId ??
        null;
      let toThreadId =
        pickString(args, ["toThreadId", "targetThreadId"]) ?? null;
      const explicitThread = pickString(args, ["threadId"]);
      if (!toThreadId && explicitThread && explicitThread !== fromThreadId) {
        toThreadId = explicitThread;
      }
      const toAgent = pickString(args, [
        "toAgent",
        "agent",
        "agentHandle",
        "handle",
        "target",
      ]);
      const content = pickString(args, ["content", "message", "text"]);
      if (!content) throw badRequest("Message content is required");
      if (!toThreadId && !toAgent) {
        throw badRequest("Either toThreadId or toAgent is required");
      }
      const kindRaw = pickString(args, ["kind"]);
      if (
        kindRaw !== undefined &&
        !(ORCHESTRATOR_MESSAGE_KINDS as readonly string[]).includes(kindRaw)
      ) {
        throw badRequest(
          `"kind" must be one of: ${ORCHESTRATOR_MESSAGE_KINDS.join(", ")}`,
        );
      }
      const result = this.deps.orchestrator.sendMessage({
        fromThreadId,
        toThreadId,
        toAgent,
        kind: kindRaw as OrchestratorMessageKind | undefined,
        content,
        payload: pickObject(args, ["payload"]),
        includeContext: pickBoolean(args, ["includeContext"]),
        includeDiff: pickBoolean(args, ["includeDiff", "attachDiff"]),
        context: pickObject(args, ["context"]),
      });
      return {
        message: result.message,
        orchestratorMessage: result.message,
        threadMessage: result.threadMessage,
        thread: result.thread,
        threadId: result.thread.id,
        toThreadId: result.thread.id,
        fromThreadId: result.message.fromThreadId,
      };
    }
    if (
      name === "get_thread_context" ||
      name === "thread_context" ||
      name === "get_context"
    ) {
      const threadId = this.resolveThreadId(args, context, ["threadId"]);
      const threadContext = this.deps.orchestrator.getContext(threadId);
      const tree = this.deps.orchestrator.getThreadTree(threadId);
      return {
        ...threadContext,
        threadId: threadContext.thread.id,
        tree,
      };
    }
    if (
      name === "handoff" ||
      name === "handoff_thread" ||
      name === "switch_agent" ||
      name === "send_to_agent"
    ) {
      const threadId = this.resolveThreadId(args, context, [
        "threadId",
        "sourceThreadId",
      ]);
      const agentRaw = pickString(args, [
        "agent",
        "agentHandle",
        "toAgent",
        "handle",
        "target",
        "targetAgent",
        "to",
      ]);
      if (!agentRaw) throw badRequest("A target agent is required");
      const modeRaw = pickString(args, ["mode"]);
      let mode: "switch" | "send" | undefined;
      if (modeRaw !== undefined) {
        if (modeRaw !== "switch" && modeRaw !== "send") {
          throw badRequest('"mode" must be switch or send');
        }
        mode = modeRaw;
      } else if (name === "switch_agent") {
        mode = "switch";
      } else if (name === "send_to_agent") {
        mode = "send";
      }
      const result = this.deps.orchestrator.handoff(threadId, {
        agentHandle: agentRaw,
        mode,
        message: pickString(args, ["message", "content"]),
        messageId: pickString(args, ["messageId"]),
        includeContext: pickBoolean(args, ["includeContext"]),
        includeDiff: pickBoolean(args, ["includeDiff", "attachDiff"]),
        context: pickObject(args, ["context"]),
        diff: pickObject(args, ["diff"]),
        toThreadId: pickString(args, ["toThreadId"]),
        title: pickString(args, ["title"]),
      });
      return {
        handoff: result.handoff,
        thread: result.thread,
        targetThread: result.targetThread,
        sourceThread: result.sourceThread,
        message: result.message,
        context: result.context,
        diff: result.diff,
      };
    }
    if (
      name === "get_thread_tree" ||
      name === "thread_tree" ||
      name === "get_thread_rollup" ||
      name === "thread_rollup" ||
      name === "rollup"
    ) {
      const threadId = this.resolveThreadId(args, context, ["threadId"]);
      const tree = this.deps.orchestrator.getThreadTree(threadId);
      const rollup = this.deps.orchestrator.getThreadRollup(threadId);
      return { threadId, tree, rollup };
    }
    if (name === "complete_stage" || name === "advance_pipeline") {
      const runIdRaw = pickString(args, ["runId", "pipelineRunId"]);
      const threadId =
        pickString(args, ["threadId"]) ?? context.threadId ?? null;
      const statusRaw = pickString(args, ["status"]);
      const status =
        statusRaw === "failed"
          ? "failed"
          : statusRaw === "completed"
            ? "completed"
            : undefined;
      if (statusRaw !== undefined && status === undefined) {
        throw badRequest('"status" must be completed or failed');
      }
      const rawArtifacts = args.artifacts;
      const artifacts = Array.isArray(rawArtifacts)
        ? (rawArtifacts as PipelineArtifactInput[])
        : undefined;
      const input: AdvanceRunInput = {
        output: pickString(args, ["output"]),
        result: pickString(args, ["result"]),
        status,
        error: pickString(args, ["error"]),
        artifacts,
        outputKind: pickString(args, ["outputKind"]),
        nextStageIndex: pickNumber(args, ["nextStageIndex", "stageIndex"]),
        approve: pickBoolean(args, ["approve"]),
      };
      const advance = pickBoolean(args, ["advance"]);
      let run;
      if (runIdRaw) {
        if (advance || name === "advance_pipeline") {
          run = this.deps.pipelines.advanceRun(runIdRaw, input);
        } else {
          const existing = this.deps.pipelines.getRun(runIdRaw);
          const index =
            pickNumber(args, ["stageIndex"]) ?? existing.currentStageIndex;
          const {
            nextStageIndex: _ignoredNext,
            approve: _ignoredApprove,
            ...completeInput
          } = input;
          void _ignoredNext;
          void _ignoredApprove;
          run = this.deps.pipelines.completeStage(runIdRaw, index, completeInput);
        }
      } else if (threadId) {
        const found = this.deps.pipelines.findRunByThread(threadId);
        if (!found) {
          throw badRequest(`Thread ${threadId} is not part of a pipeline run`);
        }
        if (advance || name === "advance_pipeline") {
          run = this.deps.pipelines.advanceRun(found.run.id, {
            ...input,
            stageIndex: pickNumber(args, ["stageIndex"]) ?? found.stageIndex,
          });
        } else {
          run = this.deps.pipelines.completeStage(found.run.id, found.stageIndex, input);
        }
      } else {
        throw badRequest("runId or threadId is required");
      }
      return { ...run, run, pipelineRun: run };
    }
    if (
      name === "report_artifact" ||
      name === "add_artifact" ||
      name === "submit_artifact"
    ) {
      const runIdRaw = pickString(args, ["runId", "pipelineRunId"]);
      const threadId =
        pickString(args, ["threadId"]) ?? context.threadId ?? null;
      let runId = runIdRaw;
      let stageIndex = pickNumber(args, ["stageIndex"]);
      if (!runId) {
        if (!threadId) {
          throw badRequest("runId or threadId is required");
        }
        const found = this.deps.pipelines.findRunByThread(threadId);
        if (!found) {
          throw badRequest(`Thread ${threadId} is not part of a pipeline run`);
        }
        runId = found.run.id;
        stageIndex = stageIndex ?? found.stageIndex;
      }
      if (!runId) throw badRequest("runId is required");
      const existing = this.deps.pipelines.getRun(runId);
      const index = stageIndex ?? existing.currentStageIndex;
      const kind = pickString(args, ["kind"]) ?? "notes";
      const result = this.deps.pipelines.addArtifact(runId, index, {
        kind,
        content: pickString(args, ["content"]) ?? "",
        data: pickJsonValue(args, ["data"]),
      });
      return { ...result.run, run: result.run, artifact: result.artifact };
    }
    throw badRequest(`Unknown orchestrator tool: ${rawName}`);
  }
}
