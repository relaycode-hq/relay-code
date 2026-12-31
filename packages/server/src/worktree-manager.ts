import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  parseDiff,
  type Diff,
  type DiffKind,
  type ThreadId,
  type ThreadWorktree,
  type Workspace,
} from "@relay/shared";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import {
  branchExists,
  changedEntries,
  countPatchStats,
  filePatchFor,
  getCurrentBranch,
  getHeadCommit,
  getRepoRoot,
  GitError,
  isGitRepository,
  isWorkingTreeDirty,
  revParse,
  runGit,
  tryGetHeadCommit,
  type DiffScope,
} from "./git";
import { newId, nowIso } from "./ids";
import type { Repository } from "./repository";

export interface FileDiffStat {
  path: string;
  oldPath: string | null;
  kind: DiffKind;
  additions: number;
  deletions: number;
  untracked: boolean;
}

export interface ScopedDiff {
  scope: DiffScope;
  patch: string;
  files: FileDiffStat[];
  untracked: string[];
  insertions: number;
  deletions: number;
}

export interface ProvisionOptions {
  baseRef?: string;
  branch?: string;
}

export interface RevertOptions {
  paths?: string[];
  includeUntracked?: boolean;
}

export interface MergeBackOptions {
  message?: string;
  targetBranch?: string;
  cleanup?: boolean;
}

export interface MergeResult {
  merged: true;
  targetBranch: string;
  branch: string;
  commit: string;
}

export interface RemoveWorktreeOptions {
  force?: boolean;
  deleteBranch?: boolean;
}

export function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "item";
}

export function sanitizeBranchSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "") || "thread";
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveInside(root: string, path: string): string {
  const resolved = isAbsolute(path) ? resolve(path) : resolve(root, path);
  if (!isInside(root, resolved)) {
    throw badRequest(`Path ${path} is outside the workspace`);
  }
  return resolved;
}

export function createScratchWorkspace(
  repo: Repository,
  relayHome: string,
  name: string,
): Workspace {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw badRequest("Scratch workspace name cannot be empty");
  const id = newId("ws");
  const slug = sanitizePathSegment(trimmed.toLowerCase()).slice(0, 32);
  const rootPath = join(relayHome, "scratch", `${slug}-${id.slice(-8)}`);
  mkdirSync(rootPath, { recursive: true });
  return repo.createWorkspace({ id, name: trimmed, rootPath });
}

function ensureDirExists(path: string, message: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new GitError("not_a_repo", message);
  }
}

export class WorktreeManager {
  private readonly worktreesRoot: string;

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus | null,
    options: { relayHome: string },
  ) {
    this.worktreesRoot = join(options.relayHome, "worktrees");
  }

  provision(threadId: ThreadId, options: ProvisionOptions = {}): ThreadWorktree {
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);

    const existing = this.repo.getThreadWorktree(threadId);
    if (existing && existsSync(existing.path)) return existing;
    if (existing) this.repo.deleteThreadWorktree(threadId);

    if (!isGitRepository(workspace.rootPath)) {
      const path = join(this.worktreesRoot, "scratch", sanitizePathSegment(threadId));
      mkdirSync(path, { recursive: true });
      const record = this.repo.createThreadWorktree({
        threadId,
        workspaceId: workspace.id,
        path,
        branch: null,
        baseRef: null,
        baseCommit: null,
        mode: "scratch",
      });
      this.publishUpdated(record);
      return record;
    }

    const repoRoot = getRepoRoot(workspace.rootPath);
    const baseCommit = options.baseRef
      ? revParse(repoRoot, options.baseRef)
      : tryGetHeadCommit(repoRoot);
    if (!baseCommit) {
      throw new GitError("no_commits", "Repository has no commits to branch from");
    }
    const currentBranch = getCurrentBranch(repoRoot);
    const baseRef = options.baseRef ?? currentBranch ?? baseCommit;
    const branch =
      options.branch !== undefined
        ? sanitizeBranchSegment(options.branch)
        : `relay/thread/${sanitizeBranchSegment(threadId)}`;
    if (branch.length === 0 || branch.startsWith("/") || branch.endsWith("/")) {
      throw badRequest(`Invalid branch name: ${options.branch ?? branch}`);
    }
    if (branchExists(repoRoot, branch)) {
      throw new GitError("branch_exists", `Git branch ${branch} already exists`);
    }
    const path = join(
      this.worktreesRoot,
      sanitizePathSegment(workspace.id),
      sanitizePathSegment(threadId),
    );
    if (existsSync(path)) {
      throw new GitError("worktree_exists", `Worktree path already exists: ${path}`);
    }
    mkdirSync(join(this.worktreesRoot, sanitizePathSegment(workspace.id)), {
      recursive: true,
    });
    runGit(["worktree", "add", "-b", branch, path, baseCommit], { cwd: repoRoot });

    const record = this.repo.createThreadWorktree({
      threadId,
      workspaceId: workspace.id,
      path,
      branch,
      baseRef,
      baseCommit,
      mode: "git",
    });
    this.publishUpdated(record);
    return record;
  }

  private publishUpdated(record: ThreadWorktree): void {
    if (!this.bus) return;
    this.bus.publish("worktree.updated", {
      workspaceId: record.workspaceId,
      threadId: record.threadId,
      worktreePath: record.path,
      branch: record.branch,
    });
  }

  get(threadId: ThreadId): ThreadWorktree | null {
    return this.repo.getThreadWorktree(threadId);
  }

  require(threadId: ThreadId): ThreadWorktree {
    const record = this.repo.getThreadWorktree(threadId);
    if (!record) throw notFound(`Thread ${threadId} has no worktree`);
    ensureDirExists(record.path, `Worktree path is missing: ${record.path}`);
    return record;
  }

  private requireGitWorktree(threadId: ThreadId): ThreadWorktree {
    const record = this.require(threadId);
    if (record.mode !== "git") {
      throw badRequest("This thread uses a scratch worktree and has no Git state");
    }
    return record;
  }

  diff(threadId: ThreadId, scope: DiffScope = "all"): ScopedDiff {
    const record = this.require(threadId);
    if (record.mode === "scratch") {
      const files = this.listScratchFiles(record.path);
      return {
        scope,
        patch: "",
        files: [],
        untracked: files,
        insertions: 0,
        deletions: 0,
      };
    }
    const entries = changedEntries(record.path, scope);
    const files: FileDiffStat[] = [];
    const patches: string[] = [];
    const untracked: string[] = [];
    let insertions = 0;
    let deletions = 0;
    for (const entry of entries) {
      const patch = filePatchFor(record.path, scope, entry);
      const stats = countPatchStats(patch);
      insertions += stats.additions;
      deletions += stats.deletions;
      if (entry.untracked) untracked.push(entry.path);
      files.push({
        path: entry.path,
        oldPath: entry.oldPath,
        kind: entry.kind,
        additions: stats.additions,
        deletions: stats.deletions,
        untracked: entry.untracked,
      });
      if (patch.length > 0) {
        patches.push(patch.endsWith("\n") ? patch : `${patch}\n`);
      }
    }
    return {
      scope,
      patch: patches.join(""),
      files,
      untracked,
      insertions,
      deletions,
    };
  }

  buildSharedDiffs(threadId: ThreadId, scope: DiffScope = "all"): Diff[] {
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const record = this.require(threadId);
    if (record.mode === "scratch") return [];
    const entries = changedEntries(record.path, scope);
    const diffs: Diff[] = [];
    for (const entry of entries) {
      const patch = filePatchFor(record.path, scope, entry);
      const stats = countPatchStats(patch);
      diffs.push(
        parseDiff({
          id: newId("diff"),
          workspaceId: thread.workspaceId,
          threadId,
          path: entry.path,
          oldPath: entry.oldPath,
          kind: entry.kind,
          patch,
          additions: stats.additions,
          deletions: stats.deletions,
          createdAt: nowIso(),
        }),
      );
    }
    return diffs;
  }

  private listScratchFiles(root: string): string[] {
    const out: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = prefix.length > 0 ? `${prefix}/${name}` : name;
        if (statSync(full).isDirectory()) walk(full, rel);
        else out.push(rel);
      }
    };
    if (existsSync(root)) walk(root, "");
    return out.sort();
  }

  stage(threadId: ThreadId, paths?: string[]): { staged: string[] } {
    const record = this.requireGitWorktree(threadId);
    const targets =
      paths && paths.length > 0
        ? paths.map((path) => this.toRelative(record.path, path))
        : ["."];
    runGit(["add", "--", ...targets], { cwd: record.path });
    return { staged: targets };
  }

  private toRelative(root: string, path: string): string {
    const resolved = resolveInside(root, path);
    const rel = relative(resolve(root), resolved);
    if (rel.length === 0) return ".";
    return rel.split(sep).join("/");
  }

  revert(threadId: ThreadId, options: RevertOptions = {}): { reverted: string[] } {
    const record = this.require(threadId);
    if (record.mode === "scratch") {
      if (!options.paths || options.paths.length === 0) {
        if (!options.includeUntracked) {
          throw badRequest("Scratch revert needs explicit paths or includeUntracked");
        }
        this.clearDirectory(record.path);
        return { reverted: ["*"] };
      }
      const reverted: string[] = [];
      for (const path of options.paths) {
        const target = resolveInside(record.path, path);
        rmSync(target, { recursive: true, force: true });
        reverted.push(this.toRelative(record.path, path));
      }
      return { reverted };
    }

    if (tryGetHeadCommit(record.path) === null) {
      throw new GitError("no_commits", "Repository has no commits to restore from");
    }
    const reverted: string[] = [];
    if (options.paths && options.paths.length > 0) {
      for (const path of options.paths) {
        const rel = this.toRelative(record.path, path);
        const target = resolveInside(record.path, path);
        const untracked = runGit(
          ["ls-files", "--others", "--exclude-standard", "--", rel],
          { cwd: record.path },
        ).stdout.trim();
        if (untracked.length > 0) {
          rmSync(target, { recursive: true, force: true });
        } else {
          runGit(
            ["restore", "--source=HEAD", "--staged", "--worktree", "--", rel],
            { cwd: record.path },
          );
        }
        reverted.push(rel);
      }
      return { reverted };
    }

    runGit(["restore", "--source=HEAD", "--staged", "--worktree", "--", "."], {
      cwd: record.path,
    });
    reverted.push(".");
    if (options.includeUntracked) {
      runGit(["clean", "-fd"], { cwd: record.path });
      reverted.push("untracked");
    }
    return { reverted };
  }

  private clearDirectory(dir: string): void {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      return;
    }
    for (const name of readdirSync(dir)) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }

  mergeBack(threadId: ThreadId, options: MergeBackOptions = {}): MergeResult {
    const record = this.requireGitWorktree(threadId);
    if (!record.branch) {
      throw badRequest("Worktree has no branch to merge");
    }
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);
    const repoRoot = getRepoRoot(workspace.rootPath);
    const currentBranch = getCurrentBranch(repoRoot);
    if (currentBranch === null) {
      throw new GitError(
        "detached_head",
        "Cannot merge into a detached HEAD. Check out the target branch first.",
      );
    }
    const targetBranch = options.targetBranch ?? record.baseRef ?? currentBranch;
    if (targetBranch !== currentBranch) {
      throw new GitError(
        "wrong_branch",
        `Target branch ${targetBranch} is not checked out (current branch: ${currentBranch})`,
      );
    }
    if (isWorkingTreeDirty(repoRoot)) {
      throw new GitError(
        "dirty_working_tree",
        "Main working tree has uncommitted changes. Commit or stash them before merging.",
      );
    }

    if (isWorkingTreeDirty(record.path)) {
      runGit(["add", "-A"], { cwd: record.path });
      const message = options.message ?? `Relay work for ${thread.title}`;
      const commit = runGit(["commit", "-m", message], {
        cwd: record.path,
        allowFailure: true,
      });
      if (commit.exitCode !== 0 && !commit.stdout.includes("nothing to commit")) {
        const stderr = commit.stderr.trim();
        if (!stderr.includes("nothing to commit")) {
          throw new GitError(
            "command_failed",
            `Could not commit worktree changes: ${stderr}`,
            { stderr, exitCode: commit.exitCode },
          );
        }
      }
    }

    const headBranch = getHeadCommit(record.path);
    const mergeMessage = options.message ?? `Merge ${record.branch}`;
    const merge = runGit(
      ["merge", "--no-ff", record.branch, "-m", mergeMessage],
      { cwd: repoRoot, allowFailure: true },
    );
    if (merge.exitCode !== 0) {
      const unmerged = runGit(
        ["diff", "--name-only", "--diff-filter=U"],
        { cwd: repoRoot, allowFailure: true },
      )
        .stdout.split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (unmerged.length > 0) {
        runGit(["merge", "--abort"], { cwd: repoRoot, allowFailure: true });
        throw new GitError(
          "merge_conflict",
          `Merge conflict in: ${unmerged.join(", ")}. The merge was aborted.`,
          { conflicts: unmerged, stderr: merge.stderr.trim() },
        );
      }
      throw new GitError(
        "command_failed",
        `git merge failed: ${merge.stderr.trim() || `exit code ${merge.exitCode}`}`,
        { stderr: merge.stderr.trim(), exitCode: merge.exitCode },
      );
    }
    runGit(["update-ref", `refs/relay/merged/${sanitizePathSegment(threadId)}`, headBranch], {
      cwd: repoRoot,
      allowFailure: true,
    });
    const commit = getHeadCommit(repoRoot);
    if (options.cleanup) {
      this.remove(threadId, { force: true, deleteBranch: true });
    }
    return {
      merged: true,
      targetBranch,
      branch: record.branch,
      commit,
    };
  }

  remove(threadId: ThreadId, options: RemoveWorktreeOptions = {}): void {
    const record = this.repo.getThreadWorktree(threadId);
    if (!record) throw notFound(`Thread ${threadId} has no worktree`);
    if (record.mode === "scratch") {
      rmSync(record.path, { recursive: true, force: true });
      this.repo.deleteThreadWorktree(threadId);
      return;
    }
    const thread = this.repo.getThread(threadId);
    if (!thread) {
      this.repo.deleteThreadWorktree(threadId);
      return;
    }
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);
    const repoRoot = getRepoRoot(workspace.rootPath);
    if (existsSync(record.path)) {
      const args = options.force
        ? ["worktree", "remove", "--force", record.path]
        : ["worktree", "remove", record.path];
      const result = runGit(args, { cwd: repoRoot, allowFailure: true });
      if (result.exitCode !== 0) {
        const stderr = result.stderr.trim();
        if (stderr.toLowerCase().includes("modified") || stderr.toLowerCase().includes("untracked")) {
          throw new GitError(
            "dirty_working_tree",
            "Worktree has uncommitted changes. Use force to remove it.",
            { stderr },
          );
        }
        runGit(["worktree", "prune"], { cwd: repoRoot, allowFailure: true });
      }
    } else {
      runGit(["worktree", "prune"], { cwd: repoRoot, allowFailure: true });
    }
    if (options.deleteBranch && record.branch) {
      runGit(["branch", "-D", record.branch], { cwd: repoRoot, allowFailure: true });
    }
    this.repo.deleteThreadWorktree(threadId);
  }
}

