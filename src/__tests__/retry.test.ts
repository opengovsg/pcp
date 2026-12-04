import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withRetry } from '../retry.ts'

/** Backoff is recorded, not waited for, and jitter is fixed at half of the maximum delay. */
function deps() {
  const sleeps: number[] = []
  return {
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
  }
}

/** An attempt that returns each result in turn, then the last one again. */
function attempts<T>(...results: T[]) {
  let calls = 0
  return {
    run: async () => results[Math.min(calls++, results.length - 1)],
    calls: () => calls,
  }
}

test('returns the first result without waiting when it is not retryable', async () => {
  const d = deps()
  const a = attempts('ok')

  assert.equal(await withRetry(a.run, (r) => r !== 'ok', d), 'ok')

  assert.equal(a.calls(), 1)
  assert.deepEqual(d.sleeps, [])
})

test('retries with jittered exponential backoff until a result is not retryable', async () => {
  const d = deps()
  const a = attempts('busy', 'busy', 'ok')

  assert.equal(await withRetry(a.run, (r) => r === 'busy', d), 'ok')

  assert.equal(a.calls(), 3)
  // Full jitter: random() * (200ms * 2^retry), here with random() = 0.5.
  assert.deepEqual(d.sleeps, [100, 200])
})

test('returns the last result after three attempts, rather than throwing', async () => {
  const d = deps()
  const a = attempts('busy-1', 'busy-2', 'busy-3', 'ok')

  assert.equal(await withRetry(a.run, (r) => r.startsWith('busy'), d), 'busy-3')

  assert.equal(a.calls(), 3)
  assert.equal(d.sleeps.length, 2)
})

test('an attempt that throws propagates, without a retry', async () => {
  const d = deps()

  await assert.rejects(
    withRetry(
      async () => {
        throw new Error('network down')
      },
      () => true,
      d,
    ),
    { message: 'network down' },
  )

  assert.deepEqual(d.sleeps, [])
})

test('waits with setTimeout and Math.random when no sleep or random is given', async () => {
  const a = attempts('busy', 'ok')

  // The one retry waits a real, jittered delay of under 200ms.
  assert.equal(await withRetry(a.run, (r) => r === 'busy'), 'ok')
  assert.equal(a.calls(), 2)
})
