import type { Database } from "bun:sqlite";
import {
  parseAgentProfile,
  parseApprovalRequest,
  parseCheckpoint,
  parseMessage,
  parseThread,
  parseToolCall,
  parseWorkspace,
  type AgentHandle,
  type AgentProfile,
  type ApprovalId,
  type ApprovalRequest,
  type ApprovalStatus,
  type Checkpoint,
  type CheckpointId,
  type InteractionMode,
  type JsonValue,
  type Message,
  type MessageId,
  type MessageRole,
  type PermissionMode,
  type Thread,
  type ThreadId,
  type ThreadStatus,
  type ToolCall,
  type ToolCallId,
  type ToolCallStatus,
  type Workspace,
  type WorkspaceId,
} from "@relay/shared";
import { newId, nowIso } from "./ids";

interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  created_at: string;
  updated_at: string;
}

interface ThreadRow {
  id: string;
  workspace_id: string;
  parent_thread_id: string | null;
  spawned_by_tool_call_id: string | null;
  title: string;
  agent_handle: string;
  status: string;
  interaction_mode: string;
  permission_mode: string;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  role: string;
  content: string;
  tool_call_id: string | null;
  created_at: string;
}

interface ToolCallRow {
  id: string;
  thread_id: string;
  name: string;
  input_json: string;
  status: string;
  output_json: string | null;
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  thread_id: string;
  tool_call_id: string;
  title: string;
  description: string;
  details_json: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
  resolution_note: string | null;
}

interface AgentRow {
  handle: string;
  display_name: string;
  adapter_type: string;
  model: string;
  status: string;
  role: string | null;
  command: string | null;
  args_json: string;
  connected_at: string;
  last_seen_at: string;
}

interface CheckpointRow {
  id: string;
  thread_id: string;
  workspace_id: string;
  label: string;
  worktree_path: string | null;
  git_commit: string | null;
  created_at: string;
}

export interface CreateWorkspaceInput {
  id?: WorkspaceId;
  name: string;
  rootPath: string;
}

export interface UpdateWorkspaceInput {
  name?: string;
  rootPath?: string;
}

export interface CreateThreadInput {
  id?: ThreadId;
  workspaceId: WorkspaceId;
  parentThreadId?: ThreadId | null;
  spawnedByToolCallId?: ToolCallId | null;
  title: string;
  agentHandle: AgentHandle;
  status?: ThreadStatus;
  interactionMode?: InteractionMode;
  permissionMode?: PermissionMode;
}

export interface UpdateThreadInput {
  title?: string;
  agentHandle?: AgentHandle;
  status?: ThreadStatus;
  interactionMode?: InteractionMode;
  permissionMode?: PermissionMode;
}

export interface ThreadFilter {
  workspaceId?: WorkspaceId;

  parentThreadId?: ThreadId | null;
}

export interface CreateMessageInput {
  id?: MessageId;
  threadId: ThreadId;
  role: MessageRole;
  content: string;
  toolCallId?: ToolCallId | null;
}

export interface CreateToolCallInput {
  id?: ToolCallId;
  threadId: ThreadId;
  name: string;
  input: JsonValue;
  status?: ToolCallStatus;
  output?: JsonValue | null;
  error?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface UpdateToolCallInput {
  status?: ToolCallStatus;
  output?: JsonValue | null;
  error?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface CreateApprovalInput {
  id?: ApprovalId;
  threadId: ThreadId;
  toolCallId: ToolCallId;
  title: string;
  description?: string;
  details?: Record<string, JsonValue>;
  status?: ApprovalStatus;
  resolutionNote?: string | null;
}

export interface ApprovalFilter {
  status?: ApprovalStatus;
  threadId?: ThreadId;
}

export interface CreateCheckpointInput {
  id?: CheckpointId;
  threadId: ThreadId;
  workspaceId: WorkspaceId;
  label: string;
  worktreePath?: string | null;
  gitCommit?: string | null;
}

export interface UpdateAgentInput {
  displayName?: string;
  adapterType?: AgentProfile["adapterType"];
  model?: string;
  status?: AgentProfile["status"];
  role?: string | null;
  command?: string | null;
  args?: string[];
  lastSeenAt?: string;
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return parseWorkspace({
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toThread(row: ThreadRow): Thread {
  return parseThread({
    id: row.id,
    workspaceId: row.workspace_id,
    parentThreadId: row.parent_thread_id,
    spawnedByToolCallId: row.spawned_by_tool_call_id,
    title: row.title,
    agentHandle: row.agent_handle,
    status: row.status,
    interactionMode: row.interaction_mode,
    permissionMode: row.permission_mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toMessage(row: MessageRow): Message {
  return parseMessage({
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    content: row.content,
    toolCallId: row.tool_call_id,
    createdAt: row.created_at,
  });
}

function toToolCall(row: ToolCallRow): ToolCall {
  return parseToolCall({
    id: row.id,
    threadId: row.thread_id,
    name: row.name,
    input: JSON.parse(row.input_json) as JsonValue,
    status: row.status,
    output: row.output_json === null ? null : (JSON.parse(row.output_json) as JsonValue),
    error: row.error,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
  });
}

function toApproval(row: ApprovalRow): ApprovalRequest {
  return parseApprovalRequest({
    id: row.id,
    threadId: row.thread_id,
    toolCallId: row.tool_call_id,
    title: row.title,
    description: row.description,
    details: JSON.parse(row.details_json) as Record<string, JsonValue>,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
  });
}

function toAgent(row: AgentRow): AgentProfile {
  return parseAgentProfile({
    handle: row.handle,
    displayName: row.display_name,
    adapterType: row.adapter_type,
    model: row.model,
    status: row.status,
    role: row.role,
    command: row.command,
    args: JSON.parse(row.args_json) as string[],
    connectedAt: row.connected_at,
    lastSeenAt: row.last_seen_at,
  });
}

function toCheckpoint(row: CheckpointRow): Checkpoint {
  return parseCheckpoint({
    id: row.id,
    threadId: row.thread_id,
    workspaceId: row.workspace_id,
    label: row.label,
    worktreePath: row.worktree_path,
    gitCommit: row.git_commit,
    createdAt: row.created_at,
  });
}

export class Repository {
  constructor(readonly db: Database) {}

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .query("SELECT * FROM workspaces ORDER BY created_at ASC, id ASC")
      .all() as WorkspaceRow[];
    return rows.map(toWorkspace);
  }

  getWorkspace(id: WorkspaceId): Workspace | null {
    const row = this.db
      .query("SELECT * FROM workspaces WHERE id = ?")
      .get(id) as WorkspaceRow | null;
    return row ? toWorkspace(row) : null;
  }

  createWorkspace(input: CreateWorkspaceInput): Workspace {
    const now = nowIso();
    const workspace = parseWorkspace({
      id: input.id ?? newId("ws"),
      name: input.name,
      rootPath: input.rootPath,
      createdAt: now,
      updatedAt: now,
    });
    this.db
      .query(
        `INSERT INTO workspaces (id, name, root_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        workspace.id,
        workspace.name,
        workspace.rootPath,
        workspace.createdAt,
        workspace.updatedAt,
      );
    return workspace;
  }

  updateWorkspace(id: WorkspaceId, input: UpdateWorkspaceInput): Workspace | null {
    const existing = this.getWorkspace(id);
    if (!existing) return null;
    const updated = parseWorkspace({
      ...existing,
      name: input.name ?? existing.name,
      rootPath: input.rootPath ?? existing.rootPath,
      updatedAt: nowIso(),
    });
    this.db
      .query("UPDATE workspaces SET name = ?, root_path = ?, updated_at = ? WHERE id = ?")
      .run(updated.name, updated.rootPath, updated.updatedAt, id);
    return updated;
  }

  deleteWorkspace(id: WorkspaceId): boolean {
    const result = this.db.query("DELETE FROM workspaces WHERE id = ?").run(id);
    return result.changes > 0;
  }

  listThreads(filter: ThreadFilter = {}): Thread[] {
    const clauses: string[] = [];
    const params: (string | null)[] = [];
    if (filter.workspaceId !== undefined) {
      clauses.push("workspace_id = ?");
      params.push(filter.workspaceId);
    }
    if (filter.parentThreadId !== undefined) {
      if (filter.parentThreadId === null) {
        clauses.push("parent_thread_id IS NULL");
      } else {
        clauses.push("parent_thread_id = ?");
        params.push(filter.parentThreadId);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM threads ${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as ThreadRow[];
    return rows.map(toThread);
  }

  getThread(id: ThreadId): Thread | null {
    const row = this.db
      .query("SELECT * FROM threads WHERE id = ?")
      .get(id) as ThreadRow | null;
    return row ? toThread(row) : null;
  }

  createThread(input: CreateThreadInput): Thread {
    const now = nowIso();
    const thread = parseThread({
      id: input.id ?? newId("thr"),
      workspaceId: input.workspaceId,
      parentThreadId: input.parentThreadId ?? null,
      spawnedByToolCallId: input.spawnedByToolCallId ?? null,
      title: input.title,
      agentHandle: input.agentHandle,
      status: input.status ?? "active",
      interactionMode: input.interactionMode ?? "normal",
      permissionMode: input.permissionMode ?? "supervised",
      createdAt: now,
      updatedAt: now,
    });
    this.db
      .query(
        `INSERT INTO threads (
           id, workspace_id, parent_thread_id, spawned_by_tool_call_id, title,
           agent_handle, status, interaction_mode, permission_mode, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.id,
        thread.workspaceId,
        thread.parentThreadId,
        thread.spawnedByToolCallId,
        thread.title,
        thread.agentHandle,
        thread.status,
        thread.interactionMode,
        thread.permissionMode,
        thread.createdAt,
        thread.updatedAt,
      );
    return thread;
  }

  updateThread(id: ThreadId, input: UpdateThreadInput): Thread | null {
    const existing = this.getThread(id);
    if (!existing) return null;
    const updated = parseThread({
      ...existing,
      title: input.title ?? existing.title,
      agentHandle: input.agentHandle ?? existing.agentHandle,
      status: input.status ?? existing.status,
      interactionMode: input.interactionMode ?? existing.interactionMode,
      permissionMode: input.permissionMode ?? existing.permissionMode,
      updatedAt: nowIso(),
    });
    this.db
      .query(
        `UPDATE threads SET title = ?, agent_handle = ?, status = ?,
           interaction_mode = ?, permission_mode = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.title,
        updated.agentHandle,
        updated.status,
        updated.interactionMode,
        updated.permissionMode,
        updated.updatedAt,
        id,
      );
    return updated;
  }

  deleteThread(id: ThreadId): boolean {
    const result = this.db.query("DELETE FROM threads WHERE id = ?").run(id);
    return result.changes > 0;
  }

  listMessages(threadId: ThreadId): Message[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(threadId) as MessageRow[];
    return rows.map(toMessage);
  }

  getMessage(id: MessageId): Message | null {
    const row = this.db
      .query("SELECT * FROM messages WHERE id = ?")
      .get(id) as MessageRow | null;
    return row ? toMessage(row) : null;
  }

  createMessage(input: CreateMessageInput): Message {
    const message = parseMessage({
      id: input.id ?? newId("msg"),
      threadId: input.threadId,
      role: input.role,
      content: input.content,
      toolCallId: input.toolCallId ?? null,
      createdAt: nowIso(),
    });
    this.db
      .query(
        `INSERT INTO messages (id, thread_id, role, content, tool_call_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.threadId,
        message.role,
        message.content,
        message.toolCallId,
        message.createdAt,
      );
    return message;
  }

  listToolCalls(threadId: ThreadId): ToolCall[] {
    const rows = this.db
      .query("SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(threadId) as ToolCallRow[];
    return rows.map(toToolCall);
  }

  getToolCall(id: ToolCallId): ToolCall | null {
    const row = this.db
      .query("SELECT * FROM tool_calls WHERE id = ?")
      .get(id) as ToolCallRow | null;
    return row ? toToolCall(row) : null;
  }

  createToolCall(input: CreateToolCallInput): ToolCall {
    const now = nowIso();
    const toolCall = parseToolCall({
      id: input.id ?? newId("tc"),
      threadId: input.threadId,
      name: input.name,
      input: input.input,
      status: input.status ?? "pending",
      output: input.output ?? null,
      error: input.error ?? null,
      startedAt: input.startedAt ?? null,
      completedAt: input.completedAt ?? null,
      createdAt: now,
    });
    this.db
      .query(
        `INSERT INTO tool_calls (
           id, thread_id, name, input_json, status, output_json, error,
           started_at, completed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        toolCall.id,
        toolCall.threadId,
        toolCall.name,
        JSON.stringify(toolCall.input),
        toolCall.status,
        toolCall.output === null ? null : JSON.stringify(toolCall.output),
        toolCall.error,
        toolCall.startedAt,
        toolCall.completedAt,
        toolCall.createdAt,
      );
    return toolCall;
  }

  updateToolCall(id: ToolCallId, input: UpdateToolCallInput): ToolCall | null {
    const existing = this.getToolCall(id);
    if (!existing) return null;
    const updated = parseToolCall({
      ...existing,
      status: input.status ?? existing.status,
      output: input.output !== undefined ? input.output : existing.output,
      error: input.error !== undefined ? input.error : existing.error,
      startedAt: input.startedAt !== undefined ? input.startedAt : existing.startedAt,
      completedAt:
        input.completedAt !== undefined ? input.completedAt : existing.completedAt,
    });
    this.db
      .query(
        `UPDATE tool_calls SET status = ?, output_json = ?, error = ?,
           started_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.status,
        updated.output === null ? null : JSON.stringify(updated.output),
        updated.error,
        updated.startedAt,
        updated.completedAt,
        id,
      );
    return updated;
  }

  upsertToolCall(toolCall: ToolCall): ToolCall {
    const existing = this.getToolCall(toolCall.id);
    if (!existing) {
      return this.createToolCall({
        id: toolCall.id,
        threadId: toolCall.threadId,
        name: toolCall.name,
        input: toolCall.input,
        status: toolCall.status,
        output: toolCall.output,
        error: toolCall.error,
        startedAt: toolCall.startedAt,
        completedAt: toolCall.completedAt,
      });
    }
    return (
      this.updateToolCall(toolCall.id, {
        status: toolCall.status,
        output: toolCall.output,
        error: toolCall.error,
        startedAt: toolCall.startedAt,
        completedAt: toolCall.completedAt,
      }) ?? existing
    );
  }

  listApprovals(filter: ApprovalFilter = {}): ApprovalRequest[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.threadId !== undefined) {
      clauses.push("thread_id = ?");
      params.push(filter.threadId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM approvals ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as ApprovalRow[];
    return rows.map(toApproval);
  }

  getApproval(id: ApprovalId): ApprovalRequest | null {
    const row = this.db
      .query("SELECT * FROM approvals WHERE id = ?")
      .get(id) as ApprovalRow | null;
    return row ? toApproval(row) : null;
  }

  createApproval(input: CreateApprovalInput): ApprovalRequest {
    const approval = parseApprovalRequest({
      id: input.id ?? newId("apr"),
      threadId: input.threadId,
      toolCallId: input.toolCallId,
      title: input.title,
      description: input.description ?? "",
      details: input.details ?? {},
      status: input.status ?? "pending",
      createdAt: nowIso(),
      resolvedAt: null,
      resolutionNote: input.resolutionNote ?? null,
    });
    this.db
      .query(
        `INSERT INTO approvals (
           id, thread_id, tool_call_id, title, description, details_json,
           status, created_at, resolved_at, resolution_note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.threadId,
        approval.toolCallId,
        approval.title,
        approval.description,
        JSON.stringify(approval.details),
        approval.status,
        approval.createdAt,
        approval.resolvedAt,
        approval.resolutionNote,
      );
    return approval;
  }

  resolveApproval(
    id: ApprovalId,
    decision: "approved" | "denied",
    note: string | null = null,
  ): ApprovalRequest | null {
    const existing = this.getApproval(id);
    if (!existing) return null;
    const resolved = parseApprovalRequest({
      ...existing,
      status: decision,
      resolvedAt: nowIso(),
      resolutionNote: note,
    });
    this.db
      .query(
        `UPDATE approvals SET status = ?, resolved_at = ?, resolution_note = ?
         WHERE id = ?`,
      )
      .run(resolved.status, resolved.resolvedAt, resolved.resolutionNote, id);
    return resolved;
  }

  listCheckpoints(filter: {
    threadId?: ThreadId;
    workspaceId?: WorkspaceId;
  } = {}): Checkpoint[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.threadId !== undefined) {
      clauses.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.workspaceId !== undefined) {
      clauses.push("workspace_id = ?");
      params.push(filter.workspaceId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM checkpoints ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as CheckpointRow[];
    return rows.map(toCheckpoint);
  }

  getCheckpoint(id: CheckpointId): Checkpoint | null {
    const row = this.db
      .query("SELECT * FROM checkpoints WHERE id = ?")
      .get(id) as CheckpointRow | null;
    return row ? toCheckpoint(row) : null;
  }

  createCheckpoint(input: CreateCheckpointInput): Checkpoint {
    const checkpoint = parseCheckpoint({
      id: input.id ?? newId("ckpt"),
      threadId: input.threadId,
      workspaceId: input.workspaceId,
      label: input.label,
      worktreePath: input.worktreePath ?? null,
      gitCommit: input.gitCommit ?? null,
      createdAt: nowIso(),
    });
    this.db
      .query(
        `INSERT INTO checkpoints (
           id, thread_id, workspace_id, label, worktree_path, git_commit, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        checkpoint.id,
        checkpoint.threadId,
        checkpoint.workspaceId,
        checkpoint.label,
        checkpoint.worktreePath,
        checkpoint.gitCommit,
        checkpoint.createdAt,
      );
    return checkpoint;
  }

  listAgents(): AgentProfile[] {
    const rows = this.db
      .query("SELECT * FROM agents ORDER BY handle ASC")
      .all() as AgentRow[];
    return rows.map(toAgent);
  }

  getAgent(handle: AgentHandle): AgentProfile | null {
    const row = this.db
      .query("SELECT * FROM agents WHERE handle = ?")
      .get(handle) as AgentRow | null;
    return row ? toAgent(row) : null;
  }

  createAgent(profile: AgentProfile): AgentProfile {
    const parsed = parseAgentProfile(profile);
    this.db
      .query(
        `INSERT INTO agents (
           handle, display_name, adapter_type, model, status, role, command,
           args_json, connected_at, last_seen_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.handle,
        parsed.displayName,
        parsed.adapterType,
        parsed.model,
        parsed.status,
        parsed.role,
        parsed.command,
        JSON.stringify(parsed.args),
        parsed.connectedAt,
        parsed.lastSeenAt,
      );
    return parsed;
  }

  updateAgent(handle: AgentHandle, input: UpdateAgentInput): AgentProfile | null {
    const existing = this.getAgent(handle);
    if (!existing) return null;
    const updated = parseAgentProfile({
      ...existing,
      displayName: input.displayName ?? existing.displayName,
      adapterType: input.adapterType ?? existing.adapterType,
      model: input.model ?? existing.model,
      status: input.status ?? existing.status,
      role: input.role !== undefined ? input.role : existing.role,
      command: input.command !== undefined ? input.command : existing.command,
      args: input.args ?? existing.args,
      lastSeenAt: input.lastSeenAt ?? existing.lastSeenAt,
    });
    this.db
      .query(
        `UPDATE agents SET display_name = ?, adapter_type = ?, model = ?, status = ?,
           role = ?, command = ?, args_json = ?, last_seen_at = ?
         WHERE handle = ?`,
      )
      .run(
        updated.displayName,
        updated.adapterType,
        updated.model,
        updated.status,
        updated.role,
        updated.command,
        JSON.stringify(updated.args),
        updated.lastSeenAt,
        handle,
      );
    return updated;
  }

  renameAgent(oldHandle: AgentHandle, newHandle: AgentHandle): AgentProfile | null {
    const existing = this.getAgent(oldHandle);
    if (!existing) return null;
    const updated = parseAgentProfile({ ...existing, handle: newHandle });
    const rename = this.db.transaction(() => {
      this.db
        .query("UPDATE agents SET handle = ? WHERE handle = ?")
        .run(updated.handle, oldHandle);
      this.db
        .query("UPDATE threads SET agent_handle = ? WHERE agent_handle = ?")
        .run(updated.handle, oldHandle);
    });
    rename();
    return updated;
  }

  deleteAgent(handle: AgentHandle): boolean {
    const result = this.db.query("DELETE FROM agents WHERE handle = ?").run(handle);
    return result.changes > 0;
  }

  counts(): {
    workspaces: number;
    threads: number;
    agents: number;
    pendingApprovals: number;
    messages: number;
    checkpoints: number;
  } {
    const count = (table: string): number =>
      (this.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    return {
      workspaces: count("workspaces"),
      threads: count("threads"),
      agents: count("agents"),
      pendingApprovals:
        (
          this.db
            .query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'")
            .get() as { n: number }
        ).n,
      messages: count("messages"),
      checkpoints: count("checkpoints"),
    };
  }
}
