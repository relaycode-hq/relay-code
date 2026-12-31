import type { AdapterExit, AdapterSession } from "./types";
import type { ThreadId } from "@relay/shared";

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface StreamHandlers {
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
}

export interface RunningProcess {
  exit: Promise<{ code: number | null; signal: string | null }>;
  stop(): Promise<void>;
}

async function readStream(
  stream: ReadableStream<Uint8Array> | null,
  onChunk: (text: string) => void,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) onChunk(decoder.decode(value, { stream: true }));
    }
    const rest = decoder.decode();
    if (rest.length > 0) onChunk(rest);
  } finally {
    reader.releaseLock();
  }
}

export function spawnAndStream(
  spec: SpawnSpec,
  stdinText: string,
  handlers: StreamHandlers,
): RunningProcess {
  const proc = Bun.spawn([spec.command, ...spec.args], {
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    if (proc.stdin) {
      proc.stdin.write(stdinText);
      void Promise.resolve(proc.stdin.end()).catch(() => {});
    }
  } catch {

  }

  const exit = (async () => {
    await Promise.all([
      readStream(proc.stdout, handlers.onStdout),
      readStream(proc.stderr, handlers.onStderr),
    ]);
    const code = await proc.exited;
    const rawSignal = proc.signalCode;
    const signal =
      rawSignal === null || rawSignal === undefined ? null : String(rawSignal);
    return { code, signal };
  })();

  return {
    exit,
    async stop() {
      try {
        proc.kill();
      } catch {

      }
      await exit.catch(() => undefined);
    },
  };
}

export function toAdapterSession(
  threadId: ThreadId,
  running: RunningProcess,
  onExit: (result: { code: number | null; signal: string | null }) => void,
): AdapterSession {
  const exit: Promise<AdapterExit> = running.exit.then((result) => {
    onExit(result);
    return { threadId, code: result.code, signal: result.signal };
  });
  return {
    threadId,
    exit,
    stop: () => running.stop(),
  };
}
