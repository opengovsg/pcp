import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore, setBestEffort, type Store } from "../store.ts";

test("setBestEffort writes the value", async () => {
  const store = createMemoryStore<string>();
  await setBestEffort(store, "k", "v");
  assert.equal(await store.get("k"), "v");
});

test("setBestEffort logs a failed write instead of throwing", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const failing: Store<string> = {
    ...createMemoryStore<string>(),
    async set() {
      throw new Error("429 Too Many Requests");
    },
  };

  await setBestEffort(failing, "k", "v");

  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /"k"/);
});

test("get returns undefined for a missing key", async () => {
  const store = createMemoryStore<string>();
  assert.equal(await store.get("missing"), undefined);
});

test("set then get returns the stored value", async () => {
  const store = createMemoryStore<{ n: number }>();
  await store.set("k", { n: 1 });
  assert.deepEqual(await store.get("k"), { n: 1 });
});

test("set overwrites an existing value", async () => {
  const store = createMemoryStore<string>();
  await store.set("k", "a");
  await store.set("k", "b");
  assert.equal(await store.get("k"), "b");
});

test("delete removes a value, and deleting a missing key is a no-op", async () => {
  const store = createMemoryStore<string>();
  await store.set("k", "a");
  await store.delete("k");
  assert.equal(await store.get("k"), undefined);
  await store.delete("never-set");
});

test("separate stores do not share entries", async () => {
  const a = createMemoryStore<string>();
  const b = createMemoryStore<string>();
  await a.set("k", "a");
  assert.equal(await b.get("k"), undefined);
});
