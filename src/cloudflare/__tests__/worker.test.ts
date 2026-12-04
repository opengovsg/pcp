import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_MCP_GATEWAY_URL, DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS } from '../../onemap/api.ts'
import worker, { type Env } from '../worker.ts'
import { fakeKv } from './helpers/fake-kv.ts'

const REFRESH_URL = 'https://www.onemap.gov.sg/api/mcp/auth/v1/token/refresh'
const ACCESS_URL = 'https://www.onemap.gov.sg/api/mcp/auth/v1/token'
const PAYLOAD = JSON.stringify({
  found: 1,
  totalNumPages: 1,
  pageNum: 1,
  results: [{ POSTAL: '018956' }],
})
const FAR_FUTURE_S = String(Math.floor(Date.now() / 1000) + 86400)

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Routes the Worker's outbound fetches to fake OneMap token and gateway endpoints. */
function fakeOneMap() {
  const calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    if (url === REFRESH_URL)
      return Response.json({ refresh_token: 'r1', expiry_timestamp: FAR_FUTURE_S })
    if (url === ACCESS_URL)
      return Response.json({ access_token: 'a1', expiry_timestamp: FAR_FUTURE_S })
    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: PAYLOAD }] },
    })
  }) as typeof fetch
  return {
    calls,
    count: (url: string) => calls.filter((c) => c.url === url).length,
  }
}

const TOKEN_ENCRYPTION_KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='

function env(overrides: Partial<Env> = {}): Env {
  return {
    ONEMAP_KV: fakeKv(),
    ONEMAP_EMAIL: 'me@example.com',
    ONEMAP_PASSWORD: 'hunter2',
    TOKEN_ENCRYPTION_KEY,
    ...overrides,
  }
}

const search = (e: Env, query = 'searchVal=018956', ip?: string) =>
  worker.fetch(
    new Request(`https://pcp.example.workers.dev/search?${query}`, {
      headers: ip ? { 'CF-Connecting-IP': ip } : {},
    }),
    e,
  )

test('serves a search end to end, keeping tokens and the cache in KV', async () => {
  const api = fakeOneMap()
  const e = env()
  const kv = e.ONEMAP_KV as ReturnType<typeof fakeKv>

  const res = await search(e)

  assert.equal(res.status, 200)
  assert.equal(await res.text(), PAYLOAD)
  assert.deepEqual(JSON.parse(api.calls[0].init?.body as string), {
    email: 'me@example.com',
    password: 'hunter2',
  })
  assert.equal(api.count(DEFAULT_MCP_GATEWAY_URL), 1)
  assert.deepEqual([...kv.raw.keys()].toSorted(), [
    'cache:' + JSON.stringify(['postal', '018956', 'Y', 'N', 1]),
    'token:access',
    'token:refresh',
  ])
})

test('cached lookups expire from KV after a year, and tokens a minute before they do', async () => {
  fakeOneMap()
  const e = env()
  const kv = e.ONEMAP_KV as ReturnType<typeof fakeKv>

  const before = Date.now()
  await search(e)

  const expectTtl = (key: string, low: number, high: number) => {
    const options = kv.putOptions.get(key)
    const ttl = options?.expirationTtl ?? 0
    assert.ok(ttl >= low && ttl <= high, `${key} TTL ${ttl}`)
    // The expiry time is also recorded as metadata, for the check on read.
    const metadata = options?.metadata as { expiresAt: number } | undefined
    assert.ok(metadata, `${key} has metadata`)
    assert.ok(Math.abs(metadata.expiresAt - (before + ttl * 1000)) < 5_000, `${key} expiresAt`)
  }

  const cacheKey = 'cache:' + JSON.stringify(['postal', '018956', 'Y', 'N', 1])
  expectTtl(cacheKey, DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS, DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS)
  // The fake tokens expire in about a day; allow a couple of seconds for the clock.
  expectTtl('token:access', 86400 - 63, 86400 - 60)
  expectTtl('token:refresh', 86400 - 63, 86400 - 60)
})

test('tokens are encrypted in KV, while the cache stays readable', async () => {
  fakeOneMap()
  const e = env()
  const kv = e.ONEMAP_KV as ReturnType<typeof fakeKv>

  await search(e)

  for (const [key, token] of [
    ['token:access', 'a1'],
    ['token:refresh', 'r1'],
  ]) {
    const stored = JSON.parse(kv.raw.get(key) as string) as string
    assert.match(stored, /^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/, key)
    assert.ok(!stored.includes(token), key)
  }
  assert.equal(
    kv.raw.get('cache:' + JSON.stringify(['postal', '018956', 'Y', 'N', 1])),
    JSON.stringify(PAYLOAD),
  )
})

test('plaintext tokens left in KV from before encryption are replaced', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const api = fakeOneMap()
  const kv = fakeKv()
  await kv.put('token:access', '"stale-plaintext"')

  const res = await search(env({ ONEMAP_KV: kv }), 'searchVal=Raffles')

  assert.equal(res.status, 200)
  assert.equal(api.count(ACCESS_URL), 1)
  assert.ok(!kv.raw.get('token:access')?.includes('stale-plaintext'))
})

test('a missing or invalid TOKEN_ENCRYPTION_KEY fails closed, without calling OneMap', async (t) => {
  const error = t.mock.method(console, 'error', () => {})
  const api = fakeOneMap()

  for (const [key, reason] of [
    [undefined, /TOKEN_ENCRYPTION_KEY is not set/],
    ['', /TOKEN_ENCRYPTION_KEY is not set/],
    ['c2hvcnQ=', /TOKEN_ENCRYPTION_KEY is invalid: Encryption key must be 32 bytes, got 5/],
  ] as const) {
    const res = await search(env({ TOKEN_ENCRYPTION_KEY: key }))
    assert.equal(res.status, 500)
    assert.deepEqual(await res.json(), { error: 'Worker is misconfigured' })
    assert.match(String(error.mock.calls.at(-1)?.arguments[0]), reason)
  }
  assert.equal(api.calls.length, 0)
})

test('a repeated postal code lookup is served from KV without calling OneMap', async () => {
  const api = fakeOneMap()
  const e = env()

  await search(e)
  const callsAfterFirst = api.calls.length
  const res = await search(e)

  assert.equal(await res.text(), PAYLOAD)
  assert.equal(api.calls.length, callsAfterFirst)
})

test('another isolate sharing the KV namespace reuses its tokens and cache', async () => {
  const api = fakeOneMap()
  const kv = fakeKv()

  await search(env({ ONEMAP_KV: kv }), 'searchVal=Raffles')
  await search(env({ ONEMAP_KV: kv }), 'searchVal=Raffles')

  assert.equal(api.count(REFRESH_URL), 1)
  assert.equal(api.count(ACCESS_URL), 1)
  assert.equal(api.count(DEFAULT_MCP_GATEWAY_URL), 2)
})

test('uses MCP_GATEWAY_URL when set, and the default when empty', async () => {
  const api = fakeOneMap()

  await search(env({ MCP_GATEWAY_URL: 'https://gateway.test/mcp' }))
  await search(env({ MCP_GATEWAY_URL: '' }))

  assert.equal(api.count('https://gateway.test/mcp'), 1)
  assert.equal(api.count(DEFAULT_MCP_GATEWAY_URL), 1)
})

test('still answers when KV rejects writes', async (t) => {
  t.mock.method(console, 'warn', () => {})
  fakeOneMap()
  const kv = fakeKv()
  kv.put = async () => {
    throw new Error('KV PUT failed: 429 Too Many Requests')
  }

  const res = await search(env({ ONEMAP_KV: kv }))

  assert.equal(res.status, 200)
  assert.equal(await res.text(), PAYLOAD)
})

// Cloudflare passes a ScheduledController and an ExecutionContext; the handler uses neither.
const scheduled = (e: Env) => worker.scheduled({}, e)

test('a scheduled run stores an encrypted refresh token, which a search then uses for its access token', async () => {
  const api = fakeOneMap()
  const e = env()
  const kv = e.ONEMAP_KV as ReturnType<typeof fakeKv>

  await scheduled(e)

  assert.deepEqual([...kv.raw.keys()], ['token:refresh'])
  assert.ok(!kv.raw.get('token:refresh')?.includes('r1'))
  assert.equal(api.count(ACCESS_URL), 0)
  const res = await search(e)
  assert.equal(res.status, 200)
  assert.equal(api.count(REFRESH_URL), 1)
  assert.equal(api.count(ACCESS_URL), 1)
})

test('a scheduled run replaces a refresh token that is still fresh', async () => {
  const api = fakeOneMap()
  const kv = fakeKv()
  await search(env({ ONEMAP_KV: kv }))

  await scheduled(env({ ONEMAP_KV: kv }))

  assert.equal(api.count(REFRESH_URL), 2)
  assert.equal(api.count(ACCESS_URL), 1)
})

test('a scheduled run with a missing TOKEN_ENCRYPTION_KEY fails, without calling OneMap', async (t) => {
  const error = t.mock.method(console, 'error', () => {})
  const api = fakeOneMap()

  await assert.rejects(scheduled(env({ TOKEN_ENCRYPTION_KEY: undefined })), {
    message: 'TOKEN_ENCRYPTION_KEY is not set',
  })

  assert.equal(api.calls.length, 0)
  assert.match(
    String(error.mock.calls.at(-1)?.arguments[0]),
    /Scheduled refresh token renewal failed/,
  )
})

test('a scheduled run fails visibly when OneMap rejects the credentials', async (t) => {
  const error = t.mock.method(console, 'error', () => {})
  globalThis.fetch = (async () =>
    new Response('no', { status: 401, statusText: 'Unauthorized' })) as typeof fetch

  await assert.rejects(scheduled(env()), { message: /401 Unauthorized/ })

  assert.match(
    String(error.mock.calls.at(-1)?.arguments[0]),
    /Scheduled refresh token renewal failed/,
  )
})

/** A stand-in for the Workers Rate Limiting binding: allows `allowed` calls, then refuses. */
function fakeRateLimiter(allowed: number) {
  const keys: string[] = []
  return {
    keys,
    async limit({ key }: { key: string }) {
      keys.push(key)
      return { success: keys.length <= allowed }
    },
  }
}

test('rate limits each caller by IP, answering 429 once over the limit without calling OneMap', async () => {
  const api = fakeOneMap()
  const limiter = fakeRateLimiter(1)
  const e = env({ RATE_LIMITER: limiter })

  const first = await search(e, undefined, '203.0.113.7')
  const second = await search(e, undefined, '203.0.113.7')

  assert.equal(first.status, 200)
  assert.equal(second.status, 429)
  assert.equal(second.headers.get('Retry-After'), '10')
  assert.deepEqual(await second.json(), { error: 'Too many requests' })
  assert.deepEqual(limiter.keys, ['203.0.113.7', '203.0.113.7'])
  assert.equal(api.count(DEFAULT_MCP_GATEWAY_URL), 1)
})

test('does not limit a request that carries no caller IP', async () => {
  fakeOneMap()
  const limiter = fakeRateLimiter(0)

  const res = await search(env({ RATE_LIMITER: limiter }))

  assert.equal(res.status, 200)
  assert.deepEqual(limiter.keys, [])
})

test('only /search counts against the limit', async () => {
  fakeOneMap()
  const limiter = fakeRateLimiter(0)

  const res = await worker.fetch(
    new Request('https://pcp.example.workers.dev/nope', {
      headers: { 'CF-Connecting-IP': '203.0.113.7' },
    }),
    env({ RATE_LIMITER: limiter }),
  )

  assert.equal(res.status, 404)
  assert.deepEqual(limiter.keys, [])
})

test('serves requests normally when no rate limiter is bound', async () => {
  fakeOneMap()

  const res = await search(env(), undefined, '203.0.113.7')

  assert.equal(res.status, 200)
})

test('fails open, and logs, when the rate limiter throws', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  fakeOneMap()
  const e = env({
    RATE_LIMITER: {
      async limit() {
        throw new Error('limiter unavailable')
      },
    },
  })

  const res = await search(e, undefined, '203.0.113.7')

  assert.equal(res.status, 200)
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /Rate limiter failed/)
})

test('routes unknown paths to a 404', async () => {
  fakeOneMap()
  const res = await worker.fetch(new Request('https://pcp.example.workers.dev/nope'), env())
  assert.equal(res.status, 404)
})
