import type { AgentAdapterType } from "@relay/shared";
import { StreamNormalizer, type EmitEvent } from "./normalizer";
import { spawnAndStream, toAdapterSession } from "./process";
import type {
  AdapterRunRequest,
  AdapterSession,
  AgentAdapter,
} from "./types";

export function structuredStreamArgs(adapterType: AgentAdapterType): string[] {
  switch (adapterType) {
    case "claude-code":
      return ["--print", "--output-format", "stream-json", "--verbose"];
    default:
      return [];
  }
}

export class StructuredStreamAdapter implements AgentAdapter {
  readonly mode = "structured" as const;

  constructor(readonly adapterType: AgentAdapterType | "generic" = "generic") {}

  spawn(request: AdapterRunRequest, emit: EmitEvent): AdapterSession {
    const command = request.agent.command;
    if (!command) {
      throw new Error(
        `Agent ${request.agent.handle} has no command configured`,
      );
    }
    const normalizer = new StreamNormalizer({
      threadId: request.threadId,
      structured: true,
      emit,
    });
    const args = [
      ...structuredStreamArgs(request.agent.adapterType),
      ...request.agent.args,
    ];
    const running = spawnAndStream(
      {
        command,
        args,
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
