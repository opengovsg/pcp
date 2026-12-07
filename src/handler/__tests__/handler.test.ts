import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OneMapRateLimitedError, type OneMapClient, type SearchParams } from '../../onemap/api.ts'
import { handleRequest } from '../index.ts'

function fakeClient(searchAddress: (params: SearchParams) => Promise<string | undefined>) {
  const calls: SearchParams[] = []
  const client: OneMapClient = {
    async searchAddress(params) {
      calls.push(params)
      return searchAddress(params)
    },
  }
  return { client, calls }
}

const ok = () => fakeClient(async () => '{"found":1,"results":[{}]}')

test('returns 404 JSON for paths other than /search', async () => {
  const { client, calls } = ok()
  const res = await handleRequest(new Request('http://w/other'), client)

  assert.equal(res.status, 404)
  assert.match(res.headers.get('Content-Type') ?? '', /application\/json/)
  assert.deepEqual(await res.json(), { error: 'Not found' })
  assert.equal(calls.length, 0)
})

test('returns 400 when searchVal is missing or empty', async () => {
  for (const url of ['http://w/search', 'http://w/search?searchVal=']) {
    const { client, calls } = ok()
    const res = await handleRequest(new Request(url), client)

    assert.equal(res.status, 400, url)
    assert.deepEqual(await res.json(), { error: 'searchVal is required' })
    assert.equal(calls.length, 0)
  }
})

test('applies the same defaults as the Node server', async () => {
  const { client, calls } = ok()
  await handleRequest(new Request('http://w/search?searchVal=018956'), client)

  assert.deepEqual(calls, [
    { searchVal: '018956', returnGeom: 'Y', getAddrDetails: 'N', pageNum: 1 },
  ])
})

test('forwards explicit query parameters', async () => {
  const { client, calls } = ok()
  await handleRequest(
    new Request(
      'http://w/search?searchVal=Raffles%20Place&returnGeom=N&getAddrDetails=Y&pageNum=3',
    ),
    client,
  )

  assert.deepEqual(calls, [
    { searchVal: 'Raffles Place', returnGeom: 'N', getAddrDetails: 'Y', pageNum: 3 },
  ])
})

test('returns the payload as JSON with status 200', async () => {
  const { client } = ok()
  const res = await handleRequest(new Request('http://w/search?searchVal=018956'), client)

  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'application/json')
  assert.equal(await res.text(), '{"found":1,"results":[{}]}')
})

test('returns an empty JSON object when there is no usable result', async () => {
  const { client } = fakeClient(async () => undefined)
  const res = await handleRequest(new Request('http://w/search?searchVal=x'), client)

  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'application/json')
  assert.equal(await res.text(), '{}')
})

test('returns 502 with the error message when the lookup fails', async () => {
  const { client } = fakeClient(async () => {
    throw new Error('MCP endpoint error: 503 Service Unavailable')
  })
  const res = await handleRequest(new Request('http://w/search?searchVal=x'), client)

  assert.equal(res.status, 502)
  assert.deepEqual(await res.json(), { error: 'MCP endpoint error: 503 Service Unavailable' })
})

test('returns 502 for non-Error throws too', async () => {
  const { client } = fakeClient(async () => {
    throw 'plain string'
  })
  const res = await handleRequest(new Request('http://w/search?searchVal=x'), client)

  assert.equal(res.status, 502)
  assert.deepEqual(await res.json(), { error: 'plain string' })
})

// --- f=jsonfg ---

const ONEMAP_PAGE = JSON.stringify({
  found: 25,
  totalNumPages: 3,
  pageNum: 2,
  results: [
    {
      SEARCHVAL: 'SANDS EXPO AND CONVENTION CENTRE',
      X: '30791.95647611376',
      Y: '29426.49351353012',
      LATITUDE: '1.282397137717063',
      LONGITUDE: '103.8584053916593',
    },
  ],
})

test('f=json is the same as the default format', async () => {
  const { client } = ok()
  const res = await handleRequest(new Request('http://w/search?searchVal=018956&f=json'), client)

  assert.equal(res.headers.get('Content-Type'), 'application/json')
  assert.equal(await res.text(), '{"found":1,"results":[{}]}')
})

test('rejects unsupported formats with a 400, without a lookup', async () => {
  const { client, calls } = ok()
  const res = await handleRequest(new Request('http://w/search?searchVal=018956&f=xml'), client)

  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), {
    error: 'Unsupported format "xml". Use one of: json, jsonfg',
  })
  assert.equal(calls.length, 0)
})

test('f=jsonfg returns a JSON-FG FeatureCollection as GeoJSON with the plus profile', async () => {
  const { client } = fakeClient(async () => ONEMAP_PAGE)
  const res = await handleRequest(
    new Request('http://w/search?searchVal=raffles&f=jsonfg&pageNum=2'),
    client,
  )

  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'application/geo+json')
  assert.equal(
    res.headers.get('Link'),
    '<http://www.opengis.net/def/profile/OGC/0/jsonfg-plus>; rel="profile"',
  )
  const body = await res.json()
  assert.equal(body.type, 'FeatureCollection')
  assert.equal(body.numberMatched, 25)
  assert.deepEqual(body.features[0].geometry.coordinates, [103.8584053916593, 1.282397137717063])
  assert.deepEqual(body.features[0].place.coordinates, [29426.49351353012, 30791.95647611376])
})

test('f=jsonfg always asks OneMap for geometry, even when returnGeom=N', async () => {
  const { client, calls } = fakeClient(async () => ONEMAP_PAGE)
  await handleRequest(
    new Request('http://w/search?searchVal=raffles&f=jsonfg&returnGeom=N&getAddrDetails=Y'),
    client,
  )

  assert.deepEqual(calls, [
    { searchVal: 'raffles', returnGeom: 'Y', getAddrDetails: 'Y', pageNum: 1 },
  ])
})

test('f=jsonfg page links keep the query and change only pageNum', async () => {
  const { client } = fakeClient(async () => ONEMAP_PAGE)
  const res = await handleRequest(
    new Request('http://w/search?searchVal=raffles&f=jsonfg&getAddrDetails=Y&pageNum=2'),
    client,
  )

  const links = Object.fromEntries(
    (await res.json()).links.map((l: { rel: string; href: string }) => [l.rel, l.href]),
  )
  assert.equal(links.self, 'http://w/search?searchVal=raffles&f=jsonfg&getAddrDetails=Y&pageNum=2')
  assert.equal(links.prev, 'http://w/search?searchVal=raffles&f=jsonfg&getAddrDetails=Y&pageNum=1')
  assert.equal(links.next, 'http://w/search?searchVal=raffles&f=jsonfg&getAddrDetails=Y&pageNum=3')
})

test('f=jsonfg returns an empty collection when there is no usable result', async () => {
  const { client } = fakeClient(async () => undefined)
  const res = await handleRequest(new Request('http://w/search?searchVal=x&f=jsonfg'), client)

  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.numberReturned, 0)
  assert.deepEqual(body.features, [])
})

test('f=jsonfg returns 502 when OneMap’s payload is unrecognisable', async () => {
  const { client } = fakeClient(async () => 'not json')
  const res = await handleRequest(new Request('http://w/search?searchVal=x&f=jsonfg'), client)

  assert.equal(res.status, 502)
  assert.deepEqual(await res.json(), { error: 'Unexpected OneMap response: not JSON' })
})

test('returns 429 with Retry-After when OneMap keeps throttling', async () => {
  for (const query of ['', '&f=jsonfg']) {
    const { client } = fakeClient(async () => {
      throw new OneMapRateLimitedError()
    })
    const res = await handleRequest(new Request(`http://w/search?searchVal=018956${query}`), client)

    assert.equal(res.status, 429, query)
    assert.equal(res.headers.get('Retry-After'), '1')
    assert.deepEqual(await res.json(), { error: 'OneMap is rate limiting requests' })
  }
})

test('allows any origin on success and error responses', async () => {
  for (const url of ['http://w/search?searchVal=x', 'http://w/search', 'http://w/other']) {
    const { client } = ok()
    const res = await handleRequest(
      new Request(url, { headers: { Origin: 'https://a.example' } }),
      client,
    )

    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*', url)
    assert.equal(res.headers.get('Access-Control-Expose-Headers'), 'Retry-After, Link', url)
  }
})

test('answers CORS preflight without calling OneMap', async () => {
  const { client, calls } = ok()
  const res = await handleRequest(
    new Request('http://w/search?searchVal=x', {
      method: 'OPTIONS',
      headers: { Origin: 'https://a.example', 'Access-Control-Request-Method': 'GET' },
    }),
    client,
  )

  assert.equal(res.status, 204)
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*')
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, OPTIONS')
  assert.equal(calls.length, 0)
})
