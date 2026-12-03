import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore, setBestEffort, type Store } from '../store.ts'

test('setBestEffort writes the value', async () => {
  const store = createMemoryStore<string>()
  await setBestEffort(store, 'k', 'v')
  assert.equal(await store.get('k'), 'v')
})

test('setBestEffort logs a failed write instead of throwing', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const failing: Store<string> = {
    ...createMemoryStore<string>(),
    async set() {
      throw new Error('429 Too Many Requests')
    },
  }

  await setBestEffort(failing, 'k', 'v')

  assert.equal(warn.mock.callCount(), 1)
  assert.match(String(warn.mock.calls[0].arguments[0]), /"k"/)
})

test('setBestEffort passes options through to the store', async () => {
  const seen: unknown[] = []
  const spy: Store<string> = {
    ...createMemoryStore<string>(),
    async set(_key, _value, options) {
      seen.push(options)
    },
  }

  await setBestEffort(spy, 'k', 'v', { ttlSeconds: 60 })
  await setBestEffort(spy, 'k', 'v')

  assert.deepEqual(seen, [{ ttlSeconds: 60 }, undefined])
})

function fakeClock(start = 1_700_000_000_000) {
  let now = start
  return {
    now: () => now,
    advance(ms: number) {
      now += ms
    },
  }
}

test('an entry with a TTL is returned until it expires, then treated as missing', async () => {
  const clock = fakeClock()
  const store = createMemoryStore<string>({ now: clock.now })
  await store.set('k', 'v', { ttlSeconds: 60 })

  clock.advance(59_999)
  assert.equal(await store.get('k'), 'v')
  clock.advance(1)
  assert.equal(await store.get('k'), undefined)
})

test('an expired entry stays gone even if the clock goes backwards', async () => {
  const clock = fakeClock()
  const store = createMemoryStore<string>({ now: clock.now })
  await store.set('k', 'v', { ttlSeconds: 60 })

  clock.advance(60_000)
  assert.equal(await store.get('k'), undefined)
  clock.advance(-60_000)
  assert.equal(await store.get('k'), undefined)
})

test('an entry without a TTL never expires', async () => {
  const clock = fakeClock()
  const store = createMemoryStore<string>({ now: clock.now })
  await store.set('k', 'v')

  clock.advance(100 * 365 * 24 * 3600_000)
  assert.equal(await store.get('k'), 'v')
})

test('overwriting an entry replaces its TTL', async () => {
  const clock = fakeClock()
  const store = createMemoryStore<string>({ now: clock.now })

  await store.set('k', 'a', { ttlSeconds: 60 })
  clock.advance(30_000)
  await store.set('k', 'b', { ttlSeconds: 60 })
  clock.advance(45_000)
  assert.equal(await store.get('k'), 'b')

  await store.set('k', 'c')
  clock.advance(3600_000)
  assert.equal(await store.get('k'), 'c')
})

test('TTLs use the real clock by default', async () => {
  const store = createMemoryStore<string>()
  await store.set('k', 'v', { ttlSeconds: 3600 })
  assert.equal(await store.get('k'), 'v')
})

test('get returns undefined for a missing key', async () => {
  const store = createMemoryStore<string>()
  assert.equal(await store.get('missing'), undefined)
})

test('set then get returns the stored value', async () => {
  const store = createMemoryStore<{ n: number }>()
  await store.set('k', { n: 1 })
  assert.deepEqual(await store.get('k'), { n: 1 })
})

test('set overwrites an existing value', async () => {
  const store = createMemoryStore<string>()
  await store.set('k', 'a')
  await store.set('k', 'b')
  assert.equal(await store.get('k'), 'b')
})

test('delete removes a value, and deleting a missing key is a no-op', async () => {
  const store = createMemoryStore<string>()
  await store.set('k', 'a')
  await store.delete('k')
  assert.equal(await store.get('k'), undefined)
  await store.delete('never-set')
})

test('separate stores do not share entries', async () => {
  const a = createMemoryStore<string>()
  const b = createMemoryStore<string>()
  await a.set('k', 'a')
  assert.equal(await b.get('k'), undefined)
})
