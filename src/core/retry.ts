export type SyncErrorKind =
  | "network"
  | "auth-expired"
  | "forbidden"
  | "not-found"
  | "rate-limit"
  | "server"
  | "permanent";

export class SyncHttpError extends Error {
  readonly status: number;
  readonly kind: SyncErrorKind;

  constructor(status: number, message: string, kind?: SyncErrorKind) {
    super(message);
    this.name = "SyncHttpError";
    this.status = status;
    this.kind = kind ?? classifyHttpStatus(status);
  }
}

export function classifyHttpStatus(status: number): SyncErrorKind {
  if (status === 401) return "auth-expired";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 429) return "rate-limit";
  if (status >= 500) return "server";
  return "permanent";
}

export function classifyError(err: unknown): SyncErrorKind {
  if (err instanceof SyncHttpError) return err.kind;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes("401") || msg.includes("unauthorized") || msg.includes("invalid_grant") || msg.includes("token expired")) {
    return "auth-expired";
  }
  if (msg.includes("403") || msg.includes("forbidden") || msg.includes("insufficient")) {
    return "forbidden";
  }
  if (msg.includes("404") || msg.includes("not found")) {
    return "not-found";
  }
  if (msg.includes("429") || msg.includes("rate limit") || msg.includes("quota")) {
    return "rate-limit";
  }
  if (msg.includes("network") || msg.includes("timeout") || msg.includes("econn") || msg.includes("failed to fetch") || msg.includes("offline")) {
    return "network";
  }
  return "permanent";
}

export function isRetryable(kind: SyncErrorKind): boolean {
  return kind === "network" || kind === "rate-limit" || kind === "server";
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onAuthExpired?: () => Promise<boolean>;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const maxDelayMs = opts.maxDelayMs ?? 4000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let authRefreshTried = false;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const kind = classifyError(err);

      if (kind === "auth-expired" && opts.onAuthExpired && !authRefreshTried) {
        authRefreshTried = true;
        const refreshed = await opts.onAuthExpired();
        if (refreshed) {
          continue;
        }
      }

      if (!isRetryable(kind) || attempt >= maxAttempts) {
        throw err;
      }

      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      await sleep(delay);
    }
  }

  throw lastError;
}
