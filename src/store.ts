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
