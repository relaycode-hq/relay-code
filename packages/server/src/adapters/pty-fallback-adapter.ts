import type { AgentAdapterType } from "@relay/shared";
import { findExecutable } from "../discovery";
import { StreamNormalizer, type EmitEvent } from "./normalizer";
import { spawnAndStream, toAdapterSession } from "./process";
import type {
  AdapterRunRequest,
  AdapterSession,
  AgentAdapter,
} from "./types";

function shellQuote(part: string): string {
  if (part.length === 0) return "''";
  return `'${part.replace(/'/g, `'\\''`)}'`;
}

export interface PtyLaunch {
  command: string;
  args: string[];

  wrapped: boolean;
}

export function buildPtyLaunch(
  command: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    pathEnv?: string;
  } = {},
): PtyLaunch {
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";

  if (platform === "win32") {
    return { command, args, wrapped: false };
  }
  const scriptPath = findExecutable("script", pathEnv, platform);
  if (!scriptPath) {
    return { command, args, wrapped: false };
  }
  if (platform === "darwin") {

    return { command: scriptPath, args: ["-q", "/dev/null", command, ...args], wrapped: true };
  }

  const shellCommand = [command, ...args].map(shellQuote).join(" ");
  return {
    command: scriptPath,
    args: ["-qfc", shellCommand, "/dev/null"],
    wrapped: true,
  };
}

export class PtyFallbackAdapter implements AgentAdapter {
  readonly mode = "pty" as const;

  constructor(
    readonly adapterType: AgentAdapterType | "generic" = "generic",
    private readonly options: { usePty?: boolean; platform?: NodeJS.Platform } = {},
  ) {}

  spawn(request: AdapterRunRequest, emit: EmitEvent): AdapterSession {
    const command = request.agent.command;
    if (!command) {
      throw new Error(
        `Agent ${request.agent.handle} has no command configured`,
      );
    }
    const normalizer = new StreamNormalizer({
      threadId: request.threadId,
      structured: false,
      emit,
    });
    const launch =
      this.options.usePty === false
        ? { command, args: request.agent.args, wrapped: false }
        : buildPtyLaunch(command, request.agent.args, {
            platform: this.options.platform,
          });

    const running = spawnAndStream(
      {
        command: launch.command,
        args: launch.args,
        cwd: request.cwd,
        env: {
          ...request.env,
          RELAY_AGENT_HANDLE: request.agent.handle,
          RELAY_THREAD_ID: request.threadId,
        },
      },
      request.prompt,
      {
        onStdout: (chunk) => normalizer.pushStdout(chunk),
        onStderr: (chunk) => normalizer.pushStderr(chunk),
      },
    );
    return toAdapterSession(request.threadId, running, (result) => {
      normalizer.finish(result.code);
    });
  }
}
