import type { Server, ServerWebSocket } from "bun";
import {
  ValidationError,
  type AgentAdapterType,
  type AgentHandle,
  type AgentStatus,
  type ApprovalStatus,
  type InteractionMode,
  type JsonObject,
  type PermissionMode,
  type RelayEvent,
  type ThreadId,
  type ThreadStatus,
  type WorkspaceId,
} from "@relay/shared";
import { AgentRunner } from "./agent-runner";
import type { DaemonConfig } from "./config";
import { openDatabase } from "./db";
import {
  badRequest,
  conflict,
  HttpError,
  notFound,
} from "./errors";
import { EventBus } from "./event-bus";
import { dispatchPrompt, MentionResolutionError } from "./mentions";
import { AgentRegistry, normalizeHandle, type UpdateAgentPatch } from "./registry";
import { Repository } from "./repository";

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
  startedAt: number;
}

export interface Daemon {
  config: DaemonConfig;
  server: Server<WsData>;
  repo: Repository;
  bus: EventBus;
  registry: AgentRegistry;
  runner: AgentRunner;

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

  const segments: string[] = [];
  for (const part of rawSegments) {
    try {
      segments.push(decodeURIComponent(part));
    } catch {
      throw badRequest("Malformed URL path");
    }
  }
  if (segments[0] !== "api") throw notFound("Not found");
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
          const workspace = ctx.repo.createWorkspace({
            name: requiredString(body, "name"),
            rootPath: requiredString(body, "rootPath"),
          });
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
          if (parentThreadId !== null && !ctx.repo.getThread(parentThreadId)) {
            throw notFound(`Parent thread ${parentThreadId} not found`);
          }
          const spawnedByToolCallId =
            optionalNullableString(body, "spawnedByToolCallId") ?? null;
          const thread = ctx.repo.createThread({
            workspaceId,
            parentThreadId,
            spawnedByToolCallId,
            title: requiredString(body, "title"),
            agentHandle,
            status: optionalString(body, "status") as ThreadStatus | undefined,
            interactionMode: optionalString(body, "interactionMode") as
              | InteractionMode
              | undefined,
            permissionMode: optionalString(body, "permissionMode") as
              | PermissionMode
              | undefined,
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
          if (!ctx.repo.getThread(threadId)) {
            throw notFound(`Thread ${threadId} not found`);
          }
          const agentHandleRaw = optionalString(body, "agentHandle");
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
            permissionMode: optionalString(body, "permissionMode") as
              | PermissionMode
              | undefined,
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
      if (sub === "tool-calls" && method === "GET") {
        if (!ctx.repo.getThread(threadId)) {
          throw notFound(`Thread ${threadId} not found`);
        }
        return json({ toolCalls: ctx.repo.listToolCalls(threadId) });
      }
      if (sub === "prompt" && method === "POST") {
        const body = await readJsonBody(req);
        const prompt = requiredString(body, "prompt");
        return json(dispatchPrompt(ctx.repo, ctx.bus, threadId, prompt));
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
  if (decision !== "approved" && decision !== "denied") {
    throw badRequest('"decision" must be "approved" or "denied"');
  }
  const existing = ctx.repo.getApproval(approvalId);
  if (!existing) throw notFound(`Approval ${approvalId} not found`);
  if (existing.status !== "pending") {
    throw conflict(`Approval ${approvalId} is already ${existing.status}`);
  }
  const note = optionalNullableString(body, "note") ?? null;
  const approval = ctx.repo.resolveApproval(approvalId, decision, note);
  if (!approval) throw notFound(`Approval ${approvalId} not found`);
  ctx.bus.publish("approval.resolved", { approval });
  return json(approval);
}

export function createDaemon(config: DaemonConfig): Daemon {
  const db = openDatabase(config.dbPath);
  const repo = new Repository(db);
  const bus = new EventBus();
  const registry = new AgentRegistry(repo, {
    configPath: config.agentsConfigPath,
  });
  const runner = new AgentRunner(repo, bus);
  const ctx: DaemonContext = {
    config,
    repo,
    bus,
    registry,
    runner,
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
        "access-control-allow-headers": "content-type",
        vary: "Origin",
      };

      if (url.pathname === "/ws") {
        const since = parseSince(url.searchParams.get("since"));
        if (srv.upgrade(req, { data: { since, unsubscribe: null } })) {
          return undefined;
        }
        return json({ error: "WebSocket upgrade failed" }, 400, corsHeaders);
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

  return {
    config,
    server,
    repo,
    bus,
    registry,
    runner,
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
