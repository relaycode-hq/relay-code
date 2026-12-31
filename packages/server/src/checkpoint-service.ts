import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Checkpoint, CheckpointId, ThreadId } from "@relay/shared";
import { badRequest, notFound } from "./errors";
import {
  getCurrentBranch,
  isGitRepository,
  RELAY_GIT_IDENTITY,
  runGit,
  tryGetHeadCommit,
} from "./git";
import { newId } from "./ids";
import type { Repository } from "./repository";
import {
  isInside,
  sanitizePathSegment,
} from "./worktree-manager";

export interface CreateCheckpointOptions {
  label?: string;
  checkpointId?: CheckpointId;
}

export interface RewindOptions {
  files?: boolean;
  conversation?: boolean;
}

export interface RewindResult {
  checkpoint: Checkpoint;
  filesRewound: boolean;
  conversationRewound: boolean;
  messagesRemoved: number;
}

function snapshotGitTree(dir: string, checkpointId: string, label: string): string {
  const tempDir = join(tmpdir(), `relay-snapshot-${checkpointId}`);
  mkdirSync(tempDir, { recursive: true });
  try {
    const env = {
      ...RELAY_GIT_IDENTITY,
      GIT_INDEX_FILE: join(tempDir, "index"),
    };
    const head = tryGetHeadCommit(dir);
    if (head) {
      runGit(["read-tree", "HEAD"], { cwd: dir, env });
    } else {
      runGit(["read-tree", "--empty"], { cwd: dir, env });
    }
    runGit(["add", "-A"], { cwd: dir, env });
    const tree = runGit(["write-tree"], { cwd: dir, env }).stdout.trim();
    const args = ["commit-tree", tree, "-m", `relay checkpoint: ${label}`];
    if (head) args.push("-p", head);
    const commit = runGit(args, { cwd: dir, env }).stdout.trim();
    if (commit.length === 0) {
      throw badRequest("Git did not return a snapshot commit");
    }
    runGit(["update-ref", `refs/relay/checkpoints/${checkpointId}`, commit], {
      cwd: dir,
      allowFailure: true,
    });
    return commit;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export class CheckpointService {
  private readonly snapshotsRoot: string;
  private readonly scratchRoot: string;

  constructor(
    private readonly repo: Repository,
    options: { relayHome: string },
  ) {
    this.snapshotsRoot = join(options.relayHome, "checkpoints");
    this.scratchRoot = join(options.relayHome, "scratch");
  }

  createTurnCheckpoint(
    threadId: ThreadId,
    options: CreateCheckpointOptions = {},
  ): Checkpoint {
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);
    const worktree = this.repo.getThreadWorktree(threadId);
    const targetDir = worktree?.path ?? workspace.rootPath;
    if (!existsSync(targetDir)) {
      throw badRequest(`Snapshot target does not exist: ${targetDir}`);
    }

    const id = options.checkpointId ?? newId("ckpt");
    const existingCount = this.repo.listCheckpoints({ threadId }).length;
    const label =
      options.label?.trim() && options.label.trim().length > 0
        ? options.label.trim()
        : `Before turn ${existingCount + 1}`;
    const messageIndex = this.repo.listMessages(threadId).length;

    const isScratchWorktree = worktree?.mode === "scratch";
    const isScratchWorkspace =
      !worktree && isInside(this.scratchRoot, workspace.rootPath);

    if (isScratchWorktree || isScratchWorkspace) {
      const snapshotPath = join(
        this.snapshotsRoot,
        sanitizePathSegment(threadId),
        id,
      );
      mkdirSync(snapshotPath, { recursive: true });
      cpSync(targetDir, snapshotPath, { recursive: true });
      return this.repo.createCheckpoint({
        id,
        threadId,
        workspaceId: thread.workspaceId,
        label,
        kind: "files",
        worktreePath: worktree?.path ?? null,
        branch: null,
        gitCommit: null,
        snapshotPath,
        messageIndex,
      });
    }

    if (isGitRepository(targetDir)) {
      const commit = snapshotGitTree(targetDir, id, label);
      return this.repo.createCheckpoint({
        id,
        threadId,
        workspaceId: thread.workspaceId,
        label,
        kind: "git",
        worktreePath: worktree?.path ?? null,
        branch: worktree?.branch ?? getCurrentBranch(targetDir),
        gitCommit: commit,
        snapshotPath: null,
        messageIndex,
      });
    }

    return this.repo.createCheckpoint({
      id,
      threadId,
      workspaceId: thread.workspaceId,
      label,
      kind: "conversation",
      worktreePath: worktree?.path ?? null,
      branch: null,
      gitCommit: null,
      snapshotPath: null,
      messageIndex,
    });
  }

  rewind(
    threadId: ThreadId,
    checkpointId: CheckpointId,
    options: RewindOptions = {},
  ): RewindResult {
    const files = options.files ?? true;
    const conversation = options.conversation ?? true;
    if (!files && !conversation) {
      throw badRequest("Rewind needs files or conversation (or both)");
    }
    const thread = this.repo.getThread(threadId);
    if (!thread) throw notFound(`Thread ${threadId} not found`);
    const checkpoint = this.repo.getCheckpoint(checkpointId);
    if (!checkpoint || checkpoint.threadId !== threadId) {
      throw notFound(`Checkpoint ${checkpointId} not found for thread ${threadId}`);
    }
    const workspace = this.repo.getWorkspace(thread.workspaceId);
    if (!workspace) throw notFound(`Workspace ${thread.workspaceId} not found`);

    let filesRewound = false;
    if (files) {
      if (checkpoint.kind === "conversation") {
        throw badRequest("Checkpoint has no file snapshot");
      }
      const targetDir = checkpoint.worktreePath ?? workspace.rootPath;
      if (!existsSync(targetDir)) {
        throw badRequest(`Rewind target does not exist: ${targetDir}`);
      }
      if (checkpoint.kind === "git") {
        if (!checkpoint.gitCommit) {
          throw badRequest("Git checkpoint has no commit to restore");
        }
        runGit(["reset", "--hard", checkpoint.gitCommit], { cwd: targetDir });
        runGit(["clean", "-fd"], { cwd: targetDir, allowFailure: true });
        filesRewound = true;
      } else {
        if (!checkpoint.snapshotPath || !existsSync(checkpoint.snapshotPath)) {
          throw notFound(`Checkpoint snapshot is missing: ${checkpoint.snapshotPath}`);
        }
        for (const name of readdirSync(targetDir)) {
          rmSync(join(targetDir, name), { recursive: true, force: true });
        }
        for (const name of readdirSync(checkpoint.snapshotPath)) {
          cpSync(join(checkpoint.snapshotPath, name), join(targetDir, name), {
            recursive: true,
          });
        }
        filesRewound = true;
      }
    }

    let messagesRemoved = 0;
    if (conversation) {
      messagesRemoved = this.repo.rewindMessages(threadId, checkpoint.messageIndex);
    }

    return {
      checkpoint,
      filesRewound,
      conversationRewound: conversation,
      messagesRemoved,
    };
  }
}
