import {
  INTERACTION_MODES,
  PERMISSION_MODES,
  type AgentHandle,
  type InteractionMode,
  type JsonObject,
  type JsonValue,
  type PermissionMode,
  type Pipeline,
  type PipelineArtifact,
  type PipelineHandoffRule,
  type PipelineHandoffType,
  type PipelineRun,
  type PipelineRunStatus,
  type PipelineStage,
  type PipelineStageState,
  type ThreadId,
  type WorkspaceId,
} from "@relay/shared";
import { badRequest, conflict, notFound } from "./errors";
import type { EventBus } from "./event-bus";
import { newId, nowIso } from "./ids";
import {
  effectivePermissionMode,
  type OrchestratorService,
} from "./orchestrator";
import { normalizeHandle } from "./registry";
import type { Repository } from "./repository";
import type { TaskExecutionResult, TaskScheduler } from "./scheduler";
import type { WorktreeManager } from "./worktree-manager";

export interface PipelineStageInput {
  id?: string;
  stageId?: string;
  key?: string;
  name?: string;
  title?: string;
  label?: string;
  agent?: string;
  agentHandle?: string;
  handle?: string;
  alias?: string;
  agentAlias?: string;
  assignee?: string;
  prompt?: string;
  promptTemplate?: string;
  template?: string;
  instruction?: string;
  message?: string;
  handoff?: unknown;
  handoffRule?: unknown;
  rule?: unknown;
  artifactKind?: string | null;
  outputKind?: string | null;
  produces?: string | null;
  output?: string | null;
  permissionMode?: PermissionMode | null;
  interactionMode?: InteractionMode | null;
}

export interface PipelineInput {
  workspaceId?: WorkspaceId | null;
  name?: string;
  description?: string;
  stages?: PipelineStageInput[];
}

export interface StartRunInput {
  workspaceId?: WorkspaceId;
  threadId?: ThreadId;
  rootThreadId?: ThreadId;
  parentThreadId?: ThreadId;
  input?: string;
  prompt?: string;
  task?: string;
  instruction?: string;
  permissionMode?: PermissionMode;
  interactionMode?: InteractionMode;
  execute?: boolean;
  autoRun?: boolean;
  autoExecute?: boolean;
  context?: JsonValue;
  artifacts?: JsonValue;
}

export interface PipelineArtifactInput {
  kind?: string;
  content?: string;
  data?: JsonValue | null;
}

export interface CompleteStageInput {
  output?: string;
  result?: string;
  status?: "completed" | "failed";
  error?: string;
  artifacts?: PipelineArtifactInput[];
  outputKind?: string;
}

export interface AdvanceRunInput extends CompleteStageInput {
  stageIndex?: number;
  nextStageIndex?: number;
  approve?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function slug(value: string, fallback: string): string {
  const slugged = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slugged.length > 0 ? slugged : fallback;
}

function normalizeHandoffType(raw: unknown): PipelineHandoffType {
  if (typeof raw !== "string") return "always";
  const value = raw.trim().toLowerCase();
  if (value === "always" || value === "next") return "always";
  if (value === "on_success" || value === "success" || value === "completed") {
    return "on_success";
  }
  if (value === "on_failure" || value === "failure" || value === "failed") {
    return "on_failure";
  }
  if (value === "manual") return "manual";
  if (value === "conditional" || value === "condition") return "conditional";
  return "always";
}

function normalizeHandoffRule(raw: unknown): PipelineHandoffRule {
  let type: PipelineHandoffType = "always";
  let nextStageId: string | null = null;
  let onFailureStageId: string | null = null;
  let passArtifacts: string[] = [];
  let condition: string | null = null;
  let requireApproval = false;

  if (typeof raw === "string") {
    if (raw.trim().toLowerCase() === "approval") {
      type = "always";
      requireApproval = true;
    } else if (raw.trim().toLowerCase() === "required") {
      type = "manual";
    } else {
      type = normalizeHandoffType(raw);
    }
  } else if (isRecord(raw)) {
    const rawType = raw.type ?? raw.when ?? raw.on ?? raw.mode;
    if (typeof rawType === "string") {
      if (rawType.trim().toLowerCase() === "approval") {
        type = "always";
        requireApproval = true;
      } else {
        type = normalizeHandoffType(rawType);
        if (
          type === "always" &&
          rawType.trim().toLowerCase() !== "always" &&
          rawType.trim().toLowerCase() !== "next" &&
          rawType.trim().length > 0 &&
          raw.condition === undefined
        ) {
          condition = rawType;
          type = "conditional";
        }
      }
    }
    const next =
      raw.nextStageId ??
      raw.nextStage ??
      raw.next ??
      raw.onSuccess ??
      raw.onSuccessStageId ??
      raw.onSuccessStage ??
      raw.to ??
      null;
    if (typeof next === "string" && next.trim().length > 0) {
      nextStageId = next.trim();
    }
    const onFailure =
      raw.onFailureStageId ??
      raw.onFailureStage ??
      raw.onFailure ??
      raw.onFailureTarget ??
      null;
    if (typeof onFailure === "string" && onFailure.trim().length > 0) {
      onFailureStageId = onFailure.trim();
    }
    const rawPass =
      raw.passArtifacts ??
      raw.pass ??
      raw.passThrough ??
      raw.artifacts ??
      raw.include ??
      null;
    if (Array.isArray(rawPass)) {
      passArtifacts = rawPass
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    } else if (typeof rawPass === "string") {
      passArtifacts = rawPass
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
    if (
      raw.condition !== undefined &&
      raw.condition !== null &&
      typeof raw.condition === "string" &&
      raw.condition.trim().length > 0
    ) {
      condition = raw.condition.trim();
      if (type === "always") type = "conditional";
    }
    const rawApproval = raw.requireApproval ?? raw.approval ?? false;
    if (typeof rawApproval === "boolean") requireApproval = rawApproval;
  }

  return {
    type,
    nextStageId,
    onFailureStageId,
    passArtifacts,
    condition,
    requireApproval,
  };
}

function normalizeMode<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
): T | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw badRequest(`"${field}" must be one of: ${allowed.join(", ")}`);
  }
  return raw as T;
}

export function evaluateHandoffCondition(
  condition: string | null,
  output: string,
): boolean {
  if (!condition) return true;
  const trimmed = condition.trim();
  if (trimmed.length === 0) return true;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("contains:")) {
    return output.includes(trimmed.slice("contains:".length).trim());
  }
  if (lower.startsWith("not_contains:")) {
    return !output.includes(trimmed.slice("not_contains:".length).trim());
  }
  if (lower.startsWith("equals:")) {
    return output.trim() === trimmed.slice("equals:".length).trim();
  }
  if (lower.startsWith("starts_with:")) {
    return output.trim().startsWith(trimmed.slice("starts_with:".length).trim());
  }
  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const last = trimmed.lastIndexOf("/");
    const pattern = trimmed.slice(1, last);
    const flags = trimmed.slice(last + 1);
    try {
      return new RegExp(pattern, flags).test(output);
    } catch {
      return false;
    }
  }
  return output.toLowerCase().includes(lower);
}

function formatArtifacts(artifacts: PipelineArtifact[]): string {
  if (artifacts.length === 0) return "";
  return artifacts
    .map((artifact) => {
      const header = `--- artifact [${artifact.kind}] from stage ${artifact.stageId} ---`;
      const body =
        artifact.content.length > 0
          ? artifact.content
          : artifact.data === null
            ? ""
            : JSON.stringify(artifact.data, null, 2);
      return `${header}\n${body}`.trimEnd();
    })
    .join("\n\n");
}

export class PipelineService {
  constructor(
    private readonly repo: Repository,
    private readonly bus: EventBus,
    private readonly orchestrator: OrchestratorService,
    private readonly worktrees: WorktreeManager,
    private readonly scheduler: TaskScheduler | null,
  ) {
    this.bus.listen((event) => {
      if (event.type !== "approval.resolved") return;
      const approval = event.payload.approval;
      const details = approval.details;
      const runId = details.pipelineRunId;
      const stageIndex = details.stageIndex;
      if (typeof runId !== "string" || typeof stageIndex !== "number") return;
      const run = this.repo.getPipelineRun(runId);
      if (!run) return;
      if (
        run.status !== "awaiting_approval" ||
        run.currentStageIndex !== stageIndex
      ) {
        return;
      }
      try {
        if (approval.status === "approved") {
          const rule = run.definition.stages[stageIndex]?.handoffRule;
          const nextIndex = rule
            ? this.resolveNextIndex(run, stageIndex, rule)
            : stageIndex + 1 < run.stages.length
              ? stageIndex + 1
              : null;
          if (nextIndex === null) {
            this.finishRun(run, "completed");
          } else {
            this.activateStage(run, nextIndex);
          }
        } else if (approval.status === "denied") {
          this.failRun(run, "Pipeline handoff approval was denied");
        }
      } catch {
        void 0;
      }
    });
  }

  normalizeStage(
    raw: PipelineStageInput,
    index: number,
    existingIds: Set<string>,
  ): PipelineStage {
    const agentRaw =
      raw.agentHandle ??
      raw.agent ??
      raw.handle ??
      raw.alias ??
      raw.agentAlias ??
      raw.assignee ??
      "";
    if (typeof agentRaw !== "string" || agentRaw.trim().length === 0) {
      throw badRequest(`Stage ${index + 1} needs an agent handle`);
    }
    const agent = this.orchestrator.requireAgent(agentRaw);
    const rawName = raw.name ?? raw.title ?? raw.label;
    const name =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : `Stage ${index + 1}`;
    const rawId = raw.id ?? raw.stageId ?? raw.key;
    let id =
      typeof rawId === "string" && rawId.trim().length > 0
        ? slug(rawId, `stage-${index + 1}`)
        : slug(name, `stage-${index + 1}`);
    if (existingIds.has(id)) {
      let suffix = 2;
      const base = id;
      while (existingIds.has(`${base}-${suffix}`)) suffix += 1;
      id = `${base}-${suffix}`;
    }
    existingIds.add(id);
    const rawPrompt =
      raw.promptTemplate ??
      raw.prompt ??
      raw.template ??
      raw.instruction ??
      raw.message;
    const promptTemplate =
      typeof rawPrompt === "string"
        ? rawPrompt
        : rawPrompt === undefined
          ? "{{input}}"
          : String(rawPrompt);
    const rawArtifact =
      raw.artifactKind ?? raw.outputKind ?? raw.produces ?? raw.output;
    const artifactKind =
      typeof rawArtifact === "string" && rawArtifact.trim().length > 0
        ? rawArtifact.trim()
        : null;
    const permissionMode = normalizeMode(
      raw.permissionMode,
      PERMISSION_MODES,
      "permissionMode",
    );
    const interactionMode = normalizeMode(
      raw.interactionMode,
      INTERACTION_MODES,
      "interactionMode",
    );
    return {
      id,
      name,
      agentHandle: agent.handle,
      promptTemplate,
      artifactKind,
      handoffRule: normalizeHandoffRule(
        raw.handoffRule ?? raw.handoff ?? raw.rule,
      ),
      permissionMode,
      interactionMode,
    };
  }

  private normalizeStages(input: PipelineStageInput[] | undefined): PipelineStage[] {
    if (!Array.isArray(input) || input.length === 0) {
      throw badRequest("A pipeline needs at least one stage");
    }
    const ids = new Set<string>();
    return input.map((stage, index) => this.normalizeStage(stage, index, ids));
  }

  createPipeline(input: PipelineInput): Pipeline {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length === 0) throw badRequest('"name" is required');
    let workspaceId: WorkspaceId | null = null;
    if (input.workspaceId !== undefined && input.workspaceId !== null) {
      if (!this.repo.getWorkspace(input.workspaceId)) {
        throw notFound(`Workspace ${input.workspaceId} not found`);
      }
      workspaceId = input.workspaceId;
    }
    const duplicate = this.repo
      .listPipelines()
      .find(
        (pipeline) =>
          pipeline.name === name &&
          (pipeline.workspaceId ?? null) === workspaceId,
      );
    if (duplicate) {
      throw conflict(`Pipeline "${name}" already exists`);
    }
    return this.repo.createPipeline({
      workspaceId,
      name,
      description: typeof input.description === "string" ? input.description : "",
      stages: this.normalizeStages(input.stages),
    });
  }

  updatePipeline(id: string, input: PipelineInput): Pipeline {
    const existing = this.repo.getPipeline(id);
    if (!existing) throw notFound(`Pipeline ${id} not found`);
    let workspaceId = existing.workspaceId;
    if (input.workspaceId !== undefined) {
      if (input.workspaceId === null) {
        workspaceId = null;
      } else {
        if (!this.repo.getWorkspace(input.workspaceId)) {
          throw notFound(`Workspace ${input.workspaceId} not found`);
        }
        workspaceId = input.workspaceId;
      }
    }
    const name =
      typeof input.name === "string" && input.name.trim().length > 0
        ? input.name.trim()
        : existing.name;
    const updated = this.repo.updatePipeline(id, {
      workspaceId,
      name,
      description:
        typeof input.description === "string"
          ? input.description
          : existing.description,
      stages:
        input.stages !== undefined
          ? this.normalizeStages(input.stages)
          : existing.stages,
    });
    if (!updated) throw notFound(`Pipeline ${id} not found`);
    return updated;
  }

  deletePipeline(id: string): boolean {
    if (!this.repo.deletePipeline(id)) {
      throw notFound(`Pipeline ${id} not found`);
    }
    return true;
  }

  getPipeline(id: string): Pipeline {
    const pipeline = this.repo.getPipeline(id);
    if (!pipeline) throw notFound(`Pipeline ${id} not found`);
    return pipeline;
  }

  listPipelines(filter: { workspaceId?: WorkspaceId; name?: string } = {}): Pipeline[] {
    return this.repo.listPipelines(filter);
  }

  findPipelineByName(name: string, workspaceId?: WorkspaceId): Pipeline | null {
    return this.repo.getPipelineByName(name, workspaceId);
  }

  startRun(pipelineId: string, input: StartRunInput = {}): PipelineRun {
    const pipeline = this.getPipeline(pipelineId);
    const parentThreadId =
      input.parentThreadId ?? input.rootThreadId ?? input.threadId ?? null;
    const parentThread = parentThreadId
      ? this.repo.getThread(parentThreadId)
      : null;
    if (parentThreadId && !parentThread) {
      throw notFound(`Thread ${parentThreadId} not found`);
    }
    let workspaceId = input.workspaceId ?? parentThread?.workspaceId ?? pipeline.workspaceId;
    if (!workspaceId) {
      const workspaces = this.repo.listWorkspaces();
      if (workspaces.length === 1) workspaceId = workspaces[0].id;
    }
    if (!workspaceId) {
      throw badRequest('"workspaceId" or "threadId" is required to run a pipeline');
    }
    const workspace = this.repo.getWorkspace(workspaceId);
    if (!workspace) throw notFound(`Workspace ${workspaceId} not found`);
    if (parentThread && parentThread.workspaceId !== workspaceId) {
      throw badRequest("Thread does not belong to the given workspace");
    }
    if (
      input.permissionMode !== undefined &&
      !(PERMISSION_MODES as readonly string[]).includes(input.permissionMode)
    ) {
      throw badRequest(
        `"permissionMode" must be one of: ${PERMISSION_MODES.join(", ")}`,
      );
    }
    const permissionMode = parentThread
      ? effectivePermissionMode(parentThread.permissionMode, input.permissionMode)
      : input.permissionMode ?? "supervised";
    const interactionMode =
      input.interactionMode ?? parentThread?.interactionMode ?? "normal";
    if (!(INTERACTION_MODES as readonly string[]).includes(interactionMode)) {
      throw badRequest(
        `"interactionMode" must be one of: ${INTERACTION_MODES.join(", ")}`,
      );
    }
    const inputText =
      input.input ?? input.prompt ?? input.task ?? input.instruction ?? "";
    let runInput = String(inputText);
    if (input.context !== undefined) {
      runInput =
        runInput.length > 0
          ? `${runInput}\n\nContext:\n${JSON.stringify(input.context, null, 2)}`
          : `Context:\n${JSON.stringify(input.context, null, 2)}`;
    }
    if (input.artifacts !== undefined) {
      runInput =
        runInput.length > 0
          ? `${runInput}\n\nArtifacts:\n${JSON.stringify(input.artifacts, null, 2)}`
          : `Artifacts:\n${JSON.stringify(input.artifacts, null, 2)}`;
    }
    const autoRun = input.execute ?? input.autoRun ?? input.autoExecute ?? false;
    const stages: PipelineStageState[] = pipeline.stages.map((stage, index) => ({
      index,
      stageId: stage.id,
      name: stage.name,
      agentHandle: stage.agentHandle,
      threadId: null,
      status: "pending",
      prompt: null,
      output: null,
      artifacts: [],
      error: null,
      startedAt: null,
      completedAt: null,
    }));
    let run = this.repo.createPipelineRun({
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      definition: pipeline,
      workspaceId,
      parentThreadId,
      rootThreadId: parentThreadId,
      status: "pending",
      currentStageIndex: 0,
      input: runInput,
      stages,
      artifacts: [],
      autoRun,
      permissionMode,
      interactionMode,
    });
    this.bus.publish("pipeline.run.started", { run });
    run = this.activateStage(run, 0);
    return run;
  }

  private stagePassedArtifacts(run: PipelineRun, stageIndex: number): PipelineArtifact[] {
    if (stageIndex <= 0) return [];
    const priorStages = run.stages
      .slice(0, stageIndex)
      .map((stage) => stage.stageId);
    const priorSet = new Set(priorStages);
    const artifacts = run.artifacts.filter((artifact) =>
      priorSet.has(artifact.stageId),
    );
    const previousDef = run.definition.stages[stageIndex - 1];
    const rule = previousDef?.handoffRule;
    if (!rule || rule.passArtifacts.length === 0) return artifacts;
    const allowed = new Set(rule.passArtifacts);
    if (allowed.has("all") || allowed.has("*")) return artifacts;
    return artifacts.filter(
      (artifact) =>
        allowed.has(artifact.kind) || allowed.has(artifact.stageId),
    );
  }

  private latestArtifact(
    artifacts: PipelineArtifact[],
    kind: string,
  ): PipelineArtifact | null {
    for (let i = artifacts.length - 1; i >= 0; i--) {
      if (artifacts[i].kind === kind) return artifacts[i];
    }
    return null;
  }

  private latestStageOutput(run: PipelineRun, stageId: string): string {
    for (let i = run.stages.length - 1; i >= 0; i--) {
      const stage = run.stages[i];
      if (stage.stageId !== stageId) continue;
      if (stage.output !== null) return stage.output;
      const artifact = this.latestArtifact(stage.artifacts, "output");
      if (artifact) return artifact.content;
    }
    return "";
  }

  renderPrompt(
    run: PipelineRun,
    stageIndex: number,
    stage: PipelineStage,
  ): string {
    const passed = this.stagePassedArtifacts(run, stageIndex);
    const previousStage = stageIndex > 0 ? run.stages[stageIndex - 1] : null;
    const previousOutput = previousStage?.output ?? "";
    const values: Record<string, string> = {
      input: run.input,
      prompt: run.input,
      task: run.input,
      stage: stage.name,
      stageName: stage.name,
      stageId: stage.id,
      previous: previousOutput,
      prevOutput: previousOutput,
      lastOutput: previousOutput,
      artifacts: formatArtifacts(passed),
      output:
        this.latestArtifact(passed, "output")?.content ?? previousOutput,
      plan: this.latestArtifact(passed, "plan")?.content ?? "",
      review: this.latestArtifact(passed, "review")?.content ?? "",
      files: this.latestArtifact(passed, "files")?.content ?? "",
      diff: this.latestArtifact(passed, "diff")?.content ?? "",
      notes: this.latestArtifact(passed, "notes")?.content ?? "",
    };
    const lookup = (key: string): string | null => {
      if (key in values) return values[key];
      if (key.startsWith("artifact:")) {
        return this.latestArtifact(passed, key.slice("artifact:".length))?.content ?? "";
      }
      if (key.startsWith("artifacts.")) {
        return this.latestArtifact(passed, key.slice("artifacts.".length))?.content ?? "";
      }
      if (key.startsWith("stage.")) {
        return this.latestStageOutput(run, key.slice("stage.".length));
      }
      if (key.startsWith("steps.")) {
        return this.latestStageOutput(run, key.slice("steps.".length));
      }
      return null;
    };
    let rendered = stage.promptTemplate.replace(
      /\{\{\s*([\w.:-]+)\s*\}\}/g,
      (match, key: string) => {
        const found = lookup(key);
        return found === null ? match : found;
      },
    );
    const inputReferenced =
      stage.promptTemplate.includes("{{input}}") ||
      stage.promptTemplate.includes("{{prompt}}") ||
      stage.promptTemplate.includes("{{task}}");
    if (run.input.length > 0 && !inputReferenced && !rendered.includes(run.input)) {
      rendered = `${rendered}\n\nTask:\n${run.input}`.trim();
    }
    const artifactsReferenced = stage.promptTemplate.includes("{{artifacts}}");
    if (passed.length > 0 && !artifactsReferenced) {
      rendered = `${rendered}\n\nPrior artifacts:\n${formatArtifacts(passed)}`.trim();
    }
    return rendered;
  }

  private resolveNextIndex(
    run: PipelineRun,
    stageIndex: number,
    rule: PipelineHandoffRule,
  ): number | null {
    if (rule.nextStageId) {
      const byId = run.stages.findIndex(
        (stage) => stage.stageId === rule.nextStageId,
      );
      if (byId >= 0) return byId;
      const byName = run.definition.stages.findIndex(
        (stage) => stage.name === rule.nextStageId || stage.id === rule.nextStageId,
      );
      if (byName >= 0) return byName;
      return null;
    }
    return stageIndex + 1 < run.stages.length ? stageIndex + 1 : null;
  }

  private resolveNextStageDef(
    run: PipelineRun,
    stageIndex: number,
  ): PipelineStage {
    const stageDef = run.definition.stages[stageIndex];
    if (!stageDef) {
      throw badRequest(`Stage ${stageIndex} does not exist in pipeline`);
    }
    return stageDef;
  }

  private saveRun(run: PipelineRun): PipelineRun {
    const updated = this.repo.updatePipelineRun(run.id, {
      definition: run.definition,
      status: run.status,
      currentStageIndex: run.currentStageIndex,
      rootThreadId: run.rootThreadId,
      stages: run.stages,
      artifacts: run.artifacts,
      autoRun: run.autoRun,
      error: run.error,
      completedAt: run.completedAt,
    });
    return updated ?? run;
  }

  private activateStage(run: PipelineRun, stageIndex: number): PipelineRun {
    const stageDef = this.resolveNextStageDef(run, stageIndex);
    const state = run.stages[stageIndex];
    if (!state) throw badRequest(`Stage state ${stageIndex} missing`);
    const parentThreadId =
      stageIndex === 0
        ? run.parentThreadId
        : run.stages[stageIndex - 1]?.threadId ?? run.rootThreadId;
    const permissionMode = stageDef.permissionMode
      ? effectivePermissionMode(run.permissionMode, stageDef.permissionMode)
      : run.permissionMode;
    const interactionMode = stageDef.interactionMode ?? run.interactionMode;
    const prompt = this.renderPrompt(run, stageIndex, stageDef);
    const title = `[${run.pipelineName}] ${stageDef.name}`;
    const thread = this.repo.createThread({
      workspaceId: run.workspaceId,
      parentThreadId,
      spawnedByToolCallId: null,
      title,
      agentHandle: stageDef.agentHandle,
      permissionMode,
      interactionMode,
    });
    this.repo.createMessage({
      threadId: thread.id,
      role: "user",
      content: prompt,
    });
    if (parentThreadId !== null) {
      this.bus.publish("thread.spawned", {
        thread,
        parentThreadId,
        spawnedByToolCallId: null,
      });
    }
    const now = nowIso();
    state.threadId = thread.id;
    state.status = "running";
    state.prompt = prompt;
    state.startedAt = now;
    state.completedAt = null;
    state.output = null;
    state.error = null;
    run.status = "running";
    run.currentStageIndex = stageIndex;
    run.error = null;
    if (run.rootThreadId === null) run.rootThreadId = thread.id;
    if (stageIndex === 0 && run.parentThreadId === null) {
      run.rootThreadId = thread.id;
    }
    const updated = this.saveRun(run);
    const stage = updated.stages[stageIndex];
    this.bus.publish("pipeline.stage.started", { run: updated, stage });
    this.bus.publish("pipeline.run.updated", { run: updated });
    if (updated.autoRun && this.scheduler) {
      this.scheduler.submit({
        threadId: thread.id,
        agentHandle: stageDef.agentHandle,
        prompt,
        execute: true,
        onComplete: (result) => {
          this.handleStageTaskResult(run.id, stageIndex, result);
        },
      });
    }
    return updated;
  }

  private latestAssistantOutput(threadId: ThreadId | null): string {
    if (!threadId) return "";
    const messages = this.repo.listMessages(threadId);
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return messages[i].content;
    }
    return "";
  }

  private inferArtifactKind(stage: PipelineStage): string {
    if (stage.artifactKind) return stage.artifactKind;
    const label = `${stage.id} ${stage.name}`.toLowerCase();
    if (label.includes("plan")) return "plan";
    if (label.includes("review") || label.includes("audit")) return "review";
    if (label.includes("test")) return "tests";
    if (label.includes("fix")) return "notes";
    return "output";
  }

  private normalizeArtifact(
    stage: PipelineStageState,
    input: PipelineArtifactInput,
    defaultKind: string,
  ): PipelineArtifact {
    const kind =
      typeof input.kind === "string" && input.kind.trim().length > 0
        ? input.kind.trim()
        : defaultKind;
    const content =
      typeof input.content === "string" ? input.content : "";
    const data = input.data === undefined ? null : input.data;
    return {
      id: newId("art"),
      kind,
      content,
      data,
      stageId: stage.stageId,
      stageIndex: stage.index,
      threadId: stage.threadId,
      createdAt: nowIso(),
    };
  }

  private collectStageArtifacts(
    run: PipelineRun,
    stageIndex: number,
    stageDef: PipelineStage,
    stage: PipelineStageState,
    output: string,
    input: CompleteStageInput,
  ): PipelineArtifact[] {
    const artifacts: PipelineArtifact[] = [];
    const outputKind = input.outputKind ?? this.inferArtifactKind(stageDef);
    artifacts.push(
      this.normalizeArtifact(stage, { kind: outputKind, content: output }, outputKind),
    );
    for (const item of input.artifacts ?? []) {
      artifacts.push(this.normalizeArtifact(stage, item, "notes"));
    }
    if (stage.threadId) {
      const worktree = this.repo.getThreadWorktree(stage.threadId);
      if (worktree) {
        try {
          const diff = this.orchestrator.inspectDiff(stage.threadId, "all");
          const files = diff.fileList;
          artifacts.push(
            this.normalizeArtifact(
              stage,
              {
                kind: "files",
                content: files.join("\n"),
                data: {
                  files,
                  untracked: diff.untracked,
                  worktreePath: diff.worktreePath,
                  branch: diff.branch,
                },
              },
              "files",
            ),
          );
          artifacts.push(
            this.normalizeArtifact(
              stage,
              {
                kind: "diff",
                content: diff.patch,
                data: {
                  files: diff.files as unknown as JsonValue,
                  fileList: files,
                  untracked: diff.untracked,
                  insertions: diff.insertions,
                  deletions: diff.deletions,
                },
              },
              "diff",
            ),
          );
        } catch {
          void 0;
        }
      }
    }
    void run;
    void stageIndex;
    return artifacts;
  }

  private finishRun(
    run: PipelineRun,
    status: "completed" | "cancelled",
    error: string | null = null,
  ): PipelineRun {
    run.status = status;
    run.error = error;
    run.completedAt = nowIso();
    const updated = this.saveRun(run);
    if (status === "completed") {
      this.bus.publish("pipeline.run.completed", { run: updated });
    }
    this.bus.publish("pipeline.run.updated", { run: updated });
    return updated;
  }

  private failRun(run: PipelineRun, error: string): PipelineRun {
    run.status = "failed";
    run.error = error;
    run.completedAt = nowIso();
    const updated = this.saveRun(run);
    this.bus.publish("pipeline.run.failed", { run: updated });
    this.bus.publish("pipeline.run.updated", { run: updated });
    return updated;
  }

  completeStage(
    runId: string,
    stageIndex: number,
    input: CompleteStageInput = {},
  ): PipelineRun {
    let run = this.repo.getPipelineRun(runId);
    if (!run) throw notFound(`Pipeline run ${runId} not found`);
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      throw conflict(`Pipeline run ${runId} is already ${run.status}`);
    }
    const stage = run.stages[stageIndex];
    if (!stage) throw notFound(`Stage ${stageIndex} not found in run ${runId}`);
    if (stage.status === "completed" || stage.status === "failed") {
      throw conflict(`Stage ${stageIndex} is already ${stage.status}`);
    }
    const stageDef = this.resolveNextStageDef(run, stageIndex);

    if (input.status === "failed") {
      const now = nowIso();
      stage.status = "failed";
      stage.error = input.error ?? "Stage failed";
      stage.completedAt = now;
      run.error = stage.error;
      let updated = this.saveRun(run);
      this.bus.publish("pipeline.stage.failed", {
        run: updated,
        stage: updated.stages[stageIndex],
      });
      const rule = stageDef.handoffRule;
      const failureIndex = rule.onFailureStageId
        ? this.findStageIndex(updated, rule.onFailureStageId)
        : rule.type === "on_failure"
          ? this.resolveNextIndex(updated, stageIndex, rule)
          : null;
      if (failureIndex !== null && failureIndex >= 0) {
        updated = this.activateStage(updated, failureIndex);
        return updated;
      }
      run = updated;
      return this.failRun(run, stage.error);
    }

    const output = input.output ?? input.result ?? this.latestAssistantOutput(stage.threadId);
    const newArtifacts = this.collectStageArtifacts(
      run,
      stageIndex,
      stageDef,
      stage,
      output,
      input,
    );
    stage.output = output;
    stage.status = "completed";
    stage.completedAt = nowIso();
    stage.error = null;
    stage.artifacts = [...stage.artifacts, ...newArtifacts];
    run.artifacts = [...run.artifacts, ...newArtifacts];
    run.error = null;
    let updated = this.saveRun(run);
    this.bus.publish("pipeline.stage.completed", {
      run: updated,
      stage: updated.stages[stageIndex],
    });

    const rule = stageDef.handoffRule;
    const conditionOk = evaluateHandoffCondition(rule.condition, output);
    if (rule.type === "on_failure") {
      run = updated;
      return this.finishRun(run, "completed");
    }
    if (!conditionOk) {
      run = updated;
      return this.finishRun(run, "completed");
    }
    const nextIndex = this.resolveNextIndex(updated, stageIndex, rule);
    if (nextIndex === null) {
      run = updated;
      return this.finishRun(run, "completed");
    }
    if (rule.type === "manual") {
      updated.status = "waiting";
      updated.currentStageIndex = stageIndex;
      const waiting = this.saveRun(updated);
      this.bus.publish("pipeline.run.updated", { run: waiting });
      return waiting;
    }
    if (rule.requireApproval) {
      updated.status = "awaiting_approval";
      updated.currentStageIndex = stageIndex;
      const waiting = this.saveRun(updated);
      const approvalThreadId =
        stage.threadId ?? updated.rootThreadId ?? updated.parentThreadId;
      if (approvalThreadId) {
        const approval = this.repo.createApproval({
          threadId: approvalThreadId,
          toolCallId: `handoff:${updated.id}:${stageIndex}`,
          title: `Approve handoff to stage ${updated.stages[nextIndex]?.name ?? nextIndex + 1}`,
          description:
            "Pipeline handoff requires approval before the next stage starts",
          details: {
            pipelineRunId: updated.id,
            pipelineId: updated.pipelineId,
            stageIndex,
            nextStageIndex: nextIndex,
          },
        });
        this.bus.publish("approval.requested", { approval });
      }
      this.bus.publish("pipeline.run.updated", { run: waiting });
      return waiting;
    }
    return this.activateStage(updated, nextIndex);
  }

  private findStageIndex(run: PipelineRun, stageId: string): number | null {
    const index = run.stages.findIndex(
      (stage) => stage.stageId === stageId,
    );
    return index >= 0 ? index : null;
  }

  advanceRun(runId: string, input: AdvanceRunInput = {}): PipelineRun {
    const run = this.repo.getPipelineRun(runId);
    if (!run) throw notFound(`Pipeline run ${runId} not found`);
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      throw conflict(`Pipeline run ${runId} is already ${run.status}`);
    }
    const currentIndex = input.stageIndex ?? run.currentStageIndex;
    if (run.status === "pending") {
      return this.activateStage(run, currentIndex);
    }
    if (run.status === "running") {
      return this.completeStage(runId, currentIndex, input);
    }
    if (run.status === "waiting" || run.status === "awaiting_approval") {
      const currentStage = run.stages[currentIndex];
      if (
        currentStage &&
        currentStage.status !== "completed" &&
        currentStage.status !== "failed" &&
        (input.output !== undefined ||
          input.result !== undefined ||
          input.status !== undefined ||
          input.artifacts !== undefined)
      ) {
        return this.completeStage(runId, currentIndex, input);
      }
      if (input.approve === false) {
        return this.failRun(run, "Pipeline handoff was rejected");
      }
      const stageDef = run.definition.stages[currentIndex];
      const rule = stageDef?.handoffRule;
      const nextIndex =
        input.nextStageIndex ??
        (rule ? this.resolveNextIndex(run, currentIndex, rule) : currentIndex + 1);
      if (nextIndex === null || nextIndex >= run.stages.length) {
        return this.finishRun(run, "completed");
      }
      return this.activateStage(run, nextIndex);
    }
    return run;
  }

  cancelRun(runId: string, reason?: string): PipelineRun {
    const run = this.repo.getPipelineRun(runId);
    if (!run) throw notFound(`Pipeline run ${runId} not found`);
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      throw conflict(`Pipeline run ${runId} is already ${run.status}`);
    }
    const now = nowIso();
    for (const stage of run.stages) {
      if (stage.status === "pending" || stage.status === "running") {
        stage.status = "cancelled";
        stage.completedAt = now;
      }
    }
    if (this.scheduler) {
      for (const stage of run.stages) {
        if (stage.threadId) this.scheduler.cancelQueued(stage.threadId);
      }
    }
    return this.finishRun(run, "cancelled", reason ?? "Pipeline run cancelled");
  }

  addArtifact(
    runId: string,
    stageIndex: number,
    input: PipelineArtifactInput,
  ): { run: PipelineRun; artifact: PipelineArtifact } {
    const run = this.repo.getPipelineRun(runId);
    if (!run) throw notFound(`Pipeline run ${runId} not found`);
    const stage = run.stages[stageIndex];
    if (!stage) throw notFound(`Stage ${stageIndex} not found in run ${runId}`);
    const artifact = this.normalizeArtifact(stage, input, "notes");
    stage.artifacts = [...stage.artifacts, artifact];
    run.artifacts = [...run.artifacts, artifact];
    const updated = this.saveRun(run);
    this.bus.publish("pipeline.run.updated", { run: updated });
    return { run: updated, artifact };
  }

  findRunByThread(
    threadId: ThreadId,
  ): { run: PipelineRun; stageIndex: number } | null {
    const runs = [...this.repo.listPipelineRuns()].reverse();
    for (const run of runs) {
      const index = run.stages.findIndex((stage) => stage.threadId === threadId);
      if (index >= 0) return { run, stageIndex: index };
    }
    return null;
  }

  completeStageByThread(
    threadId: ThreadId,
    input: CompleteStageInput = {},
  ): PipelineRun {
    const found = this.findRunByThread(threadId);
    if (!found) {
      throw notFound(`Thread ${threadId} is not part of a pipeline run`);
    }
    return this.completeStage(found.run.id, found.stageIndex, input);
  }

  private handleStageTaskResult(
    runId: string,
    stageIndex: number,
    result: TaskExecutionResult,
  ): void {
    const run = this.repo.getPipelineRun(runId);
    if (!run) return;
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      return;
    }
    const stage = run.stages[stageIndex];
    if (!stage || stage.status !== "running") return;
    try {
      if (result.ok) {
        this.completeStage(runId, stageIndex, {
          output: this.latestAssistantOutput(stage.threadId),
        });
      } else {
        this.completeStage(runId, stageIndex, {
          status: "failed",
          error: result.error ?? "Stage execution failed",
        });
      }
    } catch {
      void 0;
    }
  }

  listRuns(filter: {
    pipelineId?: string;
    workspaceId?: WorkspaceId;
    status?: PipelineRunStatus;
    rootThreadId?: ThreadId;
  } = {}): PipelineRun[] {
    return this.repo.listPipelineRuns(filter);
  }

  getRun(runId: string): PipelineRun {
    const run = this.repo.getPipelineRun(runId);
    if (!run) throw notFound(`Pipeline run ${runId} not found`);
    return run;
  }
}
