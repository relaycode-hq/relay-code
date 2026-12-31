import {
  AGENT_ADAPTER_TYPES,
  AGENT_HANDLE_PATTERN,
  AGENT_STATUSES,
  parseAgentProfile,
  type AgentAdapterType,
  type AgentHandle,
  type AgentProfile,
  type AgentStatus,
} from "@relay/shared";
import {
  discoverAgents,
  findKnownSpec,
  type DiscoveredAgent,
  type DiscoveryResult,
} from "./discovery";
import { badRequest, conflict, notFound } from "./errors";
import { nowIso } from "./ids";
import type { Repository } from "./repository";

const MAX_HANDLE_BODY = 31;

export function normalizeHandleBody(raw: string): string {
  let body = raw.trim().toLowerCase();
  if (body.startsWith("@")) body = body.slice(1);
  body = body
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (body.length === 0) return "";
  if (!/^[a-z]/.test(body)) body = `agent-${body}`;
  body = body.slice(0, MAX_HANDLE_BODY).replace(/[-_]+$/g, "");
  return body;
}

export function normalizeHandle(raw: string): AgentHandle {
  const body = normalizeHandleBody(raw);
  if (body.length === 0) {
    throw badRequest("Agent handle must contain letters or digits");
  }
  const handle = `@${body}` as AgentHandle;
  if (!AGENT_HANDLE_PATTERN.test(handle)) {
    throw badRequest(
      `Invalid agent handle "${raw}": use lowercase letters, digits, "-" or "_"`,
    );
  }
  return handle;
}

export interface RegisterAgentInput {
  adapterType: AgentAdapterType;
  handle?: string;
  displayName?: string;
  model?: string;
  role?: string | null;
  command?: string | null;
  args?: string[];
  status?: AgentStatus;
}

export interface UpdateAgentPatch {
  handle?: string;
  displayName?: string;
  model?: string;
  role?: string | null;
  command?: string | null;
  args?: string[];
  status?: AgentStatus;
  adapterType?: AgentAdapterType;
}

export interface SyncResult {
  discovered: DiscoveredAgent[];
  created: AgentProfile[];
  skipped: { key: string; reason: string }[];
  errors: string[];
}

function cleanRole(role: string | null | undefined): string | null {
  if (role === null || role === undefined) return null;
  const trimmed = role.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function cleanModel(model: string | undefined, fallback: string): string {
  if (model === undefined) return fallback;
  const trimmed = model.trim();
  if (trimmed.length === 0) throw badRequest("Agent model cannot be empty");
  return trimmed;
}

export class AgentRegistry {
  constructor(
    private readonly repo: Repository,
    private readonly options: {
      configPath: string;

      pathEnv?: string;
      platform?: NodeJS.Platform;
    },
  ) {}

  list(): AgentProfile[] {
    return this.repo.listAgents();
  }

  get(rawHandle: string): AgentProfile | null {
    return this.repo.getAgent(normalizeHandle(rawHandle));
  }

  suggestHandle(adapterType: AgentAdapterType, role?: string | null): AgentHandle {
    const spec = findKnownSpec(adapterType);
    const base = spec?.defaultHandle ?? adapterType.replace(/-/g, "-");
    const roleBody = role ? normalizeHandleBody(role) : "";
    const raw = roleBody.length > 0 ? `${base}-${roleBody}` : base;
    return `@${raw.slice(0, MAX_HANDLE_BODY).replace(/[-_]+$/g, "")}` as AgentHandle;
  }

  private ensureUnique(base: AgentHandle): AgentHandle {
    if (!this.repo.getAgent(base)) return base;
    const body = base.slice(1);
    for (let i = 2; i < 10000; i++) {
      const suffix = `-${i}`;
      const candidateBody = `${body.slice(0, MAX_HANDLE_BODY - suffix.length)}${suffix}`;
      const candidate = `@${candidateBody}` as AgentHandle;
      if (!this.repo.getAgent(candidate)) return candidate;
    }
    throw conflict(`Could not find a free handle for ${base}`);
  }

  register(input: RegisterAgentInput): AgentProfile {
    if (!(AGENT_ADAPTER_TYPES as readonly string[]).includes(input.adapterType)) {
      throw badRequest(
        `Unknown adapterType "${input.adapterType}". Expected one of: ${AGENT_ADAPTER_TYPES.join(", ")}`,
      );
    }
    const spec = findKnownSpec(input.adapterType);
    const role = cleanRole(input.role);
    let handle: AgentHandle;
    if (input.handle !== undefined) {
      handle = normalizeHandle(input.handle);
      if (this.repo.getAgent(handle)) {
        throw conflict(`Agent handle ${handle} already exists`);
      }
    } else {
      handle = this.ensureUnique(this.suggestHandle(input.adapterType, role));
    }

    let displayName: string;
    if (input.displayName !== undefined) {
      displayName = input.displayName.trim();
      if (displayName.length === 0) {
        throw badRequest("Agent displayName cannot be empty");
      }
    } else {
      displayName = spec?.displayName ?? `${input.adapterType} agent`;
      if (role) displayName = `${displayName} (${role})`;
    }

    let command: string | null;
    if (input.command !== undefined) {
      command =
        input.command === null || input.command.trim().length === 0
          ? null
          : input.command.trim();
    } else {
      command = spec?.commands[0] ?? null;
    }

    const args = input.args ?? [];
    if (args.some((arg) => typeof arg !== "string")) {
      throw badRequest("Agent args must be an array of strings");
    }
    if (input.status !== undefined && !(AGENT_STATUSES as readonly string[]).includes(input.status)) {
      throw badRequest(`Unknown agent status "${input.status}"`);
    }

    const now = nowIso();
    const profile = parseAgentProfile({
      handle,
      displayName,
      adapterType: input.adapterType,
      model: cleanModel(input.model, spec?.defaultModel ?? "default"),
      status: input.status ?? "offline",
      role,
      command,
      args: [...args],
      connectedAt: now,
      lastSeenAt: now,
    });
    return this.repo.createAgent(profile);
  }

  update(rawHandle: string, patch: UpdateAgentPatch): AgentProfile {
    const currentHandle = normalizeHandle(rawHandle);
    const existing = this.repo.getAgent(currentHandle);
    if (!existing) throw notFound(`Agent ${currentHandle} not found`);

    let handle = currentHandle;
    if (patch.handle !== undefined) {
      const next = normalizeHandle(patch.handle);
      if (next !== currentHandle) {
        if (this.repo.getAgent(next)) {
          throw conflict(`Agent handle ${next} already exists`);
        }
        handle = next;
      }
    }

    if (
      patch.adapterType !== undefined &&
      !(AGENT_ADAPTER_TYPES as readonly string[]).includes(patch.adapterType)
    ) {
      throw badRequest(`Unknown adapterType "${patch.adapterType}"`);
    }
    if (
      patch.status !== undefined &&
      !(AGENT_STATUSES as readonly string[]).includes(patch.status)
    ) {
      throw badRequest(`Unknown agent status "${patch.status}"`);
    }
    if (patch.displayName !== undefined && patch.displayName.trim().length === 0) {
      throw badRequest("Agent displayName cannot be empty");
    }
    if (patch.model !== undefined && patch.model.trim().length === 0) {
      throw badRequest("Agent model cannot be empty");
    }
    if (patch.command !== undefined && patch.command !== null) {
      patch = { ...patch, command: patch.command.trim() || null };
    }
    if (patch.args !== undefined && patch.args.some((arg) => typeof arg !== "string")) {
      throw badRequest("Agent args must be an array of strings");
    }

    if (handle === currentHandle) {
      const updated = this.repo.updateAgent(currentHandle, {
        displayName: patch.displayName?.trim(),
        adapterType: patch.adapterType,
        model: patch.model?.trim(),
        status: patch.status,
        role: patch.role === undefined ? undefined : cleanRole(patch.role),
        command: patch.command,
        args: patch.args,
        lastSeenAt: patch.status !== undefined ? nowIso() : undefined,
      });
      if (!updated) throw notFound(`Agent ${currentHandle} not found`);
      return updated;
    }

    const updatedFields = this.repo.updateAgent(currentHandle, {
      displayName: patch.displayName?.trim(),
      adapterType: patch.adapterType,
      model: patch.model?.trim(),
      status: patch.status,
      role: patch.role === undefined ? undefined : cleanRole(patch.role),
      command: patch.command,
      args: patch.args,
    });
    if (!updatedFields) throw notFound(`Agent ${currentHandle} not found`);
    const renamed = this.repo.renameAgent(currentHandle, handle);
    if (!renamed) throw notFound(`Agent ${currentHandle} not found`);
    return renamed;
  }

  remove(rawHandle: string): boolean {
    const handle = normalizeHandle(rawHandle);
    const deleted = this.repo.deleteAgent(handle);
    if (!deleted) throw notFound(`Agent ${handle} not found`);
    return true;
  }

  discover(): DiscoveryResult {
    return discoverAgents({
      configPath: this.options.configPath,
      pathEnv: this.options.pathEnv,
      platform: this.options.platform,
    });
  }

  syncDiscovered(): SyncResult {
    const discovery = this.discover();
    const created: AgentProfile[] = [];
    const skipped: { key: string; reason: string }[] = [];

    for (const item of discovery.discovered) {
      if (item.source === "path") {

        const existing = this.repo
          .listAgents()
          .find((agent) => agent.adapterType === item.adapterType);
        if (existing) {
          skipped.push({
            key: item.key,
            reason: `already registered as ${existing.handle}`,
          });
          continue;
        }
      }

      if (item.configuredHandle !== null) {
        let handle: AgentHandle;
        try {
          handle = normalizeHandle(item.configuredHandle);
        } catch {
          skipped.push({
            key: item.key,
            reason: `invalid configured handle "${item.configuredHandle}"`,
          });
          continue;
        }
        if (this.repo.getAgent(handle)) {
          skipped.push({
            key: item.key,
            reason: `handle ${handle} already exists`,
          });
          continue;
        }
        created.push(
          this.register({
            adapterType: item.adapterType,
            handle,
            displayName: item.displayName,
            command: item.command,
            args: item.args,
            model: item.model ?? undefined,
            role: item.role,
            status: "offline",
          }),
        );
        continue;
      }

      const base = this.suggestHandle(item.adapterType, item.role);
      const handle = this.ensureUnique(base);
      created.push(
        this.register({
          adapterType: item.adapterType,
          handle,
          displayName: item.displayName,
          command: item.command,
          args: item.args,
          model: item.model ?? undefined,
          role: item.role,
          status: "offline",
        }),
      );
    }

    return {
      discovered: discovery.discovered,
      created,
      skipped,
      errors: discovery.errors,
    };
  }
}
