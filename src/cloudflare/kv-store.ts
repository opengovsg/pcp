import type { Store } from '../store.ts'

/**
 * The subset of Cloudflare's KVNamespace binding that the store uses.
 * Declared here so this module needs no Cloudflare type dependency; the real
 * binding satisfies it structurally.
 */
export interface KvNamespaceLike {
  get(key: string, type: 'json'): Promise<unknown>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

/**
 * A Store backed by Workers KV. Values are stored as JSON.
 *
 * KV is eventually consistent: a write can take up to about 60s to be visible
 * in other locations, and writes to the same key are limited to one per second.
 * Use `prefix` to keep several stores apart within one namespace.
 *
 * TTLs map to KV's native `expirationTtl`, so KV deletes expired entries itself.
 * KV rejects TTLs under 60 seconds.
 */
export function createKvStore<V>(kv: KvNamespaceLike, prefix = ''): Store<V> {
  return {
    async get(key) {
      const value = await kv.get(prefix + key, 'json')
      return value === null ? undefined : (value as V)
    },
    async set(key, value, options) {
      const serialised = JSON.stringify(value)
      if (options?.ttlSeconds === undefined) {
        await kv.put(prefix + key, serialised)
      } else {
        await kv.put(prefix + key, serialised, { expirationTtl: options.ttlSeconds })
      }
    },
    async delete(key) {
      await kv.delete(prefix + key)
    },
  }
}
