export const ACCESS_SCOPES = ["pterodactyl", "command_center", "both"] as const;

export type AccessScope = typeof ACCESS_SCOPES[number];
export type AccessCapability = "pterodactyl" | "command_center";

export function parseAccessScope(value: unknown, fallback: AccessScope = "both"): AccessScope {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string" && (ACCESS_SCOPES as readonly string[]).includes(value)) return value as AccessScope;
  throw new Error("Access scope must be pterodactyl, command_center or both.");
}

export function hasAccess(scope: AccessScope, capability: AccessCapability): boolean {
  return scope === "both" || scope === capability;
}

/** True when `requested` grants nothing beyond what `allowed` already has. */
export function isScopeWithin(requested: AccessScope, allowed: AccessScope): boolean {
  return allowed === "both" || requested === allowed;
}
