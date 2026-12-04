/** Total tries, counting the first. */
const MAX_ATTEMPTS = 3
const BACKOFF_BASE_MS = 200

export interface RetryDeps {
  /** Waits between retries. Injectable so tests need not wait. */
  sleep?: (ms: number) => Promise<void>
  /** Returns a number in [0, 1), for backoff jitter. */
  random?: () => number
}

/**
 * Runs `attempt`, and runs it again while `shouldRetry` says its result is
 * worth another try, up to three attempts in all. Waits between attempts with
 * exponential backoff and full jitter, so callers that fail together do not
 * retry together. Once attempts run out the last result is returned, for the
 * caller to report. An attempt that throws is not retried.
 */
export async function withRetry<T>(
  attempt: () => Promise<T>,
  shouldRetry: (result: T) => boolean,
  {
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  }: RetryDeps = {},
): Promise<T> {
  for (let tries = 1; tries < MAX_ATTEMPTS; tries++) {
    const result = await attempt()
    if (!shouldRetry(result)) {
      return result
    }
    await sleep(random() * BACKOFF_BASE_MS * 2 ** (tries - 1))
  }
  return attempt()
}
