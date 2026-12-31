import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface DaemonConfig {
  host: string;
  port: number;

  relayHome: string;
  dbPath: string;

  agentsConfigPath: string;
}

export const DEFAULT_PORT = 4310;

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): DaemonConfig {
  const relayHome = resolve(env.RELAY_HOME ?? join(homedir(), ".relay"));
  const portRaw = env.RELAY_PORT;
  const port = portRaw === undefined ? DEFAULT_PORT : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid RELAY_PORT: ${portRaw}`);
  }
  return {
    host: env.RELAY_HOST ?? "127.0.0.1",
    port,
    relayHome,
    dbPath: resolve(env.RELAY_DB_PATH ?? join(relayHome, "relay.sqlite")),
    agentsConfigPath: resolve(
      env.RELAY_AGENTS_CONFIG ?? join(relayHome, "agents.json"),
    ),
  };
}
