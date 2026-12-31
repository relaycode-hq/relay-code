import type {
  AgentHandle,
  JsonObject,
  PermissionMode,
  ThreadId,
} from "@relay/shared";
import type { AgentRunner } from "./agent-runner";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import { newId, nowIso } from "./ids";
import type {
  DelegateInput,
  DelegationResult,
  OrchestratorService,
} from "./orchestrator";
import type { Repository } from "./repository";

export interface SchedulerOptions {
  maxConcurrency?: number;
  maxDepth?: number;
  autoRun?: boolean;
}

export type ScheduledTaskStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskExecutionResult {
  taskId: string;
  threadId: ThreadId;
  agentHandle: AgentHandle;
  ok: boolean;
  exitCode: number | null;
  error: string | null;
}

export interface ScheduledTaskSnapshot {
  id: string;
  threadId: ThreadId;
  parentThreadId: ThreadId | null;
  agentHandle: AgentHandle;
  prompt: string;
  depth: number;
  permissionMode: PermissionMode | null;
  status: ScheduledTaskStatus;
  execute: boolean;
  error: string | null;
  exitCode: number | null;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

interface InternalTask {
  id: string;
  threadId: ThreadId;
  parentThreadId: ThreadId | null;
  agentHandle: AgentHandle;
  prompt: string;
  depth: number;
  permissionMode: PermissionMode | null;
  execute: boolean;
  status: ScheduledTaskStatus;
  error: string | null;
  exitCode: number | null;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  metadata: JsonObject;
  onComplete: ((result: TaskExecutionResult) => void) | null;
}

export interface DelegateTaskInput extends DelegateInput {
  execute?: boolean;
  metadata?: JsonObject;
  onComplete?: (result: TaskExecutionResult) => void;
}

export interface SubmitTaskInput {
  threadId: ThreadId;
  agentHandle: string;
  prompt: string;
  execute?: boolean;
  metadata?: JsonObject;
  onComplete?: (result: TaskExecutionResult) => void;
}

export interface SchedulerDelegateResult extends DelegationResult {
  task: ScheduledTaskSnapshot;
  scheduled: boolean;
  queued: boolean;
}

export interface SchedulerStats {
  maxConcurrency: number;
  running: number;
  queued: number;
  completed: number;
  failed: number;
  total: number;
}

function snapshot(task: InternalTask): ScheduledTaskSnapshot {
  return {
    id: task.id,
    threadId: task.threadId,
    parentThreadId: task.parentThreadId,
    agentHandle: task.agentHandle,
    prompt: task.prompt,
    depth: task.depth,
    permissionMode: task.permissionMode,
    status: task.status,
    execute: task.execute,
    error: task.error,
    exitCode: task.exitCode,
    queuedAt: task.queuedAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
  };
}

export class TaskScheduler {
  readonly maxConcurrency: number;
  readonly maxDepth: number;
  private readonly autoRun: boolean;
  private readonly queue: InternalTask[] = [];
  private readonly running = new Map<string, InternalTask>();
  private readonly tasks: InternalTask[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private completedCount = 0;
  private failedCount = 0;

  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly runner: AgentRunner,
    private readonly orchestrator: OrchestratorService,
    options: SchedulerOptions = {},
  ) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.maxDepth = Math.max(1, options.maxDepth ?? 8);
    this.autoRun = options.autoRun ?? true;
  }

  delegate(input: DelegateTaskInput): SchedulerDelegateResult {
    const parent = this.repo.getThread(input.parentThreadId);
    if (!parent) throw notFound(`Thread ${input.parentThreadId} not found`);
    const depth = this.orchestrator.getThreadDepth(parent.id) + 1;
    if (depth > this.maxDepth) {
      throw badRequest(`Delegation depth limit reached (${this.maxDepth})`);
    }
    const delegation = this.orchestrator.createDelegation(input);
    const execute = input.execute ?? this.autoRun;
    const task: InternalTask = {
      id: newId("task"),
      threadId: delegation.thread.id,
      parentThreadId: delegation.parentThreadId,
      agentHandle: delegation.handle,
      prompt: delegation.prompt,
      depth: delegation.depth,
      permissionMode: delegation.permissionMode,
      execute,
      status: execute ? "queued" : "pending",
      error: null,
      exitCode: null,
      queuedAt: nowIso(),
      startedAt: null,
      completedAt: null,
      metadata: input.metadata ?? {},
      onComplete: input.onComplete ?? null,
    };
    this.tasks.push(task);
    if (execute) {
      this.queue.push(task);
      this.pump();
    }
    return {
      ...delegation,
      task: snapshot(task),
      scheduled: execute,
      queued: execute && task.status === "queued",
    };
  }

  submit(input: SubmitTaskInput): ScheduledTaskSnapshot {
    const thread = this.repo.getThread(input.threadId);
    if (!thread) throw notFound(`Thread ${input.threadId} not found`);
    const depth = this.orchestrator.getThreadDepth(thread.id);
    if (depth > this.maxDepth) {
      throw badRequest(`Delegation depth limit reached (${this.maxDepth})`);
    }
    const existing = this.tasks.find((task) => task.threadId === thread.id);
    const execute = input.execute ?? true;
    if (existing) {
      existing.onComplete = input.onComplete ?? existing.onComplete;
      existing.metadata = input.metadata ?? existing.metadata;
      if (execute && existing.status === "pending") {
        existing.execute = true;
        existing.status = "queued";
        this.queue.push(existing);
        this.pump();
      }
      return snapshot(existing);
    }
    const task: InternalTask = {
      id: newId("task"),
      threadId: thread.id,
      parentThreadId: thread.parentThreadId,
      agentHandle: thread.agentHandle,
      prompt: input.prompt,
      depth,
      permissionMode: thread.permissionMode,
      execute,
      status: execute ? "queued" : "pending",
      error: null,
      exitCode: null,
      queuedAt: nowIso(),
      startedAt: null,
      completedAt: null,
      metadata: input.metadata ?? {},
      onComplete: input.onComplete ?? null,
    };
    this.tasks.push(task);
    if (execute) {
      this.queue.push(task);
      this.pump();
    }
    return snapshot(task);
  }

  private pump(): void {
    while (this.running.size < this.maxConcurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.running.set(task.id, task);
      task.status = "running";
      task.startedAt = nowIso();
      this.bus.publish("task.started", {
        threadId: task.threadId,
        agentHandle: task.agentHandle,
        parentThreadId: task.parentThreadId,
      });
      void this.runner
        .run({
          agentHandle: task.agentHandle,
          threadId: task.threadId,
          prompt: task.prompt,
        })
        .then((exit) => {
          const ok = exit.code === 0;
          this.finishTask(task, {
            taskId: task.id,
            threadId: task.threadId,
            agentHandle: task.agentHandle,
            ok,
            exitCode: exit.code,
            error: ok ? null : `Agent exited with code ${exit.code}`,
          });
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          this.finishTask(task, {
            taskId: task.id,
            threadId: task.threadId,
            agentHandle: task.agentHandle,
            ok: false,
            exitCode: null,
            error: message,
          });
        });
    }
    this.checkIdle();
  }

  private finishTask(task: InternalTask, result: TaskExecutionResult): void {
    this.running.delete(task.id);
    task.completedAt = nowIso();
    task.exitCode = result.exitCode;
    task.error = result.error;
    if (result.ok) {
      task.status = "completed";
      this.completedCount += 1;
      this.bus.publish("task.completed", {
        threadId: task.threadId,
        agentHandle: task.agentHandle,
        exitCode: result.exitCode,
      });
    } else {
      task.status = "failed";
      this.failedCount += 1;
      this.bus.publish("task.failed", {
        threadId: task.threadId,
        agentHandle: task.agentHandle,
        error: result.error ?? "Task failed",
      });
    }
    if (task.onComplete) {
      try {
        task.onComplete(result);
      } catch {
        void 0;
      }
    }
    this.checkIdle();
    this.pump();
  }

  private checkIdle(): void {
    if (this.running.size === 0 && this.queue.length === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  waitIdle(): Promise<void> {
    if (this.running.size === 0 && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  stats(): SchedulerStats {
    return {
      maxConcurrency: this.maxConcurrency,
      running: this.running.size,
      queued: this.queue.length,
      completed: this.completedCount,
      failed: this.failedCount,
      total: this.tasks.length,
    };
  }

  listTasks(): ScheduledTaskSnapshot[] {
    return this.tasks.map(snapshot);
  }

  getTask(threadId: ThreadId): ScheduledTaskSnapshot | null {
    const task = [...this.tasks]
      .reverse()
      .find((item) => item.threadId === threadId);
    return task ? snapshot(task) : null;
  }

  cancelQueued(threadId?: ThreadId): number {
    let cancelled = 0;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const task = this.queue[i];
      if (threadId !== undefined && task.threadId !== threadId) continue;
      this.queue.splice(i, 1);
      task.status = "cancelled";
      task.completedAt = nowIso();
      cancelled += 1;
    }
    this.checkIdle();
    return cancelled;
  }
}
