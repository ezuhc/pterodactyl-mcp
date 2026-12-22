/**
 * AI Mesh job rules. Pure logic with no I/O so it can be unit tested:
 * which targets exist, when chaining must stop, the daily cap, stale-job
 * recovery and the terse worker prompt that keeps delegation cheap.
 */

export const MAX_JOB_DEPTH = 3;
export const MAX_JOB_ATTEMPTS = 3;
export const MAX_JOB_PROMPT_CHARS = 30000;
export const MAX_JOB_RESULT_CHARS = 30000;
export const STALE_JOB_MS = 10 * 60 * 1000;
export const DEFAULT_JOB_DAILY_CAP = 60;

export const FREE_WORKER_SETUP =
  "Add a free worker key in the dashboard under AI Connections: a Google AI Studio (Gemini) key on the Google connection, " +
  "or an OpenAI-compatible router such as OpenRouter (base https://openrouter.ai/api/v1, model openrouter/free) " +
  "or Groq (base https://api.groq.com/openai/v1). Keys are encrypted server-side; never paste one in chat.";

export type JobTargetKind = "provider" | "any" | "peer";

const NATIVE_PROVIDERS = ["openai", "anthropic", "google", "deepseek"];

/** True for targets the dispatcher can wake itself (an API provider, or "any" of them). */
export function isApiTarget(target: string): boolean {
  return target === "any" || NATIVE_PROVIDERS.includes(target) || /^router_[a-f0-9]{20}$/.test(target);
}

/**
 * Validate a dispatch target against what is actually connected.
 * Fails fast with the available workers instead of queueing a job nobody runs.
 */
export function resolveJobTarget(
  target: string,
  configuredProviderIds: readonly string[],
  peerIds: readonly string[],
): { kind: JobTargetKind; target: string } {
  const wanted = String(target ?? "").trim();
  if (wanted === "any") {
    if (!configuredProviderIds.length) throw new Error(`No AI worker is connected yet, so there is nobody to wake. ${FREE_WORKER_SETUP}`);
    return { kind: "any", target: "any" };
  }
  if (isApiTarget(wanted)) {
    if (!configuredProviderIds.includes(wanted)) {
      const ready = configuredProviderIds.length ? configuredProviderIds.join(", ") : "none";
      throw new Error(`Worker "${wanted}" is not connected (connected: ${ready}). Call ai_workers for the list. ${FREE_WORKER_SETUP}`);
    }
    return { kind: "provider", target: wanted };
  }
  if (peerIds.includes(wanted)) return { kind: "peer", target: wanted };
  const workers = [...configuredProviderIds, ...peerIds];
  throw new Error(`Unknown job target "${wanted}". Available targets: ${workers.length ? workers.join(", ") + ", any" : "none yet"}. Call ai_workers for details.`);
}

/** Chaining stops at the depth cap so two AIs can never loop each other forever. */
export function canChain(depth: number): boolean {
  return Number.isFinite(depth) && depth < MAX_JOB_DEPTH;
}

export function parseDailyCap(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_JOB_DAILY_CAP;
}

export function dailyCapReached(jobsInLastDay: number, cap: number): boolean {
  return jobsInLastDay >= cap;
}

/** A running job older than the stale window was abandoned (restart/crash): retry it, or fail it for good. */
export function staleJobAction(attempts: number, startedAtMs: number, nowMs: number): "keep" | "requeue" | "fail" {
  if (!Number.isFinite(startedAtMs) || nowMs - startedAtMs < STALE_JOB_MS) return "keep";
  return attempts >= MAX_JOB_ATTEMPTS ? "fail" : "requeue";
}

export interface WorkerLine {
  role: "system" | "user";
  content: string;
}

/**
 * The worker prompt is deliberately terse: the requester pays tokens to read
 * the result, so the worker returns only the artifact, no preamble or recap.
 */
export function workerMessages(projectName: string, title: string, prompt: string): WorkerLine[] {
  return [
    {
      role: "system",
      content:
        `You are a worker AI in the EzUHC AI Mesh, project "${projectName}". Do exactly the job below and nothing else. ` +
        "Return only the requested artifact: no preamble, no recap of the request, no closing remarks. " +
        "For coding jobs use exactly these sections: RESULT (one line), PATCH (the code or unified diff), TESTS (what to run / expected outcome), RISKS (short, or 'none'). " +
        "For other jobs return the artifact directly. If the job is impossible or underspecified, reply with one line starting 'BLOCKED:' and what is missing. " +
        "Never invent file contents, APIs or results you were not given.",
    },
    { role: "user", content: `Job: ${title}\n\n${prompt}` },
  ];
}

/** Build the chained job's prompt: the follow-up instruction plus the previous result, within the prompt cap. */
export function chainPrompt(instruction: string, previousResult: string): string {
  const head = `${String(instruction ?? "").trim() || "Review the previous worker result below. Fix any errors and return the corrected final artifact."}\n\nPrevious worker result:\n`;
  return (head + String(previousResult ?? "")).slice(0, MAX_JOB_PROMPT_CHARS);
}
