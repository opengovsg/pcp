import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOneMapClient,
  DEFAULT_MCP_GATEWAY_URL,
  DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS,
  OneMapRateLimitedError,
  type OneMapClientDeps,
} from '../api.ts'
import { createMemoryStore, type SetOptions, type Store } from '../store.ts'

interface FetchCall {
  url: string
  init: RequestInit
}

const POSTAL_PAYLOAD = JSON.stringify({
  found: 1,
  totalNumPages: 1,
  pageNum: 1,
  results: [{ SEARCHVAL: 'SANDS EXPO AND CONVENTION CENTRE', POSTAL: '018956' }],
})
const EMPTY_PAYLOAD = JSON.stringify({ found: 0, totalNumPages: 0, pageNum: 1, results: [] })

/** Wraps a OneMap payload in the MCP tools/call response envelope. */
function mcpResponse(text: string, opts: { isError?: boolean } = {}): Response {
  return Response.json({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }], isError: opts.isError ?? false },
  })
}

function setup(
  respond: () => Response = () => mcpResponse(POSTAL_PAYLOAD),
  deps: Partial<OneMapClientDeps> = {},
) {
  const fetchCalls: FetchCall[] = []
  const sleeps: number[] = []
  let tokenCalls = 0
  const cache = createMemoryStore<string>()
  const client = createOneMapClient({
    // Backoff is recorded, not waited for, and jitter is fixed at half of the maximum delay.
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
    getAccessToken: async () => {
      tokenCalls += 1
      return 'token-abc'
    },
    cache,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init: init ?? {} })
      return respond()
    }) as typeof fetch,
    ...deps,
  })
  return { client, cache, fetchCalls, sleeps, tokenCalls: () => tokenCalls }
}

function bodyOf(call: FetchCall): any {
  return JSON.parse(call.init.body as string)
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

// --- request shape ---

test('POSTs a JSON-RPC tools/call to the gateway with a bearer token', async () => {
  const { client, fetchCalls } = setup()

  await client.searchAddress({ searchVal: 'Raffles Place' })

  assert.equal(fetchCalls.length, 1)
  const [call] = fetchCalls
  assert.equal(call.url, DEFAULT_MCP_GATEWAY_URL)
  assert.equal(call.init.method, 'POST')
  const headers = call.init.headers as Record<string, string>
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers['Accept'], 'application/json')
  assert.equal(headers['Authorization'], 'Bearer token-abc')
  const body = bodyOf(call)
  assert.equal(body.jsonrpc, '2.0')
  assert.equal(body.method, 'tools/call')
  assert.equal(body.params.name, 'address___search')
  assert.deepEqual(body.params.arguments, { searchVal: 'Raffles Place' })
})

test('uses a custom gateway URL when given', async () => {
  const { client, fetchCalls } = setup(undefined, { gatewayUrl: 'http://gateway.test/mcp' })

  await client.searchAddress({ searchVal: 'a' })

  assert.equal(fetchCalls[0].url, 'http://gateway.test/mcp')
})

test('forwards all optional search arguments when provided', async () => {
  const { client, fetchCalls } = setup()

  await client.searchAddress({
    searchVal: 'Raffles',
    returnGeom: 'N',
    getAddrDetails: 'Y',
    pageNum: 3,
  })

  assert.deepEqual(bodyOf(fetchCalls[0]).params.arguments, {
    searchVal: 'Raffles',
    returnGeom: 'N',
    getAddrDetails: 'Y',
    pageNum: 3,
  })
})

test('omits optional search arguments that are not provided', async () => {
  const { client, fetchCalls } = setup()

  await client.searchAddress({ searchVal: 'x' })

  assert.deepEqual(Object.keys(bodyOf(fetchCalls[0]).params.arguments), ['searchVal'])
})

test('increments the JSON-RPC id on every call, starting at 1', async () => {
  const { client, fetchCalls } = setup()

  await client.searchAddress({ searchVal: 'a' })
  await client.searchAddress({ searchVal: 'b' })
  await client.searchAddress({ searchVal: 'c' })

  assert.deepEqual(
    fetchCalls.map((c) => bodyOf(c).id),
    [1, 2, 3],
  )
})

test('defaults to globalThis.fetch when not injected', async () => {
  const calls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return mcpResponse(POSTAL_PAYLOAD)
  }) as typeof fetch
  const client = createOneMapClient({ getAccessToken: async () => 't', cache: createMemoryStore() })

  assert.equal(await client.searchAddress({ searchVal: 'a' }), POSTAL_PAYLOAD)
  assert.deepEqual(calls, [DEFAULT_MCP_GATEWAY_URL])
})

// --- response handling ---

test('returns the text payload of a successful tool call', async () => {
  const { client } = setup()
  assert.equal(await client.searchAddress({ searchVal: 'a' }), POSTAL_PAYLOAD)
})

test('returns undefined when the tool call reports an error', async () => {
  const { client } = setup(() => mcpResponse('boom', { isError: true }))
  assert.equal(await client.searchAddress({ searchVal: 'a' }), undefined)
})

test('returns undefined when the response has no result or no text content', async () => {
  for (const body of [
    {},
    { result: {} },
    { result: { content: [] } },
    { result: { content: [{ text: '' }] } },
  ]) {
    const { client } = setup(() => Response.json(body))
    assert.equal(await client.searchAddress({ searchVal: 'a' }), undefined, JSON.stringify(body))
  }
})

test('throws with status and statusText when the gateway returns a non-OK status', async () => {
  const { client } = setup(() => new Response('nope', { status: 401, statusText: 'Unauthorized' }))
  await assert.rejects(client.searchAddress({ searchVal: 'a' }), {
    message: 'MCP endpoint error: 401 Unauthorized',
  })
})

test('throws on 5xx responses too', async () => {
  const { client } = setup(
    () => new Response('boom', { status: 503, statusText: 'Service Unavailable' }),
  )
  await assert.rejects(client.searchAddress({ searchVal: 'a' }), {
    message: 'MCP endpoint error: 503 Service Unavailable',
  })
})

test('propagates network errors from fetch', async () => {
  const { client } = setup(() => {
    throw new TypeError('fetch failed')
  })
  await assert.rejects(client.searchAddress({ searchVal: 'a' }), TypeError)
})

test('propagates errors from getAccessToken without calling the gateway', async () => {
  const { client, fetchCalls } = setup(undefined, {
    getAccessToken: async () => {
      throw new Error('token endpoint down')
    },
  })
  await assert.rejects(client.searchAddress({ searchVal: '018956' }), {
    message: 'token endpoint down',
  })
  assert.equal(fetchCalls.length, 0)
})

// --- caching ---

test('a repeated postal code lookup is served from cache without fetching or a token', async () => {
  const { client, fetchCalls, tokenCalls } = setup()

  const first = await client.searchAddress({ searchVal: '018956' })
  const second = await client.searchAddress({ searchVal: '018956' })

  assert.equal(first, POSTAL_PAYLOAD)
  assert.equal(second, POSTAL_PAYLOAD)
  assert.equal(fetchCalls.length, 1)
  assert.equal(tokenCalls(), 1)
})

test('a postal code with surrounding whitespace shares the cache entry', async () => {
  const { client, fetchCalls } = setup()

  await client.searchAddress({ searchVal: '018956' })
  await client.searchAddress({ searchVal: ' 018956 ' })

  assert.equal(fetchCalls.length, 1)
})

test('a pre-populated cache entry is returned without fetching', async () => {
  const { client, cache, fetchCalls } = setup()
  await cache.set(JSON.stringify(['postal', '018956', null, null, null]), 'from-cache')

  assert.equal(await client.searchAddress({ searchVal: '018956' }), 'from-cache')
  assert.equal(fetchCalls.length, 0)
})

test('non-postal searches are never cached', async () => {
  for (const searchVal of ['Raffles Place', '01895', '0189567', '01895a']) {
    const { client, fetchCalls } = setup()
    await client.searchAddress({ searchVal })
    await client.searchAddress({ searchVal })
    assert.equal(fetchCalls.length, 2, searchVal)
  }
})

test('empty postal code results are not cached', async () => {
  const { client, fetchCalls } = setup(() => mcpResponse(EMPTY_PAYLOAD))

  assert.equal(await client.searchAddress({ searchVal: '999999' }), EMPTY_PAYLOAD)
  await client.searchAddress({ searchVal: '999999' })

  assert.equal(fetchCalls.length, 2)
})

test('unrecognisable postal code payloads are returned but not cached', async () => {
  for (const text of ['not json', JSON.stringify({ found: 1 }), 'null']) {
    const { client, fetchCalls } = setup(() => mcpResponse(text))
    assert.equal(await client.searchAddress({ searchVal: '018956' }), text)
    await client.searchAddress({ searchVal: '018956' })
    assert.equal(fetchCalls.length, 2, text)
  }
})

test('error results for a postal code are not cached', async () => {
  const { client, fetchCalls } = setup(() => mcpResponse(POSTAL_PAYLOAD, { isError: true }))

  await client.searchAddress({ searchVal: '018956' })
  await client.searchAddress({ searchVal: '018956' })

  assert.equal(fetchCalls.length, 2)
})

test('a failed postal code lookup is not cached, and the next one fetches again', async () => {
  let fail = true
  const { client, fetchCalls } = setup(() =>
    fail
      ? new Response('boom', { status: 503, statusText: 'Service Unavailable' })
      : mcpResponse(POSTAL_PAYLOAD),
  )

  await assert.rejects(client.searchAddress({ searchVal: '018956' }))
  fail = false
  assert.equal(await client.searchAddress({ searchVal: '018956' }), POSTAL_PAYLOAD)
  assert.equal(fetchCalls.length, 2)
})

test('still returns the payload when the cache rejects writes', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const { client } = setup(undefined, {
    cache: {
      ...createMemoryStore<string>(),
      async set() {
        throw new Error('KV PUT failed: 429 Too Many Requests')
      },
    },
  })

  assert.equal(await client.searchAddress({ searchVal: '018956' }), POSTAL_PAYLOAD)
})

/** A memory store that also records the options of every write. */
function recordingCache() {
  const writes: { key: string; options?: SetOptions }[] = []
  const inner = createMemoryStore<string>()
  const cache: Store<string> = {
    ...inner,
    async set(key, value, options) {
      writes.push({ key, options })
      await inner.set(key, value, options)
    },
  }
  return { cache, writes }
}

test('the default postal code cache TTL is one year', () => {
  assert.equal(DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS, 365 * 24 * 60 * 60)
})

test('postal code lookups are cached with the default one-year TTL', async () => {
  const { cache, writes } = recordingCache()
  const { client } = setup(undefined, { cache })

  await client.searchAddress({ searchVal: '018956' })

  assert.deepEqual(
    writes.map((w) => w.options),
    [{ ttlSeconds: DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS }],
  )
})

test('a custom cacheTtlSeconds is used instead of the default', async () => {
  const { cache, writes } = recordingCache()
  const { client } = setup(undefined, { cache, cacheTtlSeconds: 3600 })

  await client.searchAddress({ searchVal: '018956' })

  assert.deepEqual(
    writes.map((w) => w.options),
    [{ ttlSeconds: 3600 }],
  )
})

test('a cached postal code is fetched again once its TTL has passed', async () => {
  let now = 1_700_000_000_000
  const cache = createMemoryStore<string>({ now: () => now })
  const { client, fetchCalls } = setup(undefined, { cache })
  const year = DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS * 1000

  await client.searchAddress({ searchVal: '018956' })
  now += year - 1
  await client.searchAddress({ searchVal: '018956' })
  assert.equal(fetchCalls.length, 1)

  now += 1
  await client.searchAddress({ searchVal: '018956' })
  assert.equal(fetchCalls.length, 2)
})

test('returnGeom, getAddrDetails and pageNum each get their own cache entry', async () => {
  const { client, fetchCalls } = setup()
  const variants = [
    { searchVal: '018956' },
    { searchVal: '018956', returnGeom: 'Y' as const },
    { searchVal: '018956', returnGeom: 'N' as const },
    { searchVal: '018956', getAddrDetails: 'Y' as const },
    { searchVal: '018956', pageNum: 2 },
  ]

  for (const params of variants) await client.searchAddress(params)
  for (const params of variants) await client.searchAddress(params)

  assert.equal(fetchCalls.length, variants.length)
})

// --- throttling ---

/** How the gateway reports that OneMap throttled a request: HTTP 200 with an error result. */
const throttled = () =>
  mcpResponse(
    'Client error: API request failed with status: 429 - {"message":"Too Many Requests"}',
    {
      isError: true,
    },
  )

/** Serves each response in turn, then the last one for any further calls. */
function inSequence(...responses: (() => Response)[]) {
  let i = 0
  return () => responses[Math.min(i++, responses.length - 1)]()
}

test('retries a throttled search, and returns the payload once it succeeds', async () => {
  const { client, fetchCalls, sleeps } = setup(
    inSequence(throttled, () => mcpResponse(POSTAL_PAYLOAD)),
  )

  assert.equal(await client.searchAddress({ searchVal: 'Raffles' }), POSTAL_PAYLOAD)

  assert.equal(fetchCalls.length, 2)
  // Full jitter: random() * (200ms * 2^retry), here with random() = 0.5.
  assert.deepEqual(sleeps, [100])
})

test('backs off further on each retry, and gets a token only once', async () => {
  const { client, sleeps, tokenCalls } = setup(
    inSequence(throttled, throttled, () => mcpResponse(POSTAL_PAYLOAD)),
  )

  await client.searchAddress({ searchVal: 'Raffles' })

  assert.deepEqual(sleeps, [100, 200])
  assert.equal(tokenCalls(), 1)
})

test('throws OneMapRateLimitedError once three attempts have all been throttled', async () => {
  const { client, fetchCalls, sleeps, cache } = setup(throttled)

  await assert.rejects(client.searchAddress({ searchVal: '018956' }), (err: unknown) => {
    assert.ok(err instanceof OneMapRateLimitedError)
    assert.equal(err.message, 'OneMap is rate limiting requests')
    return true
  })

  assert.equal(fetchCalls.length, 3)
  assert.equal(sleeps.length, 2)
  // A throttle is never cached, even for a postal code.
  assert.equal(await cache.get(JSON.stringify(['postal', '018956', null, null, null])), undefined)
})

test('treats an HTTP 429 from the gateway as throttling too', async () => {
  const { client, fetchCalls } = setup(
    inSequence(
      () => new Response('slow down', { status: 429, statusText: 'Too Many Requests' }),
      () => mcpResponse(POSTAL_PAYLOAD),
    ),
  )

  assert.equal(await client.searchAddress({ searchVal: 'Raffles' }), POSTAL_PAYLOAD)
  assert.equal(fetchCalls.length, 2)
})

test('does not retry other error results, which still give no result', async () => {
  const { client, fetchCalls, sleeps } = setup(() =>
    mcpResponse('Client error: API request failed with status: 400 - bad request', {
      isError: true,
    }),
  )

  assert.equal(await client.searchAddress({ searchVal: 'Raffles' }), undefined)

  assert.equal(fetchCalls.length, 1)
  assert.deepEqual(sleeps, [])
})

test('waits with setTimeout and Math.random when no sleep or random is injected', async () => {
  const calls: unknown[] = []
  const responses = inSequence(throttled, () => mcpResponse(POSTAL_PAYLOAD))
  const client = createOneMapClient({
    getAccessToken: async () => 'token-abc',
    cache: createMemoryStore<string>(),
    fetch: (async () => {
      calls.push(1)
      return responses()
    }) as typeof fetch,
  })

  // The one retry waits a real, jittered delay of under 200ms.
  assert.equal(await client.searchAddress({ searchVal: 'Raffles' }), POSTAL_PAYLOAD)
  assert.equal(calls.length, 2)
})
