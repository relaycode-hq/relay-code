import type {
  AgentHandle,
  AgentStatus,
  JsonObject,
  RelayEventPayloads,
  RelayEventType,
  Thread,
  ThreadId,
} from "@relay/shared";
import { createAdapter, type CreateAdapterOptions } from "./adapters/factory";
import type { AdapterExit } from "./adapters/types";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import { nowIso } from "./ids";
import type { OrchestratorService } from "./orchestrator";
import { normalizeHandle } from "./registry";
import type { Repository } from "./repository";

export interface RunAgentInput extends CreateAdapterOptions {
  agentHandle: AgentHandle | string;
  threadId: ThreadId;
  prompt: string;
  cwd?: string;
  env?: Record<string, string>;
}

export interface AgentRunnerOptions {
  orchestrator?: OrchestratorService;
  mcpEndpoint?: string | (() => string | null);
}

function resolveEndpoint(
  source: string | (() => string | null) | undefined,
): string | null {
  if (!source) return null;
  const raw = typeof source === "function" ? source() : source;
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class AgentRunner {
  private readonly orchestrator?: OrchestratorService;
  private readonly mcpEndpoint?: string | (() => string | null);

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    options: AgentRunnerOptions = {},
  ) {
    this.orchestrator = options.orchestrator;
    this.mcpEndpoint = options.mcpEndpoint;
  }

  async run(input: RunAgentInput): Promise<AdapterExit> {
    const handle = normalizeHandle(input.agentHandle);
    const agent = this.repo.getAgent(handle);
    if (!agent) throw notFound(`Agent ${handle} not found`);
    if (!agent.command) {
      throw badRequest(`Agent ${handle} has no command configured`);
    }
    const thread = this.repo.getThread(input.threadId);
    if (!thread) throw notFound(`Thread ${input.threadId} not found`);

    this.setStatus(handle, "running");

    const adapter = createAdapter(agent.adapterType, { mode: input.mode });
    let exit: AdapterExit;
    try {
      const env = this.buildEnvironment(input, thread, handle);
      const session = adapter.spawn(
        {
          threadId: thread.id,
          agent,
          prompt: input.prompt,
          cwd: input.cwd,
          env,
        },
        (type, payload) => {
          this.persist(type, payload);
          this.bus.publish(type, payload);
        },
      );
      exit = await session.exit;
    } catch (error) {
      this.setStatus(handle, "error");
      throw error;
    }

    this.setStatus(handle, exit.code === 0 ? "idle" : "error");
    return exit;
  }

  buildEnvironment(
    input: RunAgentInput,
    thread: Thread,
    handle: AgentHandle,
  ): Record<string, string> {
    const base = { ...(input.env ?? {}) };
    const baseEndpoint = resolveEndpoint(this.mcpEndpoint);
    let context: JsonObject;
    try {
      context = this.orchestrator
        ? this.orchestrator.getContextJson(thread.id)
        : this.buildFallbackContext(thread);
    } catch {
      context = this.buildFallbackContext(thread);
    }
    const threadId = typeof context.thread === "object" && context.thread !== null
      ? (context.thread as Record<string, unknown>).id ?? thread.id
      : thread.id;
    const parentThreadId = thread.parentThreadId ?? "";
    const rootThreadId =
      typeof context.rootThreadId === "string"
        ? context.rootThreadId
        : thread.parentThreadId
          ? this.resolveRootThreadId(thread.id)
          : thread.id;
    const endpoint = baseEndpoint
      ? `${baseEndpoint}${baseEndpoint.includes("?") ? "&" : "?"}threadId=${encodeURIComponent(
          String(threadId),
        )}&agentHandle=${encodeURIComponent(handle)}`
      : null;
    const contextWithRuntime: JsonObject = {
      ...context,
      threadId: String(threadId),
      agentHandle: handle,
      parentThreadId: thread.parentThreadId,
      rootThreadId,
      workspaceId: thread.workspaceId,
      permissionMode: thread.permissionMode,
      interactionMode: thread.interactionMode,
      mcpEndpoint: endpoint,
    };
    const serializedContext = JSON.stringify(contextWithRuntime);
    const env: Record<string, string> = {
      ...base,
      RELAY_THREAD_ID: thread.id,
      RELAY_AGENT_HANDLE: handle,
      RELAY_PARENT_THREAD_ID: parentThreadId,
      RELAY_ROOT_THREAD_ID: rootThreadId,
      RELAY_WORKSPACE_ID: thread.workspaceId,
      RELAY_PERMISSION_MODE: thread.permissionMode,
      RELAY_INTERACTION_MODE: thread.interactionMode,
      RELAY_THREAD_CONTEXT: serializedContext,
      RELAY_THREAD_CONTEXT_JSON: serializedContext,
      RELAY_ORCHESTRATOR_CONTEXT: serializedContext,
    };
    if (baseEndpoint) {
      const serverConfig = {
        name: "relay-orchestrator",
        transport: "http",
        url: baseEndpoint,
        threadId: String(threadId),
        agentHandle: handle,
      };
      const resolvedEndpoint = endpoint ?? baseEndpoint;
      env.RELAY_MCP_SERVER = "relay-orchestrator";
      env.RELAY_MCP_URL = resolvedEndpoint;
      env.RELAY_MCP_ENDPOINT = resolvedEndpoint;
      env.RELAY_MCP_SERVER_URL = resolvedEndpoint;
      env.RELAY_ORCHESTRATOR_MCP_URL = resolvedEndpoint;
      env.RELAY_ORCHESTRATOR_MCP_ENDPOINT = resolvedEndpoint;
      env.RELAY_ORCHESTRATOR_MCP_SERVER_URL = resolvedEndpoint;
      env.RELAY_ORCHESTRATOR_URL = baseEndpoint;
      env.RELAY_MCP_SERVERS = JSON.stringify({ relay: serverConfig });
      env.RELAY_MCP_CONFIG = JSON.stringify({ mcpServers: { relay: serverConfig } });
      env.RELAY_ORCHESTRATOR = JSON.stringify(serverConfig);
      env.RELAY_ORCHESTRATOR_MCP_CONFIG = JSON.stringify(serverConfig);
    }
    return env;
  }

  private resolveRootThreadId(threadId: ThreadId): ThreadId {
    let current = this.repo.getThread(threadId);
    const seen = new Set<string>();
    while (current && current.parentThreadId) {
      if (seen.has(current.id)) break;
      seen.add(current.id);
      const parent = this.repo.getThread(current.parentThreadId);
      if (!parent) break;
      current = parent;
    }
    return current?.id ?? threadId;
  }

  private buildFallbackContext(thread: Thread): JsonObject {
    const children = this.repo.listThreads({ parentThreadId: thread.id });
    const rootThreadId = thread.parentThreadId
      ? this.resolveRootThreadId(thread.id)
      : thread.id;
    return {
      thread,
      threadId: thread.id,
      rootThreadId,
      parentThreadId: thread.parentThreadId,
      workspaceId: thread.workspaceId,
      agentHandle: thread.agentHandle,
      children,
      messages: this.repo.listMessages(thread.id).slice(-100),
      pendingApprovals: this.repo.listApprovals({
        threadId: thread.id,
        status: "pending",
      }),
      diff: null,
      worktreePath: this.repo.getThreadWorktree(thread.id)?.path ?? null,
      branch: this.repo.getThreadWorktree(thread.id)?.branch ?? null,
    } as unknown as JsonObject;
  }

  private setStatus(handle: AgentHandle, status: AgentStatus): void {
    const now = nowIso();
    this.repo.updateAgent(handle, { status, lastSeenAt: now });
    this.bus.publish("agent.status.changed", {
      handle,
      status,
      lastSeenAt: now,
    });
  }

  private persist<T extends RelayEventType>(
    type: T,
    payload: RelayEventPayloads[T],
  ): void {
    switch (type) {
      case "message.completed": {
        const { message } = payload as RelayEventPayloads["message.completed"];
        if (!this.repo.getMessage(message.id)) {
          this.repo.createMessage({
            id: message.id,
            threadId: message.threadId,
            role: message.role,
            content: message.content,
            toolCallId: message.toolCallId,
          });
        }
        return;
      }
      case "tool_call.started":
      case "tool_call.completed": {
        const { toolCall } = payload as
          | RelayEventPayloads["tool_call.started"]
          | RelayEventPayloads["tool_call.completed"];
        this.repo.upsertToolCall(toolCall);
        return;
      }
      case "approval.requested": {
        const { approval } = payload as RelayEventPayloads["approval.requested"];
        if (!this.repo.getApproval(approval.id)) {
          this.repo.createApproval({
            id: approval.id,
            threadId: approval.threadId,
            toolCallId: approval.toolCallId,
            title: approval.title,
            description: approval.description,
            details: approval.details,
            status: approval.status,
          });
        }
        return;
      }
      case "approval.resolved": {
        const { approval } = payload as RelayEventPayloads["approval.resolved"];
        const existing = this.repo.getApproval(approval.id);
        if (existing) {
          if (existing.status === "pending" && approval.status !== "pending") {
            this.repo.resolveApproval(
              approval.id,
              approval.status,
              approval.resolutionNote,
            );
          }
        } else {
          this.repo.createApproval({
            id: approval.id,
            threadId: approval.threadId,
            toolCallId: approval.toolCallId,
            title: approval.title,
            description: approval.description,
            details: approval.details,
            status: approval.status,
            resolutionNote: approval.resolutionNote,
          });
        }
        return;
      }
      default:

        return;
    }
  }
}
