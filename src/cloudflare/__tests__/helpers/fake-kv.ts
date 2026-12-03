import assert from "node:assert/strict";
import type { KvNamespaceLike } from "../../kv-store.ts";

/** An in-memory stand-in for a Workers KV namespace. `raw` holds the stored strings. */
export function fakeKv(): KvNamespaceLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    async get(key, type) {
      assert.equal(type, "json");
      const value = raw.get(key);
      return value === undefined ? null : JSON.parse(value);
    },
    async put(key, value) {
      raw.set(key, value);
    },
    async delete(key) {
      raw.delete(key);
    },
  };
}
