import type {
  AgentHandle,
  AgentStatus,
  RelayEventPayloads,
  RelayEventType,
  ThreadId,
} from "@relay/shared";
import { createAdapter, type CreateAdapterOptions } from "./adapters/factory";
import type { AdapterExit } from "./adapters/types";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import { nowIso } from "./ids";
import { normalizeHandle } from "./registry";
import type { Repository } from "./repository";

export interface RunAgentInput extends CreateAdapterOptions {
  agentHandle: AgentHandle | string;
  threadId: ThreadId;
  prompt: string;
  cwd?: string;
  env?: Record<string, string>;
}

export class AgentRunner {
  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
  ) {}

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
      const session = adapter.spawn(
        {
          threadId: thread.id,
          agent,
          prompt: input.prompt,
          cwd: input.cwd,
          env: input.env,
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
