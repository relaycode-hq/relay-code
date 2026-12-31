import type { AgentProfile, RelayEvent } from "@relay/shared";

export type DesktopState = { agents: AgentProfile[]; lastEvent: RelayEvent | null };
