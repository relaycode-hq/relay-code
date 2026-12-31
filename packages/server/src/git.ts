import type { DiffKind } from "@relay/shared";

export type GitErrorCode =
  | "not_found"
  | "not_a_repo"
  | "command_failed"
  | "dirty_working_tree"
  | "merge_conflict"
  | "detached_head"
  | "wrong_branch"
  | "branch_exists"
  | "worktree_exists"
  | "no_commits";

export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly details: {
    command?: string[];
    exitCode?: number | null;
    stderr?: string;
    conflicts?: string[];
  };

  constructor(
    code: GitErrorCode,
    message: string,
    details: GitError["details"] = {},
  ) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.details = details;
  }
}

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunGitOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  allowFailure?: boolean;
}

function buildEnv(overrides?: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of [process.env, { GIT_TERMINAL_PROMPT: "0" }, overrides ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function classifyGitFailure(args: string[], result: GitResult): GitError {
  const stderr = result.stderr.trim();
  const lower = stderr.toLowerCase();
  const details = {
    command: ["git", ...args],
    exitCode: result.exitCode,
    stderr,
  };
  const isWorktreeAdd = args[0] === "worktree" && args[1] === "add";
  if (lower.includes("already a branch named") || lower.includes("already exists") && lower.includes("branch")) {
    return new GitError("branch_exists", `Git branch already exists: ${stderr}`, details);
  }
  if (isWorktreeAdd && (lower.includes("already checked out") || lower.includes("already exists"))) {
    return new GitError("worktree_exists", `Git worktree already exists: ${stderr}`, details);
  }
  if (lower.includes("not a git repository")) {
    return new GitError("not_a_repo", `Not a Git repository: ${stderr}`, details);
  }
  if (lower.includes("needed a single revision") || lower.includes("unknown revision")) {
    return new GitError("no_commits", `Git revision not found: ${stderr}`, details);
  }
  return new GitError(
    "command_failed",
    `git ${args.slice(0, 2).join(" ")} failed: ${stderr || `exit code ${result.exitCode}`}`,
    details,
  );
}

export function runGit(args: string[], options: RunGitOptions): GitResult {
  let proc: ReturnType<typeof Bun.spawnSync>;
  try {
    proc = Bun.spawnSync(["git", ...args], {
      cwd: options.cwd,
      env: buildEnv(options.env),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new GitError("not_found", `Could not run git: ${String(error)}`, {
      command: ["git", ...args],
    });
  }
  const decoder = new TextDecoder();
  const stdout = proc.stdout ? decoder.decode(proc.stdout) : "";
  const stderr = proc.stderr ? decoder.decode(proc.stderr) : "";
  const result: GitResult = {
    exitCode: proc.exitCode ?? 1,
    stdout,
    stderr,
  };
  if (result.exitCode !== 0 && !options.allowFailure) {
    throw classifyGitFailure(args, result);
  }
  return result;
}

export function isGitRepository(dir: string): boolean {
  const result = runGit(["rev-parse", "--is-inside-work-tree"], {
    cwd: dir,
    allowFailure: true,
  });
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

export function getRepoRoot(dir: string): string {
  const result = runGit(["rev-parse", "--show-toplevel"], { cwd: dir });
  return result.stdout.trim();
}

export function tryGetHeadCommit(dir: string): string | null {
  const result = runGit(["rev-parse", "--verify", "HEAD"], {
    cwd: dir,
    allowFailure: true,
  });
  if (result.exitCode !== 0) return null;
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

export function getHeadCommit(dir: string): string {
  const sha = tryGetHeadCommit(dir);
  if (!sha) {
    throw new GitError("no_commits", "Repository has no commits yet");
  }
  return sha;
}

export function getCurrentBranch(dir: string): string | null {
  const result = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd: dir,
    allowFailure: true,
  });
  if (result.exitCode !== 0) return null;
  const branch = result.stdout.trim();
  return branch.length > 0 ? branch : null;
}

export function isDetachedHead(dir: string): boolean {
  return getCurrentBranch(dir) === null;
}

export function isWorkingTreeDirty(dir: string): boolean {
  const result = runGit(["status", "--porcelain"], { cwd: dir });
  return result.stdout.trim().length > 0;
}

export function branchExists(dir: string, branch: string): boolean {
  const result = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: dir,
    allowFailure: true,
  });
  return result.exitCode === 0;
}

export function revParse(dir: string, ref: string): string {
  const result = runGit(["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: dir,
    allowFailure: true,
  });
  if (result.exitCode !== 0) {
    throw new GitError("no_commits", `Git revision not found: ${ref}`, {
      command: ["git", "rev-parse", "--verify", `${ref}^{commit}`],
      stderr: result.stderr.trim(),
    });
  }
  return result.stdout.trim();
}

export type DiffScope = "unstaged" | "staged" | "all";

export interface ChangedEntry {
  path: string;
  oldPath: string | null;
  kind: DiffKind;
  untracked: boolean;
}

function mapStatus(status: string): DiffKind {
  const flag = status[0];
  if (flag === "A") return "added";
  if (flag === "D") return "deleted";
  if (flag === "R") return "renamed";
  return "modified";
}

export function changedEntries(dir: string, scope: DiffScope = "all"): ChangedEntry[] {
  const hasHead = tryGetHeadCommit(dir) !== null;
  let args: string[];
  if (scope === "unstaged") {
    args = ["diff", "--name-status", "-M"];
  } else if (scope === "staged") {
    args = ["diff", "--cached", "--name-status", "-M"];
  } else {
    args = hasHead
      ? ["diff", "--name-status", "-M", "HEAD"]
      : ["diff", "--cached", "--name-status", "-M"];
  }
  const result = runGit(args, { cwd: dir });
  const entries: ChangedEntry[] = [];
  for (const line of result.stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    const kind = mapStatus(status);
    if (kind === "renamed") {
      const oldPath = parts[1] ?? null;
      const path = parts[2] ?? parts[1] ?? "";
      if (path.length > 0) {
        entries.push({ path, oldPath, kind, untracked: false });
      }
    } else {
      const path = parts[1] ?? "";
      if (path.length > 0) {
        entries.push({ path, oldPath: null, kind, untracked: false });
      }
    }
  }
  if (scope === "all") {
    const untracked = runGit(["ls-files", "--others", "--exclude-standard"], {
      cwd: dir,
    });
    for (const line of untracked.stdout.split("\n")) {
      const path = line.trim();
      if (path.length === 0) continue;
      if (entries.some((entry) => entry.path === path)) continue;
      entries.push({ path, oldPath: null, kind: "added", untracked: true });
    }
  }
  return entries;
}

export function filePatchFor(
  dir: string,
  scope: DiffScope,
  entry: ChangedEntry,
): string {
  if (entry.untracked) {
    const result = runGit(
      ["diff", "--no-index", "--", "/dev/null", entry.path],
      { cwd: dir, allowFailure: true },
    );
    return result.stdout;
  }
  const hasHead = tryGetHeadCommit(dir) !== null;
  let args: string[];
  if (scope === "staged") {
    args = ["diff", "--cached", "--", entry.path];
  } else if (scope === "all" && hasHead) {
    args = ["diff", "HEAD", "--", entry.path];
  } else if (scope === "all") {
    args = ["diff", "--cached", "--", entry.path];
  } else {
    args = ["diff", "--", entry.path];
  }
  return runGit(args, { cwd: dir }).stdout;
}

export function countPatchStats(patch: string): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

export const RELAY_GIT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "Relay",
  GIT_AUTHOR_EMAIL: "relay@localhost",
  GIT_COMMITTER_NAME: "Relay",
  GIT_COMMITTER_EMAIL: "relay@localhost",
};
