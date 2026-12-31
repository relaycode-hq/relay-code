import type {
  AgentHandle,
  AgentProfile,
  Thread,
  ThreadId,
} from "@relay/shared";
import { badRequest, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import type { Repository } from "./repository";
import type { TaskScheduler } from "./scheduler";

export const MENTION_PATTERN = /(?<![\w@])@([a-z][a-z0-9_-]{0,31})/g;

export interface ParsedMention {
  handle: AgentHandle;

  instruction: string;
}

export interface ParsedPrompt {
  prompt: string;
  mentions: ParsedMention[];
}

export function parseMentions(prompt: string): ParsedPrompt {
  const matches = [...prompt.matchAll(MENTION_PATTERN)];
  if (matches.length === 0) return { prompt, mentions: [] };

  const preamble = prompt.slice(0, matches[0].index).trim();
  const merged = new Map<AgentHandle, string[]>();
  const order: AgentHandle[] = [];

  matches.forEach((match, index) => {
    const handle = `@${match[1]}` as AgentHandle;
    const start = match.index + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : prompt.length;
    let instruction = prompt.slice(start, end).trim();
    if (index === 0 && preamble.length > 0) {
      instruction = instruction.length > 0 ? `${preamble} ${instruction}` : preamble;
    }
    if (!merged.has(handle)) {
      merged.set(handle, []);
      order.push(handle);
    }
    if (instruction.length > 0) {
      merged.get(handle)!.push(instruction);
    }
  });

  return {
    prompt,
    mentions: order.map((handle) => ({
      handle,
      instruction: merged.get(handle)!.join("\n\n"),
    })),
  };
}

export class MentionResolutionError extends Error {
  readonly unknown: string[];

  constructor(unknown: string[]) {
    super(`Unknown agent handle(s): ${unknown.join(", ")}`);
    this.name = "MentionResolutionError";
    this.unknown = unknown;
  }
}

export interface ResolvedMention {
  handle: AgentHandle;
  profile: AgentProfile;
  instruction: string;
}

export function resolveMentions(
  parsed: ParsedPrompt,
  profiles: Iterable<AgentProfile>,
): ResolvedMention[] {
  const byHandle = new Map<string, AgentProfile>();
  for (const profile of profiles) byHandle.set(profile.handle, profile);

  const unknown: string[] = [];
  const resolved: ResolvedMention[] = [];
  for (const mention of parsed.mentions) {
    const profile = byHandle.get(mention.handle);
    if (!profile) {
      unknown.push(mention.handle);
      continue;
    }
    resolved.push({
      handle: mention.handle,
      profile,
      instruction: mention.instruction,
    });
  }
  if (unknown.length > 0) throw new MentionResolutionError(unknown);
  return resolved;
}

export interface DispatchedTask {
  handle: AgentHandle;

  threadId: ThreadId;

  childThreadId: ThreadId | null;
  instruction: string;
  title: string;
  scheduled?: boolean;
  taskId?: string;
}

export interface DispatchResult {
  parentThreadId: ThreadId;
  tasks: DispatchedTask[];
}

export interface DispatchOptions {
  scheduler?: TaskScheduler;
  execute?: boolean;
  maxDepth?: number;
}

function threadDepth(repo: Repository, threadId: ThreadId): number {
  let depth = 0;
  let current = repo.getThread(threadId);
  const seen = new Set<string>();
  while (current && current.parentThreadId) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    depth += 1;
    current = repo.getThread(current.parentThreadId);
  }
  return depth;
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, max - 1).trimEnd()}…`;
}

export function dispatchPrompt(
  repo: Repository,
  bus: EventBus,
  parentThreadId: ThreadId,
  prompt: string,
  options: DispatchOptions = {},
): DispatchResult {
  const parent = repo.getThread(parentThreadId);
  if (!parent) throw notFound(`Thread ${parentThreadId} not found`);
  const maxDepth = options.maxDepth ?? options.scheduler?.maxDepth ?? 8;
  const parentDepth = threadDepth(repo, parent.id);

  const parsed = parseMentions(prompt);
  const tasks: DispatchedTask[] = [];

  if (parsed.mentions.length === 0) {
    const content = prompt.trim();
    if (content.length === 0) {
      throw badRequest("Prompt cannot be empty");
    }
    repo.createMessage({ threadId: parent.id, role: "user", content });
    tasks.push({
      handle: parent.agentHandle,
      threadId: parent.id,
      childThreadId: null,
      instruction: content,
      title: truncate(content, 60) || "Prompt",
    });
    return { parentThreadId: parent.id, tasks };
  }

  if (parentDepth + 1 > maxDepth) {
    throw badRequest(`Delegation depth limit reached (${maxDepth})`);
  }
  const resolved = resolveMentions(parsed, repo.listAgents());
  for (const target of resolved) {
    const instruction = target.instruction || parsed.prompt.trim();
    const title = `@${target.handle.slice(1)}: ${truncate(instruction, 60) || "Task"}`;
    const child: Thread = repo.createThread({
      workspaceId: parent.workspaceId,
      parentThreadId: parent.id,
      spawnedByToolCallId: null,
      title,
      agentHandle: target.handle,
      interactionMode: parent.interactionMode,
      permissionMode: parent.permissionMode,
    });
    repo.createMessage({
      threadId: child.id,
      role: "user",
      content: instruction,
    });
    bus.publish("thread.spawned", {
      thread: child,
      parentThreadId: parent.id,
      spawnedByToolCallId: null,
    });
    let scheduled = false;
    let taskId: string | undefined;
    if (options.scheduler) {
      bus.publish("task.delegated", {
        parentThreadId: parent.id,
        childThreadId: child.id,
        fromAgent: parent.agentHandle,
        toAgent: target.handle,
        instruction,
        title,
        depth: parentDepth + 1,
        permissionMode: child.permissionMode,
      });
      if (options.execute) {
        const task = options.scheduler.submit({
          threadId: child.id,
          agentHandle: target.handle,
          prompt: instruction,
          execute: true,
        });
        scheduled = true;
        taskId = task.id;
      }
    }
    tasks.push({
      handle: target.handle,
      threadId: child.id,
      childThreadId: child.id,
      instruction,
      title,
      scheduled,
      taskId,
    });
  }

  return { parentThreadId: parent.id, tasks };
}
