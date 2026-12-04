import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createTokenProvider } from '../auth.ts'
import { createMemoryStore, type SetOptions, type Store } from '../../store/index.ts'
import { fakeBackoff, trackedResponse } from './helpers/retry.ts'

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
  /** Fail every call to an endpoint. */
  const failures: Partial<Record<'refresh' | 'access', Response>> = {}
  /** Fail the next calls to an endpoint, one response per call, then recover. */
  const queued: Record<'refresh' | 'access', Response[]> = { refresh: [], access: [] }
  const backoff = fakeBackoff()

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, body: JSON.parse(init?.body as string) })
    if (url === REFRESH_URL) {
      if (queued.refresh.length) return queued.refresh.shift()!
      if (failures.refresh) return failures.refresh
      refreshCount += 1
      return Response.json({
        refresh_token: `refresh-${refreshCount}`,
        expiry_timestamp: String((clock + refreshTtlMs) / 1000),
      })
    }
    if (url === ACCESS_URL) {
      if (queued.access.length) return queued.access.shift()!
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
    queued,
    sleeps: backoff.sleeps,
    backoff,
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
function storeFor(api: ReturnType<typeof fakeOneMap>): Store<string> {
  return createMemoryStore<string>({ now: api.now })
}

function provider(api: ReturnType<typeof fakeOneMap>, store: Store<string> = storeFor(api)) {
  return createTokenProvider({
    store,
    credentials: { email: 'me@example.com', password: 'hunter2' },
    fetch: api.fetch,
    now: api.now,
    sleep: api.backoff.sleep,
    random: api.backoff.random,
  })
}

const serverError = () => new Response('no', { status: 500, statusText: 'Internal Server Error' })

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

test('stores each token as a plain string until a minute before it expires', async () => {
  const api = fakeOneMap({ refreshTtlMs: 7200_000, accessTtlMs: 3600_000 })
  const writes: { key: string; value: string; options?: SetOptions }[] = []
  const inner = storeFor(api)
  const store: Store<string> = {
    ...inner,
    async set(key, value, options) {
      writes.push({ key, value, options })
      await inner.set(key, value, options)
    },
  }

  await provider(api, store).retrieveAccessToken()

  assert.deepEqual(writes, [
    { key: 'refresh', value: 'refresh-1', options: { ttlSeconds: 7200 - 60 } },
    { key: 'access', value: 'access-1', options: { ttlSeconds: 3600 - 60 } },
  ])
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
  const store: Store<string> = {
    ...storeFor(api),
    async set() {
      throw new Error('KV PUT failed: 429 Too Many Requests')
    },
  }

  assert.equal(await provider(api, store).retrieveAccessToken(), 'access-1')
})

test('retries a 5xx from the refresh endpoint with jittered exponential backoff', async () => {
  const api = fakeOneMap()
  // OneMap answers 500 "Incorrect username or password" under load, even for valid credentials.
  api.queued.refresh.push(serverError(), serverError())

  const token = await provider(api).retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.equal(api.callsTo(REFRESH_URL).length, 3)
  assert.deepEqual(api.sleeps, [100, 200])
})

test('retries a 429 from the access endpoint', async () => {
  const api = fakeOneMap()
  api.queued.access.push(
    new Response('slow down', { status: 429, statusText: 'Too Many Requests' }),
  )

  const token = await provider(api).retrieveAccessToken()

  assert.equal(token, 'access-1')
  assert.equal(api.callsTo(ACCESS_URL).length, 2)
  assert.deepEqual(api.sleeps, [100])
})

test('gives up after three attempts, with the last error', async () => {
  const api = fakeOneMap()
  api.failures.refresh = serverError()

  await assert.rejects(provider(api).retrieveAccessToken(), {
    message: 'Refresh token endpoint error: 500 Internal Server Error',
  })

  assert.equal(api.callsTo(REFRESH_URL).length, 3)
  assert.equal(api.sleeps.length, 2)
})

test('cancels the unread body of a response it retries, or fails on', async () => {
  const retried = trackedResponse(500, 'Internal Server Error')
  const api = fakeOneMap()
  api.queued.refresh.push(retried.response)
  await provider(api).retrieveAccessToken()
  assert.equal(retried.wasCancelled(), true)

  const failed = trackedResponse(401, 'Unauthorized')
  const failing = fakeOneMap()
  failing.failures.refresh = failed.response
  await assert.rejects(provider(failing).retrieveAccessToken(), /401/)
  assert.equal(failed.wasCancelled(), true)
})

test('does not retry other client errors', async () => {
  const api = fakeOneMap()
  api.failures.refresh = new Response('no', { status: 401, statusText: 'Unauthorized' })

  await assert.rejects(provider(api).retrieveAccessToken(), /401 Unauthorized/)

  assert.equal(api.callsTo(REFRESH_URL).length, 1)
  assert.deepEqual(api.sleeps, [])
})

test('renewRefreshToken replaces the stored refresh token, even though it is still fresh', async () => {
  const api = fakeOneMap()
  const store = storeFor(api)
  await provider(api, store).retrieveAccessToken()

  await provider(api, store).renewRefreshToken()

  assert.equal(await store.get('refresh'), 'refresh-2')
  assert.equal(api.callsTo(REFRESH_URL).length, 2)
})

test('renewRefreshToken leaves the access token alone, and later access tokens use the new refresh token', async () => {
  const api = fakeOneMap()
  const store = storeFor(api)
  await provider(api, store).retrieveAccessToken()
  api.calls.length = 0

  await provider(api, store).renewRefreshToken()
  assert.equal(await store.get('access'), 'access-1')
  assert.deepEqual(
    api.calls.map((c) => c.url),
    [REFRESH_URL],
  )

  api.advance(3600_000) // the access token expires
  assert.equal(await provider(api, store).retrieveAccessToken(), 'access-2')
  assert.equal(api.callsTo(ACCESS_URL).at(-1)?.body.refreshToken, 'refresh-2')
})

test('renewRefreshToken errors propagate and leave the stored tokens as they were', async () => {
  const api = fakeOneMap()
  const store = storeFor(api)
  await provider(api, store).retrieveAccessToken()
  api.failures.refresh = new Response('no', { status: 401, statusText: 'Unauthorized' })

  await assert.rejects(provider(api, store).renewRefreshToken(), {
    message: 'Refresh token endpoint error: 401 Unauthorized',
  })

  assert.equal(await store.get('access'), 'access-1')
  assert.equal(await store.get('refresh'), 'refresh-1')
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
