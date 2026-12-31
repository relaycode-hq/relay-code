import { dirname, isAbsolute, resolve, sep } from "node:path";
import type {
  ApprovalId,
  ApprovalRequest,
  ApprovalResolutionKind,
  JsonObject,
  JsonValue,
  ThreadId,
  ToolCallId,
} from "@relay/shared";
import { badRequest, conflict, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import { newId } from "./ids";
import type { Repository } from "./repository";
import { isInside } from "./worktree-manager";

export const GATE_TOOL_KINDS = ["file_edit", "shell_command", "other"] as const;

export type GateToolKind = (typeof GATE_TOOL_KINDS)[number];

export interface ToolExecutionRequest {
  threadId: ThreadId;
  toolName?: string;
  kind: GateToolKind;
  toolCallId?: ToolCallId;
  path?: string | null;
  command?: string | null;
  summary?: string;
  input?: JsonValue;
}

export interface GateResult {
  allowed: boolean;
  outcome: "auto_approved" | "approved" | "denied";
  approvalId: ApprovalId | null;
  correlationId: string;
  toolCallId: ToolCallId;
  reason: string;
}

export type ResolveDecision =
  | "approved"
  | "denied"
  | "approve_once"
  | "deny"
  | "always_allow";

export interface ResolveApprovalInput {
  decision: ResolveDecision;
  note?: string | null;
  pattern?: string | null;
}

interface PendingApproval {
  request: ToolExecutionRequest;
  scopeRoot: string;
  resolve: (result: GateResult) => void;
}

interface SessionGrant {
  threadId: ThreadId;
  kind: GateToolKind;
  pattern: string;
}

const RISKY_PATTERNS: RegExp[] = [
  /\bsudo\b/i,
  /\brm\s+-[a-z]*r[a-z]*f/i,
  /\brm\s+-[a-z]*f[a-z]*r/i,
  /\brm\s+-rf\b/i,
  /\brm\s+-fr\b/i,
  /\bcurl\b[^|]*\|\s*(sh|bash|zsh)\b/i,
  /\bwget\b[^|]*\|\s*(sh|bash|zsh)\b/i,
  /\bgit\s+(push|reset|clean|rebase|checkout|restore|merge)\b/i,
  /\bgit\s+commit\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bmkfs\b/i,
  /\bdd\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bkill\b/i,
  /\bdel\b/i,
  /\brmdir\b/i,
  /\bnpm\s+publish\b/i,
  /\bbun\s+publish\b/i,
  />\s*\/dev\//i,
];

const ROUTINE_EXECUTABLES = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "rg",
  "grep",
  "find",
  "wc",
  "echo",
  "git",
  "bun",
  "npm",
  "node",
  "tsc",
  "eslint",
  "prettier",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "grep",
]);

export function isRiskyCommand(command: string): boolean {
  return RISKY_PATTERNS.some((pattern) => pattern.test(command));
}

export function isRoutineCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed.includes("\n")) return false;
  if (isRiskyCommand(trimmed)) return false;
  const tokens = trimmed.split(/\s+/);
  const rawExe = tokens[0] ?? "";
  const exe = rawExe
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, "");
  if (!ROUTINE_EXECUTABLES.has(exe)) return false;
  if (exe === "git") {
    return READ_ONLY_GIT_SUBCOMMANDS.has(tokens[1] ?? "");
  }
  return true;
}

function normalizeDecision(decision: ResolveDecision): {
  status: "approved" | "denied";
  kind: ApprovalResolutionKind;
} {
  switch (decision) {
    case "approved":
    case "approve_once":
      return { status: "approved", kind: "approve_once" };
    case "denied":
    case "deny":
      return { status: "denied", kind: "deny" };
    case "always_allow":
      return { status: "approved", kind: "always_allow" };
    default:
      throw badRequest(
        '"decision" must be one of: approved, denied, approve_once, deny, always_allow',
      );
  }
}

export class Gatekeeper {
  private readonly pending = new Map<ApprovalId, PendingApproval>();
  private readonly grants: SessionGrant[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
  ) {}

  authorize(request: ToolExecutionRequest): Promise<GateResult> {
    const thread = this.repo.getThread(request.threadId);
    if (!thread) throw notFound(`Thread ${request.threadId} not found`);
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);
    const worktree = this.repo.getThreadWorktree(thread.id);
    const scopeRoot = worktree?.path ?? workspace.rootPath;
    const toolCallId = request.toolCallId ?? newId("tc");
    const correlationId = toolCallId;

    if (this.hasGrant(request, scopeRoot)) {
      return Promise.resolve({
        allowed: true,
        outcome: "auto_approved",
        approvalId: null,
        correlationId,
        toolCallId,
        reason: "Allowed by an always-allow grant for this session",
      });
    }

    const policy = this.evaluate(thread.permissionMode, request, scopeRoot, workspace.rootPath);
    if (policy.action === "allow") {
      return Promise.resolve({
        allowed: true,
        outcome: "auto_approved",
        approvalId: null,
        correlationId,
        toolCallId,
        reason: policy.reason,
      });
    }

    return this.requestApproval(
      request,
      thread.permissionMode,
      policy.reason,
      toolCallId,
      scopeRoot,
    );
  }

  private evaluate(
    mode: "supervised" | "auto-accept-edits" | "auto" | "full-access",
    request: ToolExecutionRequest,
    scopeRoot: string,
    workspaceRoot: string,
  ): { action: "allow" | "approval"; reason: string } {
    if (mode === "full-access") {
      return { action: "allow", reason: "Full access mode skips approval prompts" };
    }

    const insideScope = this.isPathInScope(request.path, scopeRoot, workspaceRoot);

    if (mode === "supervised") {
      return {
        action: "approval",
        reason: "Supervised mode asks for approval before every file edit and shell command",
      };
    }

    if (request.kind === "file_edit") {
      if (insideScope) {
        if (mode === "auto-accept-edits") {
          return {
            action: "allow",
            reason: "Auto-accepted file edit inside the workspace",
          };
        }
        return {
          action: "allow",
          reason: "Automated review: file edit inside the workspace",
        };
      }
      if (request.path === null || request.path === undefined) {
        return {
          action: "approval",
          reason: "File edit has no target path and needs approval",
        };
      }
      return {
        action: "approval",
        reason:
          mode === "auto-accept-edits"
            ? "File edit is outside the workspace"
            : "Out-of-scope file edit escalated to the user",
      };
    }

    if (request.kind === "shell_command") {
      const command = (request.command ?? "").trim();
      if (mode === "auto-accept-edits") {
        return {
          action: "approval",
          reason: "Shell commands require approval in auto-accept edits mode",
        };
      }
      if (command.length === 0) {
        return { action: "approval", reason: "Shell command is empty and needs approval" };
      }
      if (isRiskyCommand(command)) {
        return {
          action: "approval",
          reason: "Risky shell command escalated to the user",
        };
      }
      if (isRoutineCommand(command)) {
        return {
          action: "allow",
          reason: "Automated review: routine command allowed",
        };
      }
      return {
        action: "approval",
        reason: "Shell command escalated to the user by the automated review policy",
      };
    }

    return {
      action: "approval",
      reason: "This tool action needs approval",
    };
  }

  private isPathInScope(
    path: string | null | undefined,
    scopeRoot: string,
    workspaceRoot: string,
  ): boolean {
    if (path === null || path === undefined || path.length === 0) return false;
    const target = isAbsolute(path) ? resolve(path) : resolve(scopeRoot, path);
    return isInside(scopeRoot, target) || isInside(workspaceRoot, target);
  }

  private requestApproval(
    request: ToolExecutionRequest,
    mode: string,
    reason: string,
    toolCallId: ToolCallId,
    scopeRoot: string,
  ): Promise<GateResult> {
    const details: JsonObject = {
      kind: request.kind,
      toolName: request.toolName ?? request.kind,
      path: request.path ?? null,
      command: request.command ?? null,
      correlationId: toolCallId,
      permissionMode: mode,
    };
    if (request.input !== undefined) {
      details.input = request.input;
    }
    const title =
      request.summary?.trim() && request.summary.trim().length > 0
        ? request.summary.trim()
        : request.kind === "shell_command" && request.command
          ? `Run command: ${request.command}`
          : request.kind === "file_edit" && request.path
            ? `Edit file: ${request.path}`
            : `${request.toolName ?? request.kind} requires approval`;
    const approval = this.repo.createApproval({
      threadId: request.threadId,
      toolCallId,
      title,
      description: reason,
      details,
    });
    this.bus.publish("approval.requested", { approval });

    return new Promise<GateResult>((resolvePromise) => {
      this.pending.set(approval.id, {
        request,
        scopeRoot,
        resolve: resolvePromise,
      });
    });
  }

  resolveApproval(approvalId: ApprovalId, input: ResolveApprovalInput): ApprovalRequest {
    const approval = this.repo.getApproval(approvalId);
    if (!approval) throw notFound(`Approval ${approvalId} not found`);
    if (approval.status !== "pending") {
      throw conflict(`Approval ${approvalId} is already ${approval.status}`);
    }
    const { status, kind } = normalizeDecision(input.decision);
    const entry = this.pending.get(approvalId);
    let pattern: string | null = null;
    if (kind === "always_allow") {
      const raw = input.pattern?.trim();
      pattern =
        raw && raw.length > 0
          ? this.normalizePattern(raw, entry?.request, entry?.scopeRoot)
          : this.defaultPattern(entry?.request, approval, entry?.scopeRoot);
      if (!pattern) pattern = approval.toolCallId;
    }

    const resolved = this.repo.resolveApprovalDetailed(approvalId, {
      decision: status,
      note: input.note ?? null,
      resolutionKind: kind,
      resolutionPattern: pattern,
    });
    if (!resolved) throw notFound(`Approval ${approvalId} not found`);
    this.bus.publish("approval.resolved", { approval: resolved });

    if (entry) {
      this.pending.delete(approvalId);
      if (kind === "always_allow" && pattern) {
        this.grants.push({
          threadId: approval.threadId,
          kind: entry.request.kind,
          pattern,
        });
      }
      const allowed = status === "approved";
      const reason =
        kind === "always_allow"
          ? "Approved and always allowed for this session"
          : allowed
            ? "Approved by user"
            : "Denied by user";
      entry.resolve({
        allowed,
        outcome: allowed ? "approved" : "denied",
        approvalId,
        correlationId: entry.request.toolCallId ?? approval.toolCallId,
        toolCallId: approval.toolCallId,
        reason,
      });
    }
    return resolved;
  }

  private normalizePattern(
    raw: string,
    request: ToolExecutionRequest | undefined,
    scopeRoot: string | undefined,
  ): string {
    if (request?.kind === "file_edit" && !isAbsolute(raw) && scopeRoot) {
      return resolve(scopeRoot, raw);
    }
    return raw;
  }

  private defaultPattern(
    request: ToolExecutionRequest | undefined,
    approval: ApprovalRequest,
    scopeRoot: string | undefined,
  ): string | null {
    if (!request) return null;
    if (request.kind === "shell_command") {
      const command = (request.command ?? "").trim();
      if (command.length === 0) return null;
      return command.split(/\s+/)[0] ?? null;
    }
    if (request.kind === "file_edit") {
      const path = request.path;
      if (!path || path.length === 0) return null;
      const root = scopeRoot ?? process.cwd();
      const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
      return dirname(target);
    }
    return request.toolName ?? approval.toolCallId;
  }

  private hasGrant(request: ToolExecutionRequest, scopeRoot: string): boolean {
    return this.grants.some((grant) => {
      if (grant.threadId !== request.threadId) return false;
      if (grant.kind !== request.kind) return false;
      if (request.kind === "shell_command") {
        const command = (request.command ?? "").trim();
        if (command.length === 0) return false;
        if (command === grant.pattern) return true;
        if (command.startsWith(`${grant.pattern} `)) return true;
        const exe = command.split(/\s+/)[0] ?? "";
        return exe === grant.pattern;
      }
      if (request.kind === "file_edit") {
        const path = request.path;
        if (!path || path.length === 0) return false;
        const target = isAbsolute(path) ? resolve(path) : resolve(scopeRoot, path);
        const prefix = grant.pattern.endsWith(sep)
          ? grant.pattern
          : `${grant.pattern}${sep}`;
        return target === grant.pattern || target.startsWith(prefix);
      }
      return grant.pattern === (request.toolName ?? "");
    });
  }

  pendingCount(): number {
    return this.pending.size;
  }
}
