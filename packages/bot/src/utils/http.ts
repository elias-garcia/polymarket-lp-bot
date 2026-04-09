import type { z } from "zod";
import type { LogAdapter } from "../domain/log";

export type HttpMethod = "GET" | "POST" | "DELETE";

// Transient status codes that warrant a retry with backoff.
// 425 (matching engine restarting) is intentionally excluded: the engine can
// be down for ~90s and the 15-second tick cadence already provides natural
// retries. Blocking here would delay ticks without improving the outcome.
// 429 = rate limited (brief, worth waiting out)
// 5xx = momentary server errors
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1_000; // 1s → 2s → 4s

/**
 * JSON-over-HTTP request helper with zod response validation.
 *
 * - Serializes `body` as JSON when provided.
 * - Automatically retries on transient errors (425, 429, 5xx) with
 *   exponential backoff (1s, 2s, 4s). Gives up after 3 retries.
 * - Throws on non-2xx responses with status code and response text.
 * - Parses the response body through the given zod schema — no `as` casts.
 */
export async function request<T>(
  baseUrl: string,
  method: HttpMethod,
  path: string,
  headers: Record<string, string>,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  log: LogAdapter,
  body?: unknown,
): Promise<T> {
  const url = `${baseUrl}${path}`;

  const init: RequestInit = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  };

  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }

  log.debug({ method, path, body: body ?? null }, "HTTP → request");

  let attempt = 0;
  while (true) {
    const res = await fetch(url, init);

    if (res.ok) {
      const json: unknown = await res.json();
      log.debug({ method, path, status: res.status, body: json }, "HTTP ← response");
      return schema.parse(json);
    }

    const text = await res.text();
    log.warn(
      { method, path, status: res.status, responseBody: text },
      "HTTP ← error response",
    );

    if (RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RETRIES) {
      const delayMs = RETRY_BASE_MS * Math.pow(2, attempt);
      attempt++;
      log.warn(
        { method, path, status: res.status, attempt, delayMs },
        `HTTP request failed with transient error — retrying in ${delayMs.toString()}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }

    log.error({ method, path, status: res.status }, "HTTP request failed");
    throw new Error(`${method} ${path} failed (${res.status.toString()}): ${text}`);
  }
}

/** Split an array into chunks of at most `size`. */
export function chunk<T>(
  items: ReadonlyArray<T>,
  size: number,
): ReadonlyArray<ReadonlyArray<T>> {
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Process items in batches, calling `fn` for each chunk and collecting results.
 *
 * - Chunks `items` into groups of `batchSize`.
 * - Calls `fn` sequentially for each chunk.
 * - On success, the chunk result is appended to the output.
 * - On error, `onError` is called with the error and the failed chunk.
 *   Whatever `onError` returns is appended as the result for that chunk.
 *   If `onError` is not provided, failed chunks are silently skipped.
 */
export async function batched<TItem, TResult>(
  items: ReadonlyArray<TItem>,
  batchSize: number,
  fn: (batch: ReadonlyArray<TItem>) => Promise<TResult>,
  onError?: (error: unknown, batch: ReadonlyArray<TItem>) => TResult,
): Promise<TResult[]> {
  const batches = chunk(items, batchSize);
  const results: TResult[] = [];

  for (const batch of batches) {
    try {
      results.push(await fn(batch));
    } catch (error: unknown) {
      if (onError !== undefined) {
        results.push(onError(error, batch));
      }
    }
  }

  return results;
}
