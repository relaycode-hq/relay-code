export const PERMISSION_MODES = [
  "supervised",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const INTERACTION_MODES = ["normal", "plan"] as const;

export type InteractionMode = (typeof INTERACTION_MODES)[number];
