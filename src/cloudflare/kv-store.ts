import type { Store } from '../store/index.ts'

/**
 * The subset of Cloudflare's KVNamespace binding that the store uses.
 * Declared here so this module needs no Cloudflare type dependency; the real
 * binding satisfies it structurally.
 */
export interface KvNamespaceLike {
  getWithMetadata(key: string, type: 'json'): Promise<{ value: unknown; metadata: unknown }>
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; metadata?: unknown },
  ): Promise<void>
  delete(key: string): Promise<void>
}

/** Stored as KV metadata on entries written with a TTL. */
interface EntryMetadata {
  /** When the entry expires, in milliseconds since the epoch. */
  expiresAt: number
}

/**
 * A Store backed by Workers KV. Values are stored as JSON.
 *
 * KV is eventually consistent: a write can take up to about 60s to be visible
 * in other locations, and writes to the same key are limited to one per second.
 * Use `prefix` to keep several stores apart within one namespace.
 *
 * TTLs are passed to KV unchanged as its native `expirationTtl`, so KV deletes
 * expired entries itself. KV may still serve a cached copy for a while after
 * that, so the expiry time is also kept in the entry's KV metadata and checked
 * on every read: an entry is never returned once its TTL has passed.
 *
 * KV does not accept a TTL under 60 seconds. `set()` with a shorter
 * `ttlSeconds` rejects with KV's error, and nothing is written: any existing
 * entry for the key is left as it was. The TTL is neither raised nor dropped,
 * so the caller decides what to do. With `setBestEffort()`, the failure is
 * logged and the request carries on.
 */
export function createKvStore<V>(
  kv: KvNamespaceLike,
  prefix = '',
  { now = Date.now }: { now?: () => number } = {},
): Store<V> {
  return {
    async get(key) {
      const { value, metadata } = await kv.getWithMetadata(prefix + key, 'json')
      if (value === null) {
        return undefined
      }
      const { expiresAt } = (metadata ?? {}) as Partial<EntryMetadata>
      if (typeof expiresAt === 'number' && now() >= expiresAt) {
        return undefined
      }
      return value as V
    },
    async set(key, value, options) {
      const serialised = JSON.stringify(value)
      if (options?.ttlSeconds === undefined) {
        await kv.put(prefix + key, serialised)
      } else {
        const metadata: EntryMetadata = { expiresAt: now() + options.ttlSeconds * 1000 }
        await kv.put(prefix + key, serialised, { expirationTtl: options.ttlSeconds, metadata })
      }
    },
    async delete(key) {
      await kv.delete(prefix + key)
    },
  }
}
