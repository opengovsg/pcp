import assert from 'node:assert/strict'
import type { KvNamespaceLike } from '../../kv-store.ts'

type PutOptions = Parameters<KvNamespaceLike['put']>[2]

/**
 * An in-memory stand-in for a Workers KV namespace. `raw` holds the stored
 * strings, and `putOptions` the options (including metadata) passed with the
 * latest put of each key. Like real KV, it rejects an `expirationTtl` under
 * 60 seconds. It never expires entries itself, which mimics KV serving a
 * cached copy after expiry.
 */
export function fakeKv(): KvNamespaceLike & {
  raw: Map<string, string>
  putOptions: Map<string, PutOptions>
} {
  const raw = new Map<string, string>()
  const putOptions = new Map<string, PutOptions>()
  return {
    raw,
    putOptions,
    async getWithMetadata(key, type) {
      assert.equal(type, 'json')
      const value = raw.get(key)
      return {
        value: value === undefined ? null : JSON.parse(value),
        metadata: value === undefined ? null : (putOptions.get(key)?.metadata ?? null),
      }
    },
    async put(key, value, options) {
      if (options?.expirationTtl !== undefined && options.expirationTtl < 60) {
        throw new Error(
          `KV PUT failed: 400 Invalid expiration_ttl of ${options.expirationTtl}. ` +
            'Expiration TTL must be at least 60.',
        )
      }
      raw.set(key, value)
      putOptions.set(key, options)
    },
    async delete(key) {
      raw.delete(key)
      putOptions.delete(key)
    },
  }
}
