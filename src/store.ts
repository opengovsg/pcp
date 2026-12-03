/**
 * A minimal async key-value store.
 *
 * Values must be JSON-serialisable, so that implementations backed by a shared
 * remote store (e.g. Workers KV, DynamoDB, Redis) can serialise them.
 */
export interface Store<V> {
  get(key: string): Promise<V | undefined>;
  set(key: string, value: V): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Writes a value, logging instead of throwing if the write fails. Use this for
 * cache-style writes, where a failed write (e.g. Workers KV rate-limiting
 * repeated writes to one key) should not fail the request that produced it.
 */
export async function setBestEffort<V>(store: Store<V>, key: string, value: V): Promise<void> {
  try {
    await store.set(key, value);
  } catch (err) {
    console.warn(`Store write failed for key "${key}":`, err);
  }
}

/** An in-process store backed by a Map. State is local to this instance. */
export function createMemoryStore<V>(): Store<V> {
  const entries = new Map<string, V>();
  return {
    async get(key) {
      return entries.get(key);
    },
    async set(key, value) {
      entries.set(key, value);
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}
