import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKvStore } from '../kv-store.ts'
import { fakeKv } from './helpers/fake-kv.ts'

test('get returns undefined for a missing key', async () => {
  const store = createKvStore<string>(fakeKv())
  assert.equal(await store.get('missing'), undefined)
})

test('set stores values as JSON, and get parses them back', async () => {
  const kv = fakeKv()
  const store = createKvStore<{ value: string; expiresAt: number }>(kv)

  await store.set('access', { value: 'tok', expiresAt: 123 })

  assert.equal(kv.raw.get('access'), '{"value":"tok","expiresAt":123}')
  assert.deepEqual(await store.get('access'), { value: 'tok', expiresAt: 123 })
})

test('string values round-trip, including JSON text', async () => {
  const store = createKvStore<string>(fakeKv())
  const payload = '{"found":1,"results":[{}]}'

  await store.set('k', payload)

  assert.equal(await store.get('k'), payload)
})

test('delete removes a value', async () => {
  const store = createKvStore<string>(fakeKv())
  await store.set('k', 'v')
  await store.delete('k')
  assert.equal(await store.get('k'), undefined)
})

test('prefix namespaces keys so stores sharing one namespace stay apart', async () => {
  const kv = fakeKv()
  const tokens = createKvStore<string>(kv, 'token:')
  const cache = createKvStore<string>(kv, 'cache:')

  await tokens.set('k', 't')
  await cache.set('k', 'c')

  assert.deepEqual([...kv.raw.keys()].toSorted(), ['cache:k', 'token:k'])
  assert.equal(await tokens.get('k'), 't')
  assert.equal(await cache.get('k'), 'c')
  await tokens.delete('k')
  assert.equal(await cache.get('k'), 'c')
})

test('a TTL is passed to KV as expirationTtl', async () => {
  const kv = fakeKv()
  await createKvStore<string>(kv, 'cache:').set('k', 'v', { ttlSeconds: 31_536_000 })
  assert.deepEqual(kv.putOptions.get('cache:k'), { expirationTtl: 31_536_000 })
})

test('without a TTL, no put options are sent', async () => {
  const kv = fakeKv()
  await createKvStore<string>(kv).set('k', 'v')
  assert.equal(kv.putOptions.get('k'), undefined)
  assert.equal(kv.raw.get('k'), '"v"')
})

test('KV errors propagate to the caller', async () => {
  const kv = fakeKv()
  kv.put = async () => {
    throw new Error('KV PUT failed: 429 Too Many Requests')
  }
  await assert.rejects(createKvStore<string>(kv).set('k', 'v'), /429/)
})
