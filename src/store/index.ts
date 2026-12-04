/**
 * A minimal async key-value store.
 *
 * Values must be JSON-serialisable, so that implementations backed by a shared
 * remote store (e.g. Workers KV, DynamoDB, Redis) can serialise them.
 *
 * Contract: once an entry's TTL has passed, `get()` never returns it, even if
 * the backing store has not deleted it yet. Many backends expire entries
 * lazily or serve cached copies, so implementations must check expiry on read
 * rather than rely on the backend alone. Callers can then trust anything
 * `get()` returns to be within its TTL.
 */
export interface Store<V> {
  get(key: string): Promise<V | undefined>
  set(key: string, value: V, options?: SetOptions): Promise<void>
  delete(key: string): Promise<void>
}

export interface SetOptions {
  /** Seconds until the entry expires. Omit to keep the entry until it is deleted. */
  ttlSeconds?: number
}

/**
 * Writes a value, logging instead of throwing if the write fails. Use this for
 * cache-style writes, where a failed write (e.g. Workers KV rate-limiting
 * repeated writes to one key) should not fail the request that produced it.
 */
export async function setBestEffort<V>(
  store: Store<V>,
  key: string,
  value: V,
  options?: SetOptions,
): Promise<void> {
  try {
    await store.set(key, value, options)
  } catch (err) {
    console.warn(`Store write failed for key "${key}":`, err)
  }
}

/**
 * An in-process store backed by a Map. State is local to this instance.
 * Expired entries are treated as missing, and removed when next read.
 */
export function createMemoryStore<V>({ now = Date.now }: { now?: () => number } = {}): Store<V> {
  const entries = new Map<string, { value: V; expiresAt?: number }>()
  return {
    async get(key) {
      const entry = entries.get(key)
      if (entry?.expiresAt !== undefined && now() >= entry.expiresAt) {
        entries.delete(key)
        return undefined
      }
      return entry?.value
    },
    async set(key, value, options) {
      const expiresAt =
        options?.ttlSeconds === undefined ? undefined : now() + options.ttlSeconds * 1000
      entries.set(key, { value, expiresAt })
    },
    async delete(key) {
      entries.delete(key)
    },
  }
}
