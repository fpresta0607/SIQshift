import type { Context } from "hono";

import { AppError } from "./errors.js";

export interface RequestLimit {
  maxRequests: number;
  windowMs: number;
}

/**
 * What one signed-in account may send in a minute. The desktop uploads a
 * backlog one acknowledged batch at a time and a dashboard opens with a
 * handful of reads, so honest traffic stays far below it; a client looping
 * on the API does not.
 */
export const ACCOUNT_REQUEST_LIMIT: RequestLimit = { maxRequests: 600, windowMs: 60_000 };

/**
 * Invite code attempts per account, whichever path carries the code. A person
 * who mistypes a code tries again a few times; guessing one takes millions.
 */
export const INVITE_ATTEMPT_LIMIT: RequestLimit = { maxRequests: 10, windowMs: 15 * 60_000 };

/** Counts one request under `key`, and refuses it with `rate_limited` once the key's window is spent. */
export type RequestLimiter = (context: Context, key: string) => void;

/**
 * A count per key in fixed windows aligned to the clock, held in this process.
 * Every count is dropped together when a window ends, so memory never holds
 * more keys than one window saw. Keys are verified account ids, never anything
 * a caller can choose, so a caller cannot spread its requests over fresh keys.
 */
export function createRequestLimiter(limit: RequestLimit, clock: () => Date): RequestLimiter {
  let windowStart = Number.NaN;
  let counts = new Map<string, number>();
  return (context, key) => {
    const now = clock().getTime();
    const currentWindowStart = now - (now % limit.windowMs);
    if (currentWindowStart !== windowStart) {
      windowStart = currentWindowStart;
      counts = new Map();
    }
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count <= limit.maxRequests) return;
    context.header("retry-after", String(Math.ceil((currentWindowStart + limit.windowMs - now) / 1_000)));
    throw new AppError("rate_limited", "Too many requests. Try again shortly.");
  };
}
