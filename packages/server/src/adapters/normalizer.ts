import {
  parseApprovalRequest,
  parseMessage,
  parseToolCall,
  type ApprovalRequest,
  type JsonValue,
  type Message,
  type MessageId,
  type RelayEventPayloads,
  type RelayEventType,
  type ThreadId,
  type ToolCall,
  type ToolCallId,
  type ToolCallStatus,
} from "@relay/shared";
import { newId, nowIso } from "../ids";

export type EmitEvent = <T extends RelayEventType>(
  type: T,
  payload: RelayEventPayloads[T],
) => void;

export interface StreamNormalizerOptions {
  threadId: ThreadId;

  structured: boolean;
  emit: EmitEvent;
  newId?: (prefix: string) => string;
  now?: () => string;
}

function toJsonSafe(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return null;
    return JSON.parse(encoded) as JsonValue;
  } catch {
    return String(value);
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (typeof block === "object" && block !== null) {
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string") return b.text;
          if (typeof b.content === "string") return b.content;
        }
        return "";
      })
      .join("");
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

export class StreamNormalizer {
  private readonly threadId: ThreadId;
  private readonly structured: boolean;
  private readonly emit: EmitEvent;
  private readonly makeId: (prefix: string) => string;
  private readonly now: () => string;

  private stdoutBuffer = "";
  private stderrBuffer = "";

  private messageId: MessageId | null = null;
  private messageContent = "";
  private messageCreatedAt = "";

  private readonly toolCalls = new Map<ToolCallId, ToolCall>();
  private readonly toolOutputs = new Map<ToolCallId, string>();

  constructor(options: StreamNormalizerOptions) {
    this.threadId = options.threadId;
    this.structured = options.structured;
    this.emit = options.emit;
    this.makeId = options.newId ?? newId;
    this.now = options.now ?? nowIso;
  }

  pushStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    this.drainBuffer("stdout");
  }

  pushStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    this.drainBuffer("stderr");
  }

  finish(exitCode: number | null = 0): void {
    if (this.stdoutBuffer.length > 0) {
      const rest = this.stdoutBuffer;
      this.stdoutBuffer = "";
      this.processLine("stdout", rest);
    }
    if (this.stderrBuffer.length > 0) {
      const rest = this.stderrBuffer;
      this.stderrBuffer = "";
      this.processLine("stderr", rest);
    }
    if (exitCode !== null && exitCode !== 0 && this.messageContent.length > 0) {
      this.emitDelta(`\n[process exited with code ${exitCode}]\n`);
    }
    this.completeMessage();
  }

  private drainBuffer(source: "stdout" | "stderr"): void {
    let buffer = source === "stdout" ? this.stdoutBuffer : this.stderrBuffer;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      this.processLine(source, line);
      newlineIndex = buffer.indexOf("\n");
    }
    if (source === "stdout") this.stdoutBuffer = buffer;
    else this.stderrBuffer = buffer;
  }

  private processLine(source: "stdout" | "stderr", line: string): void {
    if (source === "stderr") {

      this.emitDelta(`${line}\n`);
      return;
    }
    if (!this.structured) {
      this.emitDelta(`${line}\n`);
      return;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      this.emitDelta(`${line}\n`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.emitDelta(`${line}\n`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.emitDelta(`${line}\n`);
      return;
    }
    this.handleStructured(parsed as Record<string, unknown>);
  }

  private ensureMessage(): MessageId {
    if (this.messageId === null) {
      this.messageId = this.makeId("msg");
      this.messageContent = "";
      this.messageCreatedAt = this.now();
    }
    return this.messageId;
  }

  private emitDelta(text: string): void {
    if (text.length === 0) return;
    const messageId = this.ensureMessage();
    this.messageContent += text;
    this.emit("message.delta", {
      threadId: this.threadId,
      messageId,
      delta: text,
    });
  }

  private completeMessage(fallbackContent?: string): void {
    if (this.messageId === null) {
      if (fallbackContent === undefined || fallbackContent.length === 0) return;
      this.emitDelta(fallbackContent);
    }
    if (this.messageId === null) return;
    const message = parseMessage({
      id: this.messageId,
      threadId: this.threadId,
      role: "assistant",
      content: this.messageContent,
      toolCallId: null,
      createdAt: this.messageCreatedAt,
    });
    this.messageId = null;
    this.messageContent = "";
    this.messageCreatedAt = "";
    this.emit("message.completed", { message });
  }

  private startToolCall(raw: {
    id?: string | null;
    name?: string | null;
    input?: unknown;
    status?: ToolCallStatus;
  }): ToolCallId {
    const id = raw.id ?? this.makeId("tc");
    const now = this.now();
    const toolCall = parseToolCall({
      id,
      threadId: this.threadId,
      name: raw.name && raw.name.length > 0 ? raw.name : "tool",
      input: toJsonSafe(raw.input ?? null),
      status: raw.status ?? "running",
      output: null,
      error: null,
      startedAt: now,
      completedAt: null,
      createdAt: now,
    });
    this.toolCalls.set(id, toolCall);
    this.emit("tool_call.started", { toolCall });
    return id;
  }

  private appendToolOutput(toolCallId: ToolCallId, chunk: string): void {
    if (chunk.length === 0) return;
    this.toolOutputs.set(toolCallId, (this.toolOutputs.get(toolCallId) ?? "") + chunk);
    this.emit("tool_call.output", {
      threadId: this.threadId,
      toolCallId,
      chunk,
    });
  }

  private completeToolCall(
    toolCallId: ToolCallId,
    input: {
      name?: string | null;
      output?: unknown;
      error?: string | null;
      status?: ToolCallStatus;
    },
  ): void {
    const now = this.now();
    const existing = this.toolCalls.get(toolCallId);
    const accumulated = this.toolOutputs.get(toolCallId);
    const base: ToolCall =
      existing ??
      parseToolCall({
        id: toolCallId,
        threadId: this.threadId,
        name: input.name && input.name.length > 0 ? input.name : "tool",
        input: null,
        status: "running",
        output: null,
        error: null,
        startedAt: now,
        completedAt: null,
        createdAt: now,
      });
    const error = input.error ?? null;
    const status: ToolCallStatus =
      input.status ?? (error ? "failed" : "completed");
    const output: JsonValue =
      input.output !== undefined
        ? toJsonSafe(input.output)
        : accumulated !== undefined
          ? accumulated
          : null;
    const completed = parseToolCall({
      ...base,
      status,
      output,
      error,
      completedAt: now,
    });
    this.toolCalls.delete(toolCallId);
    this.toolOutputs.delete(toolCallId);
    this.emit("tool_call.completed", { toolCall: completed });
  }

  private requestApproval(raw: Record<string, unknown>): void {
    const now = this.now();
    const approval: ApprovalRequest = parseApprovalRequest({
      id: asString(raw.id) ?? this.makeId("apr"),
      threadId: this.threadId,
      toolCallId: asString(raw.toolCallId) ?? asString(raw.tool_call_id) ?? this.makeId("tc"),
      title: asString(raw.title) ?? "Approval required",
      description: asString(raw.description) ?? "",
      details:
        typeof raw.details === "object" && raw.details !== null && !Array.isArray(raw.details)
          ? (toJsonSafe(raw.details) as Record<string, JsonValue>)
          : {},
      status: "pending",
      resolutionKind: null,
      resolutionPattern: null,
      createdAt: now,
      resolvedAt: null,
      resolutionNote: null,
    });
    this.emit("approval.requested", { approval });
  }

  private handleStructured(event: Record<string, unknown>): void {
    const type = asString(event.type);

    switch (type) {

      case "message.delta":
      case "content_delta":
      case "text_delta":
      case "delta": {
        const delta = asString(event.delta) ?? asString(event.text) ?? "";
        this.emitDelta(delta);
        return;
      }

      case "message.completed":
      case "message": {
        const content =
          asString(event.content) ?? asString(event.text) ?? undefined;
        this.completeMessage(content);
        return;
      }

      case "stream_event": {
        const inner = event.event;
        if (typeof inner === "object" && inner !== null) {
          const e = inner as Record<string, unknown>;
          if (e.type === "content_block_delta") {
            const delta = e.delta as Record<string, unknown> | undefined;
            if (delta?.type === "text_delta" && typeof delta.text === "string") {
              this.emitDelta(delta.text);
            }
          } else if (e.type === "message_stop") {
            this.completeMessage();
          }
        }
        return;
      }

      case "assistant": {
        const message = event.message;
        if (typeof message === "object" && message !== null) {
          const content = (message as Record<string, unknown>).content;
          if (typeof content === "string") {
            this.emitDelta(content);
          } else if (Array.isArray(content)) {
            for (const block of content) {
              if (typeof block !== "object" || block === null) continue;
              const b = block as Record<string, unknown>;
              if (b.type === "text" && typeof b.text === "string") {
                this.emitDelta(b.text);
              } else if (b.type === "tool_use") {
                this.completeMessage();
                this.startToolCall({
                  id: asString(b.id),
                  name: asString(b.name),
                  input: b.input,
                });
              }
            }
          }
        } else if (typeof event.content === "string") {
          this.emitDelta(event.content);
        }
        return;
      }

      case "user": {
        const message = event.message;
        if (typeof message === "object" && message !== null) {
          const content = (message as Record<string, unknown>).content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (typeof block !== "object" || block === null) continue;
              const b = block as Record<string, unknown>;
              if (b.type === "tool_result") {
                const toolCallId =
                  asString(b.tool_use_id) ?? this.makeId("tc");
                const text = flattenContent(b.content);
                if (text.length > 0) this.appendToolOutput(toolCallId, text);
                this.completeToolCall(toolCallId, {
                  output: text,
                  error: b.is_error === true ? text || "Tool failed" : null,
                  status: b.is_error === true ? "failed" : "completed",
                });
              }
            }
          }
        }
        return;
      }

      case "result": {
        const result = asString(event.result);
        if (result !== null && result.length > 0 && this.messageContent.length === 0) {
          this.emitDelta(result);
        }
        this.completeMessage();
        return;
      }

      case "tool_call.started":
      case "tool_use":
      case "tool_start": {
        const inner =
          typeof event.toolCall === "object" && event.toolCall !== null
            ? (event.toolCall as Record<string, unknown>)
            : event;
        this.completeMessage();
        this.startToolCall({
          id: asString(inner.id),
          name: asString(inner.name),
          input: inner.input,
          status: "running",
        });
        return;
      }

      case "tool_call.output":
      case "tool_output": {
        const toolCallId =
          asString(event.toolCallId) ?? asString(event.tool_call_id) ?? asString(event.id);
        if (!toolCallId) return;
        const chunk =
          asString(event.chunk) ??
          asString(event.output) ??
          asString(event.text) ??
          "";
        this.appendToolOutput(toolCallId, chunk);
        return;
      }

      case "tool_call.completed":
      case "tool_result":
      case "tool_end": {
        const inner =
          typeof event.toolCall === "object" && event.toolCall !== null
            ? (event.toolCall as Record<string, unknown>)
            : event;
        const toolCallId =
          asString(inner.id) ?? asString(event.toolCallId) ?? asString(event.tool_call_id);
        if (!toolCallId) return;
        const isError = inner.is_error === true || event.is_error === true;
        const error =
          asString(inner.error) ??
          (isError ? asString(inner.content) ?? "Tool failed" : null);
        const status = asString(inner.status);
        this.completeToolCall(toolCallId, {
          name: asString(inner.name),
          output: inner.output !== undefined ? inner.output : inner.content,
          error,
          status:
            status === "failed" || status === "completed" || status === "running" || status === "pending"
              ? status
              : isError
                ? "failed"
                : "completed",
        });
        return;
      }

      case "approval.requested":
      case "approval_request": {
        const inner =
          typeof event.approval === "object" && event.approval !== null
            ? (event.approval as Record<string, unknown>)
            : event;
        this.requestApproval(inner);
        return;
      }

      case "error": {
        const message =
          asString(event.message) ?? asString(event.error) ?? "Unknown error";
        this.emitDelta(`[error] ${message}\n`);
        return;
      }

      default:

        return;
    }
  }
}
