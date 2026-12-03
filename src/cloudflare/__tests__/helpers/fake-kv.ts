import assert from 'node:assert/strict'
import type { KvNamespaceLike } from '../../kv-store.ts'

type PutOptions = Parameters<KvNamespaceLike['put']>[2]

/**
 * An in-memory stand-in for a Workers KV namespace. `raw` holds the stored
 * strings, and `putOptions` the options passed with the latest put of each key.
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
    async get(key, type) {
      assert.equal(type, 'json')
      const value = raw.get(key)
      return value === undefined ? null : JSON.parse(value)
    },
    async put(key, value, options) {
      raw.set(key, value)
      putOptions.set(key, options)
    },
    async delete(key) {
      raw.delete(key)
    },
  }
}
