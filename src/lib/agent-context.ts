import { AsyncLocalStorage } from "node:async_hooks";

// All registered AI identities are peers. The bootstrap identity is an
// operator credential for initial provisioning, not a higher AI role.
export type AgentRole = "owner" | "peer";
export interface AgentIdentity { id: string; name: string; role: AgentRole; }
const context = new AsyncLocalStorage<AgentIdentity>();
export function runWithAgent<T>(identity: AgentIdentity, callback: () => T): T {
  return context.run(identity, callback);
}
export function currentAgent(): AgentIdentity | undefined { return context.getStore(); }
