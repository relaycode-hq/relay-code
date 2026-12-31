import {
  INTERACTION_MODES,
  PERMISSION_MODES,
  type AgentHandle,
  type AgentProfile,
  type ApprovalRequest,
  type Diff,
  type Handoff,
  type HandoffMode,
  type InteractionMode,
  type JsonObject,
  type JsonValue,
  type OrchestratorMessage,
  type OrchestratorMessageKind,
  type PermissionMode,
  type Thread,
  type ThreadContextPackage,
  type ThreadId,
  type ThreadProgressSummary,
  type ThreadRollup,
  type ThreadTreeNode,
  type ToolCallId,
} from "@relay/shared";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import type { DiffScope } from "./git";
import { normalizeHandle } from "./registry";
import type { Repository } from "./repository";
import type { WorktreeManager } from "./worktree-manager";

const PERMISSION_RANK: Record<PermissionMode, number> = {
  supervised: 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function stricterPermissionMode(
  a: PermissionMode,
  b: PermissionMode,
): PermissionMode {
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

export function effectivePermissionMode(
  parent: PermissionMode,
  requested: PermissionMode | undefined,
): PermissionMode {
  if (requested === undefined) return parent;
  return stricterPermissionMode(parent, requested);
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, max - 1).trimEnd()}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

function renderAttachedValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function buildDelegationPrompt(
  instruction: string,
  options: { context?: JsonValue; artifacts?: JsonValue },
): string {
  const sections: string[] = [instruction];
  if (!isEmptyValue(options.context)) {
    sections.push(`Context:\n${renderAttachedValue(options.context)}`);
  }
  if (!isEmptyValue(options.artifacts)) {
    sections.push(`Artifacts:\n${renderAttachedValue(options.artifacts)}`);
  }
  return sections.join("\n\n");
}

export interface DelegateInput {
  parentThreadId: ThreadId;
  agentHandle: string;
  instruction: string;
  title?: string;
  spawnedByToolCallId?: ToolCallId | null;
  permissionMode?: PermissionMode;
  interactionMode?: InteractionMode;
  context?: JsonValue;
  artifacts?: JsonValue;
}

export interface DelegationResult {
  parentThreadId: ThreadId;
  childThreadId: ThreadId;
  thread: Thread;
  handle: AgentHandle;
  agentHandle: AgentHandle;
  instruction: string;
  prompt: string;
  title: string;
  depth: number;
  permissionMode: PermissionMode;
  interactionMode: InteractionMode;
}

export interface SendMessageInput {
  fromThreadId?: ThreadId | null;
  toThreadId?: ThreadId | null;
  toAgent?: string | null;
  kind?: OrchestratorMessageKind;
  content: string;
  payload?: JsonObject;
  includeContext?: boolean;
  includeDiff?: boolean;
  context?: JsonObject;
}

export interface SendMessageResult {
  message: OrchestratorMessage;
  threadMessage: ReturnType<Repository["createMessage"]>;
  thread: Thread;
}

export interface HandoffInput {
  agentHandle?: string;
  agent?: string;
  handle?: string;
  toAgent?: string;
  mode?: HandoffMode;
  message?: string;
  messageId?: string;
  includeContext?: boolean;
  includeDiff?: boolean;
  context?: JsonObject;
  diff?: JsonObject | null;
  toThreadId?: ThreadId;
  title?: string;
}

export interface HandoffResult {
  handoff: Handoff;
  sourceThread: Thread;
  thread: Thread;
  targetThread: Thread;
  message: ReturnType<Repository["createMessage"]>;
  context: JsonObject;
  diff: JsonObject | null;
}

export interface ThreadDiffFile {
  path: string;
  oldPath: string | null;
  kind: string;
  additions: number;
  deletions: number;
  untracked: boolean;
}

export interface ThreadDiffResult {
  threadId: ThreadId;
  scope: DiffScope;
  hasWorktree: boolean;
  branch: string | null;
  worktreePath: string | null;
  patch: string;
  files: ThreadDiffFile[];
  untracked: string[];
  insertions: number;
  deletions: number;
  fileList: string[];
  diffs: Diff[];
  threads?: ThreadDiffResult[];
}

export interface OrchestratorOptions {
  maxDelegationDepth?: number;
}

export class OrchestratorService {
  private readonly maxDelegationDepth: number;

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly worktrees: WorktreeManager,
    options: OrchestratorOptions = {},
  ) {
    this.maxDelegationDepth = options.maxDelegationDepth ?? 8;
  }

  listAgents(): AgentProfile[] {
    return this.repo.listAgents();
  }

  listPeers(threadId?: ThreadId): {
    agents: AgentProfile[];
    peers: AgentProfile[];
    currentAgent: AgentHandle | null;
    threadId: ThreadId | null;
  } {
    const agents = this.repo.listAgents();
    const thread = threadId ? this.repo.getThread(threadId) : null;
    const currentAgent = thread ? thread.agentHandle : null;
    const peers = currentAgent
      ? agents.filter((agent) => agent.handle !== currentAgent)
      : [...agents];
    return { agents, peers, currentAgent, threadId: threadId ?? null };
  }

  requireAgent(rawHandle: string): AgentProfile {
    const handle = normalizeHandle(rawHandle);
    const agent = this.repo.getAgent(handle);
    if (!agent) {
      throw badRequest(`Unknown agent handle ${handle}`);
    }
    return agent;
  }

  getThreadDepth(threadId: ThreadId): number {
    let depth = 0;
    let current = this.repo.getThread(threadId);
    const seen = new Set<string>();
    while (current && current.parentThreadId) {
      if (seen.has(current.id)) break;
      seen.add(current.id);
      depth += 1;
      current = this.repo.getThread(current.parentThreadId);
    }
    return depth;
  }

  getRootThreadId(threadId: ThreadId): ThreadId {
    let current = this.repo.getThread(threadId);
    if (!current) throw notFound(`Thread ${threadId} not found`);
    const seen = new Set<string>();
    while (current.parentThreadId) {
      if (seen.has(current.id)) break;
      seen.add(current.id);
      const parent = this.repo.getThread(current.parentThreadId);
      if (!parent) break;
      current = parent;
    }
    return current.id;
  }

  getSubtreeThreadIds(threadId: ThreadId): ThreadId[] {
    const root = this.repo.getThread(threadId);
    if (!root) throw notFound(`Thread ${threadId} not found`);
    const all = this.repo.listThreads();
    const byParent = new Map<string, Thread[]>();
    for (const thread of all) {
      if (!thread.parentThreadId) continue;
      const list = byParent.get(thread.parentThreadId) ?? [];
      list.push(thread);
      byParent.set(thread.parentThreadId, list);
    }
    const ordered: ThreadId[] = [];
    const queue: ThreadId[] = [root.id];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      ordered.push(id);
      for (const child of byParent.get(id) ?? []) queue.push(child.id);
    }
    return ordered;
  }

  getSubtreeThreads(threadId: ThreadId): Thread[] {
    return this.getSubtreeThreadIds(threadId)
      .map((id) => this.repo.getThread(id))
      .filter((thread): thread is Thread => thread !== null);
  }

  createDelegation(input: DelegateInput): DelegationResult {
    const parent = this.repo.getThread(input.parentThreadId);
    if (!parent) throw notFound(`Thread ${input.parentThreadId} not found`);
    const instruction = input.instruction.trim();
    if (instruction.length === 0) {
      throw badRequest("Delegated instruction cannot be empty");
    }
    const agent = this.requireAgent(input.agentHandle);
    const depth = this.getThreadDepth(parent.id) + 1;
    if (depth > this.maxDelegationDepth) {
      throw badRequest(
        `Delegation depth limit reached (${this.maxDelegationDepth})`,
      );
    }
    if (
      input.permissionMode !== undefined &&
      !(PERMISSION_MODES as readonly string[]).includes(input.permissionMode)
    ) {
      throw badRequest(
        `"permissionMode" must be one of: ${PERMISSION_MODES.join(", ")}`,
      );
    }
    if (
      input.interactionMode !== undefined &&
      !(INTERACTION_MODES as readonly string[]).includes(input.interactionMode)
    ) {
      throw badRequest(
        `"interactionMode" must be one of: ${INTERACTION_MODES.join(", ")}`,
      );
    }
    const permissionMode = effectivePermissionMode(
      parent.permissionMode,
      input.permissionMode,
    );
    const interactionMode = input.interactionMode ?? parent.interactionMode;
    const title =
      input.title?.trim() && input.title.trim().length > 0
        ? input.title.trim()
        : `@${agent.handle.slice(1)}: ${truncate(instruction, 60) || "Task"}`;
    const prompt = buildDelegationPrompt(instruction, {
      context: input.context,
      artifacts: input.artifacts,
    });
    const thread = this.repo.createThread({
      workspaceId: parent.workspaceId,
      parentThreadId: parent.id,
      spawnedByToolCallId: input.spawnedByToolCallId ?? null,
      title,
      agentHandle: agent.handle,
      permissionMode,
      interactionMode,
    });
    this.repo.createMessage({
      threadId: thread.id,
      role: "user",
      content: prompt,
    });
    this.bus.publish("thread.spawned", {
      thread,
      parentThreadId: parent.id,
      spawnedByToolCallId: thread.spawnedByToolCallId,
    });
    this.bus.publish("task.delegated", {
      parentThreadId: parent.id,
      childThreadId: thread.id,
      fromAgent: parent.agentHandle,
      toAgent: agent.handle,
      instruction,
      title,
      depth,
      permissionMode,
    });
    return {
      parentThreadId: parent.id,
      childThreadId: thread.id,
      thread,
      handle: agent.handle,
      agentHandle: agent.handle,
      instruction,
      prompt,
      title,
      depth,
      permissionMode,
      interactionMode,
    };
  }

  getContext(threadId: ThreadId): ThreadContextPackage {
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const children = this.repo.listThreads({ parentThreadId: thread.id });
    const messages = this.repo
      .listMessages(thread.id)
      .slice(-100)
      .map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
      }));
    const pendingApprovals = this.repo.listApprovals({
      threadId: thread.id,
      status: "pending",
    });
    const worktree = this.repo.getThreadWorktree(thread.id);
    const diffSummary = this.getDiffSummary(thread.id, "all");
    return {
      thread,
      rootThreadId: this.getRootThreadId(thread.id),
      parentThreadId: thread.parentThreadId,
      workspaceId: thread.workspaceId,
      children,
      messages,
      pendingApprovals,
      diff: diffSummary,
      worktreePath: worktree?.path ?? null,
      branch: worktree?.branch ?? null,
    };
  }

  getContextJson(threadId: ThreadId): JsonObject {
    return JSON.parse(JSON.stringify(this.getContext(threadId))) as JsonObject;
  }

  getDiffSummary(
    threadId: ThreadId,
    scope: DiffScope = "all",
  ): ThreadContextPackage["diff"] {
    const worktree = this.repo.getThreadWorktree(threadId);
    if (!worktree) return null;
    try {
      const scoped = this.worktrees.diff(threadId, scope);
      const fileList = scoped.files.map((file) => file.path);
      for (const untracked of scoped.untracked) {
        if (!fileList.includes(untracked)) fileList.push(untracked);
      }
      return {
        hasWorktree: true,
        branch: worktree.branch,
        worktreePath: worktree.path,
        files: fileList,
        untracked: scoped.untracked,
        insertions: scoped.insertions,
        deletions: scoped.deletions,
        patch: scoped.patch,
      };
    } catch {
      return {
        hasWorktree: true,
        branch: worktree.branch,
        worktreePath: worktree.path,
        files: [],
        untracked: [],
        insertions: 0,
        deletions: 0,
        patch: "",
      };
    }
  }

  inspectDiff(
    threadId: ThreadId,
    scope: DiffScope = "all",
    includeChildren = false,
  ): ThreadDiffResult {
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const own = this.inspectSingleDiff(threadId, scope);
    if (!includeChildren) return own;
    const ids = this.getSubtreeThreadIds(threadId).filter(
      (id) => id !== threadId,
    );
    const children: ThreadDiffResult[] = [];
    const diffs: Diff[] = [...own.diffs];
    const files: ThreadDiffFile[] = [...own.files];
    const untracked: string[] = [...own.untracked];
    const patches: string[] = own.patch.length > 0 ? [own.patch] : [];
    let insertions = own.insertions;
    let deletions = own.deletions;
    for (const childId of ids) {
      try {
        const child = this.inspectSingleDiff(childId, scope);
        children.push(child);
        diffs.push(...child.diffs);
        files.push(...child.files);
        untracked.push(...child.untracked);
        if (child.patch.length > 0) patches.push(child.patch);
        insertions += child.insertions;
        deletions += child.deletions;
      } catch {
        void 0;
      }
    }
    const mergedFileList = Array.from(new Set(files.map((file) => file.path)));
    for (const item of untracked) {
      if (!mergedFileList.includes(item)) mergedFileList.push(item);
    }
    return {
      ...own,
      patch: patches.join("\n"),
      files,
      untracked: Array.from(new Set(untracked)),
      insertions,
      deletions,
      fileList: mergedFileList,
      diffs,
      threads: children,
    };
  }

  private inspectSingleDiff(threadId: ThreadId, scope: DiffScope): ThreadDiffResult {
    const worktree = this.repo.getThreadWorktree(threadId);
    if (!worktree) {
      return {
        threadId,
        scope,
        hasWorktree: false,
        branch: null,
        worktreePath: null,
        patch: "",
        files: [],
        untracked: [],
        insertions: 0,
        deletions: 0,
        fileList: [],
        diffs: [],
      };
    }
    const scoped = this.worktrees.diff(threadId, scope);
    const diffs = this.worktrees.buildSharedDiffs(threadId, scope);
    const fileList = scoped.files.map((file) => file.path);
    for (const untracked of scoped.untracked) {
      if (!fileList.includes(untracked)) fileList.push(untracked);
    }
    return {
      threadId,
      scope,
      hasWorktree: true,
      branch: worktree.branch,
      worktreePath: worktree.path,
      patch: scoped.patch,
      files: scoped.files,
      untracked: scoped.untracked,
      insertions: scoped.insertions,
      deletions: scoped.deletions,
      fileList,
      diffs,
    };
  }

  private resolveTargetThread(
    fromThread: Thread | null,
    toThreadId: ThreadId | null | undefined,
    toAgentRaw: string | null | undefined,
  ): { thread: Thread; created: boolean } {
    if (toThreadId) {
      const thread = this.repo.getThread(toThreadId);
      if (!thread) throw notFound(`Thread ${toThreadId} not found`);
      return { thread, created: false };
    }
    if (!toAgentRaw) {
      throw badRequest('"toThreadId" or "toAgent" is required');
    }
    const agent = this.requireAgent(toAgentRaw);
    if (fromThread) {
      const children = this.repo.listThreads({ parentThreadId: fromThread.id });
      const existing = children
        .filter(
          (child) =>
            child.agentHandle === agent.handle && child.status !== "archived",
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (existing) return { thread: existing, created: false };
      const title = `Message to @${agent.handle.slice(1)}`;
      const thread = this.repo.createThread({
        workspaceId: fromThread.workspaceId,
        parentThreadId: fromThread.id,
        spawnedByToolCallId: null,
        title,
        agentHandle: agent.handle,
        permissionMode: fromThread.permissionMode,
        interactionMode: fromThread.interactionMode,
      });
      this.bus.publish("thread.spawned", {
        thread,
        parentThreadId: fromThread.id,
        spawnedByToolCallId: null,
      });
      return { thread, created: true };
    }
    const threads = this.repo
      .listThreads()
      .filter((thread) => thread.agentHandle === agent.handle)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (threads.length === 0) {
      throw badRequest(
        `No thread found for ${agent.handle}; provide toThreadId or fromThreadId`,
      );
    }
    return { thread: threads[0], created: false };
  }

  private buildContextAttachment(
    thread: Thread,
    options: {
      includeContext?: boolean;
      includeDiff?: boolean;
      context?: JsonObject;
    },
  ): { context: JsonObject; diff: JsonObject | null } {
    const includeContext = options.includeContext ?? true;
    const includeDiff = options.includeDiff ?? true;
    let context: JsonObject = options.context ? { ...options.context } : {};
    if (includeContext) {
      const full = this.getContextJson(thread.id);
      context = { ...full, ...context };
    }
    let diff: JsonObject | null = null;
    if (includeDiff) {
      const summary = this.getDiffSummary(thread.id, "all");
      if (summary) {
        diff = JSON.parse(JSON.stringify(summary)) as JsonObject;
        if (includeContext) {
          context.diff = diff;
        }
      }
    }
    return { context, diff };
  }

  sendMessage(input: SendMessageInput): SendMessageResult {
    const content = input.content.trim();
    if (content.length === 0) {
      throw badRequest("Message content cannot be empty");
    }
    const fromThread = input.fromThreadId
      ? this.repo.getThread(input.fromThreadId)
      : null;
    if (input.fromThreadId && !fromThread) {
      throw notFound(`Thread ${input.fromThreadId} not found`);
    }
    const { thread: target } = this.resolveTargetThread(
      fromThread,
      input.toThreadId,
      input.toAgent,
    );
    const attachments = this.buildContextAttachment(fromThread ?? target, {
      includeContext: input.includeContext,
      includeDiff: input.includeDiff,
      context: input.context,
    });
    const sections: string[] = [content];
    if (
      input.includeContext !== undefined ||
      input.includeDiff !== undefined ||
      input.context !== undefined
    ) {
      if (!isEmptyValue(attachments.context)) {
        sections.push(`Context:\n${renderAttachedValue(attachments.context)}`);
      }
      if (attachments.diff !== null) {
        sections.push(`Diff:\n${renderAttachedValue(attachments.diff)}`);
      }
    }
    const finalContent = sections.join("\n\n");
    const payload: JsonObject = {
      ...(input.payload ?? {}),
    };
    if (input.context !== undefined) payload.context = input.context;
    if (attachments.diff !== null) payload.diff = attachments.diff;
    const record = this.repo.createOrchestratorMessage({
      fromThreadId: fromThread?.id ?? null,
      toThreadId: target.id,
      fromAgent: fromThread?.agentHandle ?? null,
      toAgent: target.agentHandle,
      kind: input.kind ?? "message",
      content: finalContent,
      payload,
    });
    const threadMessage = this.repo.createMessage({
      threadId: target.id,
      role: "user",
      content: finalContent,
    });
    this.bus.publish("orchestrator.message.sent", { message: record });
    return { message: record, threadMessage, thread: target };
  }

  handoff(threadId: ThreadId, input: HandoffInput): HandoffResult {
    const sourceThread = this.repo.getThread(threadId);
    if (!sourceThread) throw notFound(`Thread ${threadId} not found`);
    const targetRaw =
      input.agentHandle ?? input.toAgent ?? input.agent ?? input.handle;
    if (!targetRaw || targetRaw.trim().length === 0) {
      throw badRequest("A target agent handle is required for a handoff");
    }
    const targetAgent = this.requireAgent(targetRaw);
    const mode: HandoffMode =
      input.mode ?? (input.toThreadId ? "send" : "switch");
    if (mode !== "switch" && mode !== "send") {
      throw badRequest('"mode" must be switch or send');
    }
    let messageText = input.message?.trim() ?? "";
    if (input.messageId) {
      const forwarded = this.repo.getMessage(input.messageId);
      if (!forwarded) throw notFound(`Message ${input.messageId} not found`);
      if (forwarded.threadId !== sourceThread.id) {
        throw badRequest("Forwarded message does not belong to the source thread");
      }
      messageText =
        messageText.length > 0
          ? `${forwarded.content}\n\n${messageText}`
          : forwarded.content;
    }
    const attachments = this.buildContextAttachment(sourceThread, {
      includeContext: input.includeContext ?? true,
      includeDiff: input.includeDiff ?? true,
      context: input.context,
    });
    const diff = input.diff !== undefined ? input.diff : attachments.diff;
    const context: JsonObject = {
      ...attachments.context,
      ...(diff !== null ? { diff } : {}),
      handoff: {
        fromAgent: sourceThread.agentHandle,
        toAgent: targetAgent.handle,
        mode,
        message: messageText,
        sourceThreadId: sourceThread.id,
      },
    };
    const sections: string[] = [];
    sections.push(
      `Handoff from ${sourceThread.agentHandle} to ${targetAgent.handle}`,
    );
    if (messageText.length > 0) sections.push(messageText);
    if (!isEmptyValue(context)) {
      sections.push(`Context:\n${renderAttachedValue(context)}`);
    }
    if (diff !== null) {
      sections.push(`Diff:\n${renderAttachedValue(diff)}`);
    }
    const content = sections.join("\n\n");

    let targetThread: Thread;
    if (mode === "switch") {
      const updated = this.repo.updateThread(sourceThread.id, {
        agentHandle: targetAgent.handle,
      });
      targetThread = updated ?? sourceThread;
    } else if (input.toThreadId) {
      const existing = this.repo.getThread(input.toThreadId);
      if (!existing) throw notFound(`Thread ${input.toThreadId} not found`);
      targetThread = existing;
    } else {
      const title =
        input.title?.trim() && input.title.trim().length > 0
          ? input.title.trim()
          : `Handoff to @${targetAgent.handle.slice(1)}${
              messageText.length > 0
                ? `: ${truncate(messageText, 60)}`
                : ""
            }`;
      targetThread = this.repo.createThread({
        workspaceId: sourceThread.workspaceId,
        parentThreadId: sourceThread.id,
        spawnedByToolCallId: null,
        title,
        agentHandle: targetAgent.handle,
        permissionMode: sourceThread.permissionMode,
        interactionMode: sourceThread.interactionMode,
      });
      this.bus.publish("thread.spawned", {
        thread: targetThread,
        parentThreadId: sourceThread.id,
        spawnedByToolCallId: null,
      });
    }

    const createdMessage = this.repo.createMessage({
      threadId: targetThread.id,
      role: "user",
      content,
    });
    const handoff = this.repo.createHandoff({
      sourceThreadId: sourceThread.id,
      targetThreadId: targetThread.id,
      fromAgent: sourceThread.agentHandle,
      toAgent: targetAgent.handle,
      mode,
      message: messageText,
      context,
      diff,
    });
    this.bus.publish("thread.handoff", { handoff });
    const updatedSource =
      mode === "switch"
        ? (this.repo.getThread(sourceThread.id) ?? targetThread)
        : sourceThread;
    return {
      handoff,
      sourceThread: updatedSource,
      thread: targetThread,
      targetThread,
      message: createdMessage,
      context,
      diff,
    };
  }

  getThreadTree(threadId: ThreadId): ThreadTreeNode {
    const root = this.repo.getThread(threadId);
    if (!root) throw notFound(`Thread ${threadId} not found`);
    const all = this.repo.listThreads();
    const byParent = new Map<string, Thread[]>();
    for (const thread of all) {
      if (!thread.parentThreadId) continue;
      const list = byParent.get(thread.parentThreadId) ?? [];
      list.push(thread);
      byParent.set(thread.parentThreadId, list);
    }

    const build = (
      thread: Thread,
      depth: number,
      visited: Set<string>,
    ): ThreadTreeNode => {
      const nextVisited = new Set(visited);
      nextVisited.add(thread.id);
      const childThreads = (byParent.get(thread.id) ?? []).filter(
        (child) => !nextVisited.has(child.id),
      );
      const children = childThreads.map((child) =>
        build(child, depth + 1, nextVisited),
      );

      const messages = this.repo.listMessages(thread.id);
      const toolCalls = this.repo.listToolCalls(thread.id);
      const approvals = this.repo.listApprovals({ threadId: thread.id });
      let diffs: Diff[] = [];
      let changedFiles: string[] = [];
      const worktree = this.repo.getThreadWorktree(thread.id);
      if (worktree) {
        try {
          diffs = this.worktrees.buildSharedDiffs(thread.id, "all");
          const scoped = this.worktrees.diff(thread.id, "all");
          changedFiles = scoped.files.map((file) => file.path);
          for (const untracked of scoped.untracked) {
            if (!changedFiles.includes(untracked)) changedFiles.push(untracked);
          }
        } catch {
          diffs = [];
          changedFiles = [];
        }
      }

      const progress: ThreadProgressSummary = {
        totalThreads: 1,
        activeThreads: thread.status === "active" ? 1 : 0,
        idleThreads: thread.status === "idle" ? 1 : 0,
        archivedThreads: thread.status === "archived" ? 1 : 0,
        messageCount: messages.length,
        toolCallCount: toolCalls.length,
        approvalCount: approvals.length,
        pendingApprovalCount: approvals.filter(
          (approval) => approval.status === "pending",
        ).length,
        diffCount: diffs.length,
        changedFiles: [...changedFiles],
      };

      const allApprovals: ApprovalRequest[] = [...approvals];
      const allDiffs: Diff[] = [...diffs];
      for (const child of children) {
        progress.totalThreads += child.progress.totalThreads;
        progress.activeThreads += child.progress.activeThreads;
        progress.idleThreads += child.progress.idleThreads;
        progress.archivedThreads += child.progress.archivedThreads;
        progress.messageCount += child.progress.messageCount;
        progress.toolCallCount += child.progress.toolCallCount;
        progress.approvalCount += child.progress.approvalCount;
        progress.pendingApprovalCount += child.progress.pendingApprovalCount;
        progress.diffCount += child.progress.diffCount;
        for (const file of child.progress.changedFiles) {
          if (!progress.changedFiles.includes(file)) {
            progress.changedFiles.push(file);
          }
        }
        allApprovals.push(...child.approvals);
        allDiffs.push(...child.diffs);
      }

      return {
        thread,
        depth,
        children,
        progress,
        approvals: allApprovals,
        diffs: allDiffs,
      };
    };

    return build(root, 0, new Set());
  }

  getThreadRollup(threadId: ThreadId): ThreadRollup & { tree: ThreadTreeNode } {
    const tree = this.getThreadTree(threadId);
    const threadIds: ThreadId[] = [];
    const threads: Thread[] = [];
    const walk = (node: ThreadTreeNode): void => {
      threadIds.push(node.thread.id);
      threads.push(node.thread);
      for (const child of node.children) walk(child);
    };
    walk(tree);
    const approvals = tree.approvals;
    const pendingApprovals = approvals.filter(
      (approval) => approval.status === "pending",
    );
    return {
      rootThreadId: tree.thread.id,
      ...tree.progress,
      threadIds,
      threads,
      pendingApprovals,
      approvals,
      diffs: tree.diffs,
      tree,
    };
  }

}
