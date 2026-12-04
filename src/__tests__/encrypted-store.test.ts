import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEncryptedStore, decodeEncryptionKey } from '../encrypted-store.ts'
import { createMemoryStore, type SetOptions, type Store } from '../store.ts'

const KEY_A = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=' // bytes 0..31
const KEY_B = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=' // bytes 32..63

function setup(key = KEY_A, inner: Store<string> = createMemoryStore<string>()) {
  return { inner, store: createEncryptedStore<string>(inner, decodeEncryptionKey(key)) }
}

test('decodeEncryptionKey accepts 32 bytes of base64, ignoring surrounding whitespace', () => {
  const bytes = decodeEncryptionKey(`  ${KEY_A}\n`)
  assert.equal(bytes.length, 32)
  assert.deepEqual(Array.from(bytes.subarray(0, 3)), [0, 1, 2])
})

test('decodeEncryptionKey rejects invalid base64', () => {
  assert.throws(() => decodeEncryptionKey('not base64!'), /not valid base64/)
})

test('decodeEncryptionKey rejects keys that are not 32 bytes', () => {
  assert.throws(() => decodeEncryptionKey(btoa('x'.repeat(16))), /must be 32 bytes, got 16/)
  assert.throws(() => decodeEncryptionKey(''), /must be 32 bytes, got 0/)
})

test('values round-trip, but the inner store only ever sees ciphertext', async () => {
  const { inner, store } = setup()

  await store.set('access', 'secret-token')

  assert.equal(await store.get('access'), 'secret-token')
  const stored = await inner.get('access')
  assert.ok(stored)
  assert.match(stored, /^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/)
  assert.ok(!stored.includes('secret-token'))
  assert.ok(!atob(stored.split('.')[1]).includes('secret-token'))
})

test('non-string JSON values round-trip too', async () => {
  const inner = createMemoryStore<string>()
  const store = createEncryptedStore<{ n: number }>(inner, decodeEncryptionKey(KEY_A))
  await store.set('k', { n: 1 })
  assert.deepEqual(await store.get('k'), { n: 1 })
})

test('each write uses a fresh IV, so equal values give different ciphertexts', async () => {
  const { inner, store } = setup()
  await store.set('a', 'same')
  await store.set('b', 'same')
  const [a, b] = [await inner.get('a'), await inner.get('b')]
  assert.notEqual(a?.split('.')[0], b?.split('.')[0])
  assert.notEqual(a, b)
})

test('missing keys return undefined', async () => {
  assert.equal(await setup().store.get('missing'), undefined)
})

test('delete removes the entry from the inner store', async () => {
  const { inner, store } = setup()
  await store.set('k', 'v')
  await store.delete('k')
  assert.equal(await inner.get('k'), undefined)
  assert.equal(await store.get('k'), undefined)
})

test('TTLs are passed through to the inner store', async () => {
  const inner = createMemoryStore<string>()
  const seen: (SetOptions | undefined)[] = []
  const spy: Store<string> = {
    ...inner,
    async set(key, value, options) {
      seen.push(options)
      await inner.set(key, value, options)
    },
  }
  const { store } = setup(KEY_A, spy)

  await store.set('a', 'v', { ttlSeconds: 120 })
  await store.set('b', 'v')

  assert.deepEqual(seen, [{ ttlSeconds: 120 }, undefined])
})

test('entries that cannot be decrypted are treated as missing, with a warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const inner = createMemoryStore<string>()
  const { store } = setup(KEY_A, inner)
  await store.set('good', 'v')
  const good = (await inner.get('good')) as string
  const [iv, ciphertext] = good.split('.')

  // Plaintext written before encryption was turned on.
  await inner.set('legacy', 'plain-token')
  // Not in <iv>.<ciphertext> form.
  await inner.set('too-many-parts', `${good}.extra`)
  // One flipped ciphertext bit fails authentication.
  const bytes = Uint8Array.from(atob(ciphertext), (c) => c.charCodeAt(0))
  bytes[0] ^= 1
  await inner.set('tampered', `${iv}.${btoa(String.fromCharCode(...bytes))}`)
  // A valid ciphertext moved to another key fails, since the key is bound as AAD.
  await inner.set('moved', good)

  for (const key of ['legacy', 'too-many-parts', 'tampered', 'moved']) {
    assert.equal(await store.get(key), undefined, key)
  }
  assert.equal(warn.mock.callCount(), 4)
  assert.match(String(warn.mock.calls[0].arguments[0]), /"legacy"/)
  assert.equal(await store.get('good'), 'v')
})

test('after a key rotation, old entries read as missing and new writes work', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const inner = createMemoryStore<string>()
  await setup(KEY_A, inner).store.set('access', 'old')

  const rotated = setup(KEY_B, inner).store
  assert.equal(await rotated.get('access'), undefined)
  await rotated.set('access', 'new')
  assert.equal(await rotated.get('access'), 'new')
})
