import { AsyncLocalStorage } from "node:async_hooks";

export type AgentRole = "owner" | "manager" | "worker" | "observer";
export interface AgentIdentity { id: string; name: string; role: AgentRole; }
const context = new AsyncLocalStorage<AgentIdentity>();
export function runWithAgent<T>(identity: AgentIdentity, callback: () => T): T {
  return context.run(identity, callback);
}
export function currentAgent(): AgentIdentity | undefined { return context.getStore(); }
