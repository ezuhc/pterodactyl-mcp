/**
 * Failure handling for AI providers. Pure logic with no I/O so it can be unit tested:
 * classify what went wrong, decide whether a retry is worthwhile, order the fallback
 * candidates and turn technical errors into messages a person can act on.
 */

export type FailureKind =
  | "quota"
  | "rate_limit"
  | "auth"
  | "timeout"
  | "server"
  | "network"
  | "empty"
  | "bad_request"
  | "key_unreadable"
  | "unknown";

export class ProviderError extends Error {
  readonly kind: FailureKind;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, kind: FailureKind, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// Providers report "you are out of money/credit" with different status codes (402, 429, even 400),
// so the wording is checked as well as the status.
const QUOTA_PATTERN =
  /insufficient[_ ]quota|exceeded your (current )?quota|quota (has been )?exceeded|out of (credits?|quota)|credit balance|insufficient (funds|balance|credits?)|billing|payment required|resource[_ ]exhausted|usage limit|spending limit|monthly limit|daily limit/i;

export function classifyFailure(status: number | undefined, message: string): FailureKind {
  const text = String(message ?? "");
  if (status === 402 || QUOTA_PATTERN.test(text)) return "quota";
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "timeout";
  if (status !== undefined && status >= 500) return "server";
  if (status === 400 || status === 404 || status === 422) return "bad_request";
  return "unknown";
}

/** Only transient failures are worth one more attempt on the same provider. */
export function isRetryable(kind: FailureKind): boolean {
  return kind === "rate_limit" || kind === "server" || kind === "network";
}

/** Parse a Retry-After header (seconds or an HTTP date) into milliseconds, capped at one minute. */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 0), 60000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 60000);
  return undefined;
}

export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  return new ProviderError(error instanceof Error ? error.message : String(error), "unknown");
}

const MAX_RETRY_WAIT_MS = 8000;

/** Run once; if the failure is transient and the wait is short, run exactly one more time. */
export async function withRetry<T>(
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const failure = toProviderError(error);
    if (!isRetryable(failure.kind)) throw error;
    if (failure.retryAfterMs !== undefined && failure.retryAfterMs > MAX_RETRY_WAIT_MS) throw error;
    await sleep(failure.retryAfterMs ?? 1500);
    return await run();
  }
}

/** The selected provider first, then every other connected provider (when fallback is on). */
export function fallbackOrder(selected: string, configured: readonly string[], enabled: boolean): string[] {
  if (!enabled) return [selected];
  const rest = configured.filter((provider, index) => provider !== selected && configured.indexOf(provider) === index);
  return [selected, ...rest];
}

export interface Failure {
  provider: string;
  error: ProviderError;
}

export type FallbackResult<T> =
  | { ok: true; provider: string; value: T; failures: Failure[] }
  | { ok: false; failures: Failure[] };

/** Try each provider in order and stop at the first success; every failure is kept for reporting. */
export async function runWithFallback<T>(
  order: readonly string[],
  run: (provider: string) => Promise<T>,
): Promise<FallbackResult<T>> {
  const failures: Failure[] = [];
  for (const provider of order) {
    try {
      return { ok: true, provider, value: await run(provider), failures };
    } catch (error) {
      failures.push({ provider, error: toProviderError(error) });
    }
  }
  return { ok: false, failures };
}

/** A message a person can act on. `label` is the provider's display name. */
export function friendlyFailure(label: string, error: ProviderError): string {
  switch (error.kind) {
    case "quota":
      return `${label} has run out of credit or quota. Top up that account, or pick another AI.`;
    case "rate_limit":
      return `${label} is rate-limiting requests right now. Wait a minute and try again.`;
    case "auth":
      return `${label} rejected the saved API key. Re-enter it under AI connections.`;
    case "timeout":
      return `${label} did not answer in time.`;
    case "server":
      return `${label} is having an outage${error.status ? ` (HTTP ${error.status})` : ""}.`;
    case "network":
      return `Could not reach ${label}.`;
    case "empty":
      return `${label} returned an empty answer.`;
    case "key_unreadable":
      return `The saved API key for ${label} cannot be read. COMMAND_CENTER_ENCRYPTION_KEY has probably changed. Re-enter the key under AI connections.`;
    case "bad_request":
      return `${label} rejected the request: ${error.message}`;
    default:
      return `${label} failed: ${error.message}`;
  }
}
