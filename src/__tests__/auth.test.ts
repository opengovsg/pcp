import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createTokenProvider, type TokenState } from '../auth.ts'
import { createMemoryStore, type SetOptions, type Store } from '../store.ts'

const REFRESH_URL = 'https://www.onemap.gov.sg/api/mcp/auth/v1/token/refresh'
const ACCESS_URL = 'https://www.onemap.gov.sg/api/mcp/auth/v1/token'
const T0 = 1_700_000_000_000 // ms; a whole number of seconds

interface Call {
  url: string
  body: any
}

/**
 * A fake OneMap token API. Refresh tokens last `refreshTtlMs` and access
 * tokens last `accessTtlMs`, counted from the fake clock.
 */
function fakeOneMap(opts: { refreshTtlMs?: number; accessTtlMs?: number } = {}) {
  const { refreshTtlMs = 24 * 3600_000, accessTtlMs = 3600_000 } = opts
  let clock = T0
  let refreshCount = 0
  let accessCount = 0
  const calls: Call[] = []
  const failures: Partial<Record<'refresh' | 'access', Response>> = {}

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, body: JSON.parse(init?.body as string) })
    if (url === REFRESH_URL) {
      if (failures.refresh) return failures.refresh
      refreshCount += 1
      return Response.json({
        refresh_token: `refresh-${refreshCount}`,
        expiry_timestamp: String((clock + refreshTtlMs) / 1000),
      })
    }
    if (url === ACCESS_URL) {
      if (failures.access) return failures.access
      accessCount += 1
      return Response.json({
        access_token: `access-${accessCount}`,
        expiry_timestamp: String((clock + accessTtlMs) / 1000),
      })
    }
    throw new Error(`unexpected URL ${url}`)
  }) as typeof globalThis.fetch

  return {
    fetch,
    calls,
    failures,
    now: () => clock,
    advance(ms: number) {
      clock += ms
    },
    callsTo(url: string) {
      return calls.filter((c) => c.url === url)
    },
  }
}

/** A memory store on the fake clock, so advancing it expires entries. */
function storeFor(api: ReturnType<typeof fakeOneMap>): Store<TokenState> {
  return createMemoryStore<TokenState>({ now: api.now })
}

function provider(api: ReturnType<typeof fakeOneMap>, store: Store<TokenState> = storeFor(api)) {
  return createTokenProvider({
    store,
    credentials: { email: 'me@example.com', password: 'hunter2' },
    fetch: api.fetch,
    now: api.now,
  })
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test('first call fetches a refresh token, then an access token with it', async () => {
  const api = fakeOneMap()

  const token = await provider(api).retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.deepEqual(api.calls, [
    { url: REFRESH_URL, body: { email: 'me@example.com', password: 'hunter2' } },
    { url: ACCESS_URL, body: { email: 'me@example.com', refreshToken: 'refresh-1' } },
  ])
})

test('stores each token with its expiry, and a TTL ending when it expires', async () => {
  const api = fakeOneMap({ refreshTtlMs: 7200_000, accessTtlMs: 3600_000 })
  const writes: { key: string; value: TokenState; options?: SetOptions }[] = []
  const inner = storeFor(api)
  const store: Store<TokenState> = {
    ...inner,
    async set(key, value, options) {
      writes.push({ key, value, options })
      await inner.set(key, value, options)
    },
  }

  await provider(api, store).retrieveAccessToken()

  assert.deepEqual(writes, [
    {
      key: 'refresh',
      value: { value: 'refresh-1', expiresAt: T0 + 7200_000 },
      options: { ttlSeconds: 7200 },
    },
    {
      key: 'access',
      value: { value: 'access-1', expiresAt: T0 + 3600_000 },
      options: { ttlSeconds: 3600 },
    },
  ])
})

test('a stored token inside the renewal margin is not used, even if the store returns it', async () => {
  const api = fakeOneMap({ accessTtlMs: 3600_000 })
  // On the real clock, so it never expires anything while the fake clock moves:
  // a stand-in for a store whose expiry lags, like Workers KV.
  const laggingStore = createMemoryStore<TokenState>()
  const tokens = provider(api, laggingStore)

  await tokens.retrieveAccessToken()
  api.advance(3600_000 - 60_000)

  assert.equal((await laggingStore.get('access'))?.value, 'access-1')
  assert.equal(await tokens.retrieveAccessToken(), 'access-2')
})

test('a token with under a minute left is used but not stored', async () => {
  const api = fakeOneMap({ accessTtlMs: 60_000 })
  const tokens = provider(api)

  assert.equal(await tokens.retrieveAccessToken(), 'access-1')
  assert.equal(await tokens.retrieveAccessToken(), 'access-2')
  assert.equal(api.callsTo(REFRESH_URL).length, 1)
})

test('reuses the access token while it is more than 60s from expiry', async () => {
  const api = fakeOneMap({ accessTtlMs: 3600_000 })
  const tokens = provider(api)

  await tokens.retrieveAccessToken()
  api.advance(3600_000 - 60_001)
  const token = await tokens.retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.equal(api.calls.length, 2)
})

test('renews the access token within 60s of expiry, reusing a fresh refresh token', async () => {
  const api = fakeOneMap({ accessTtlMs: 3600_000 })
  const tokens = provider(api)

  await tokens.retrieveAccessToken()
  api.advance(3600_000 - 60_000)
  const token = await tokens.retrieveAccessToken()

  assert.equal(token, 'access-2')
  assert.equal(api.callsTo(REFRESH_URL).length, 1)
  assert.deepEqual(api.callsTo(ACCESS_URL)[1].body.refreshToken, 'refresh-1')
})

test('rotates the refresh token when it is itself within 60s of expiry', async () => {
  const api = fakeOneMap({ refreshTtlMs: 7200_000, accessTtlMs: 3600_000 })
  const tokens = provider(api)

  await tokens.retrieveAccessToken()
  api.advance(7200_000 - 60_000)
  const token = await tokens.retrieveAccessToken()

  assert.equal(token, 'access-2')
  assert.equal(api.callsTo(REFRESH_URL).length, 2)
  assert.equal(api.callsTo(ACCESS_URL)[1].body.refreshToken, 'refresh-2')
})

test('concurrent callers share a single refresh', async () => {
  const api = fakeOneMap()
  const tokens = provider(api)

  const results = await Promise.all(Array.from({ length: 5 }, () => tokens.retrieveAccessToken()))

  assert.deepEqual(results, Array(5).fill('access-1'))
  assert.equal(api.callsTo(REFRESH_URL).length, 1)
  assert.equal(api.callsTo(ACCESS_URL).length, 1)
})

test('a second provider sharing the store reuses tokens instead of fetching', async () => {
  const api = fakeOneMap()
  const store = storeFor(api)

  await provider(api, store).retrieveAccessToken()
  const token = await provider(api, store).retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.equal(api.calls.length, 2)
})

test('refresh endpoint errors propagate, and the next call retries', async () => {
  const api = fakeOneMap()
  const tokens = provider(api)
  api.failures.refresh = new Response('no', { status: 401, statusText: 'Unauthorized' })

  await assert.rejects(tokens.retrieveAccessToken(), {
    message: 'Refresh token endpoint error: 401 Unauthorized',
  })

  delete api.failures.refresh
  assert.equal(await tokens.retrieveAccessToken(), 'access-1')
})

test('access endpoint errors propagate, and the next call retries', async () => {
  const api = fakeOneMap()
  const tokens = provider(api)
  api.failures.access = new Response('no', { status: 500, statusText: 'Internal Server Error' })

  await assert.rejects(tokens.retrieveAccessToken(), {
    message: 'Access token endpoint error: 500 Internal Server Error',
  })

  delete api.failures.access
  assert.equal(await tokens.retrieveAccessToken(), 'access-1')
})

test('still returns a token when the store rejects writes', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const api = fakeOneMap()
  const store: Store<TokenState> = {
    ...storeFor(api),
    async set() {
      throw new Error('KV PUT failed: 429 Too Many Requests')
    },
  }

  assert.equal(await provider(api, store).retrieveAccessToken(), 'access-1')
})

test('defaults to globalThis.fetch and Date.now when not injected', async () => {
  const api = fakeOneMap({ refreshTtlMs: 1e13, accessTtlMs: 1e13 })
  globalThis.fetch = api.fetch

  const tokens = createTokenProvider({
    store: createMemoryStore(),
    credentials: { email: 'me@example.com', password: 'hunter2' },
  })
  await tokens.retrieveAccessToken()
  const token = await tokens.retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.equal(api.calls.length, 2)
})
