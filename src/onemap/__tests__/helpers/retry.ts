/**
 * Stands in for the real backoff in tests of code that retries: delays are
 * recorded in `sleeps` instead of waited for, and jitter is fixed at half of
 * the maximum delay. So with the 200ms base delay, the retries wait 100ms,
 * then 200ms, and so on.
 */
export function fakeBackoff() {
  const sleeps: number[] = []
  return {
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
  }
}

/** A response whose body records whether it was cancelled unread. */
export function trackedResponse(status: number, statusText: string) {
  let cancelled = false
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true
      },
    }),
    { status, statusText },
  )
  return { response, wasCancelled: () => cancelled }
}
