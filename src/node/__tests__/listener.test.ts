import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequestListener, parsePublicUrl } from '../listener.ts'
import { rawStatus } from './helpers/raw-http.ts'

const ORIGIN = 'http://pcp.test'

let seen: string[] = []
let handle: (request: Request) => Promise<Response>
// One server with an origin (PUBLIC_URL set) and one without.
let server: http.Server
let port: number
let noOriginServer: http.Server
let noOriginPort: number

async function listen(origin: string | undefined): Promise<[http.Server, number]> {
  const s = http.createServer(createRequestListener((request) => handle(request), origin))
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return [s, (s.address() as AddressInfo).port]
}

before(async () => {
  ;[server, port] = await listen(ORIGIN)
  ;[noOriginServer, noOriginPort] = await listen(undefined)
})

after(() => {
  server.close()
  noOriginServer.close()
})

function echo() {
  seen = []
  handle = async (request) => {
    seen.push(request.url)
    return Response.json({ url: request.url }, { headers: { 'X-Test': 'yes' } })
  }
}

async function assertStillServing() {
  echo()
  const res = await fetch(`http://127.0.0.1:${port}/search?searchVal=018956`)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { url: `${ORIGIN}/search?searchVal=018956` })
}

test('passes the status, headers and body through', async () => {
  echo()
  const res = await fetch(`http://127.0.0.1:${port}/search?searchVal=a%20b`)

  assert.equal(res.status, 200)
  assert.equal(res.headers.get('X-Test'), 'yes')
  assert.match(res.headers.get('Content-Type') ?? '', /application\/json/)
  assert.deepEqual(await res.json(), { url: `${ORIGIN}/search?searchVal=a%20b` })
})

test('builds the URL from the configured origin, ignoring Host', async () => {
  for (const host of ['', 'a b', 'x:99999', '[', '%', 'u:p@x', 'evil.example']) {
    echo()
    const status = await rawStatus(port, `GET /search?searchVal=1 HTTP/1.1\r\nHost: ${host}`)

    assert.equal(status, 200, `Host: ${host}`)
    assert.deepEqual(seen, [`${ORIGIN}/search?searchVal=1`], `Host: ${host}`)
  }
  await assertStillServing()
})

test('keeps the configured host for a path with a backslash', async () => {
  echo()
  const status = await rawStatus(port, 'GET /\\evil.example/ HTTP/1.1\r\nHost: localhost')

  assert.equal(status, 200)
  assert.deepEqual(seen, [`${ORIGIN}//evil.example/`])
})

test('returns 400 for targets that are not a path, without calling the handler', async () => {
  const targets = [
    '//',
    '//u:p@x/',
    '//[',
    '///evil.example/',
    '//evil.example/search?searchVal=1',
    'http://evil.example/search?searchVal=1',
    'evil.example/',
    '*',
  ]
  for (const target of targets) {
    echo()
    const status = await rawStatus(port, `GET ${target} HTTP/1.1\r\nHost: localhost`)

    assert.equal(status, 400, target)
    assert.deepEqual(seen, [], target)
  }
  await assertStillServing()
})

test('returns 400 when there is no request target', async () => {
  let status = 0
  const res = { writeHead: (code: number) => (status = code), end: () => {} }
  await createRequestListener(async () => {
    throw new Error('should not be called')
  }, ORIGIN)({} as http.IncomingMessage, res as unknown as http.ServerResponse)

  assert.equal(status, 400)
})

test('returns a generic 500 when the handler fails', async () => {
  handle = async () => {
    throw new Error('secret internals')
  }
  const res = await fetch(`http://127.0.0.1:${port}/search?searchVal=1`)

  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'Internal server error' })
  await assertStillServing()
})

test('returns a generic 500 when the response body cannot be read', async () => {
  handle = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('secret internals'))
        },
      }),
    )
  const res = await fetch(`http://127.0.0.1:${port}/search?searchVal=1`)

  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'Internal server error' })
  await assertStillServing()
})

test('returns a generic 500 when Node rejects a response header', async () => {
  // Valid for the Headers class, but not for node:http.
  handle = async () => new Response('ok', { headers: { 'X-Test': 'a\u0001b' } })
  const res = await fetch(`http://127.0.0.1:${port}/search?searchVal=1`)

  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'Internal server error' })
  await assertStillServing()
})

// --- Without an origin (PUBLIC_URL unset) ---

test('without an origin, f=jsonfg on /search gets a 422 without calling the handler', async () => {
  echo()
  const res = await fetch(`http://127.0.0.1:${noOriginPort}/search?searchVal=1&f=jsonfg`)

  assert.equal(res.status, 422)
  assert.match((await res.json()).error, /PUBLIC_URL/)
  assert.deepEqual(seen, [])
})

test('without an origin, other requests reach the handler as usual', async () => {
  for (const path of ['/search?searchVal=1', '/search?searchVal=1&f=json', '/other?f=jsonfg']) {
    echo()
    const res = await fetch(`http://127.0.0.1:${noOriginPort}${path}`)

    assert.equal(res.status, 200, path)
    assert.equal(seen.length, 1, path)
    assert.equal(new URL(seen[0]!).pathname + new URL(seen[0]!).search, path)
  }
})

test('without an origin, malformed requests still get a 400', async () => {
  echo()
  const status = await rawStatus(noOriginPort, 'GET // HTTP/1.1\r\nHost:')

  assert.equal(status, 400)
  assert.deepEqual(seen, [])
})

// --- parsePublicUrl ---

test('parsePublicUrl returns undefined when PUBLIC_URL is unset or empty', () => {
  assert.equal(parsePublicUrl(undefined), undefined)
  assert.equal(parsePublicUrl(''), undefined)
})

test('parsePublicUrl normalises an http(s) origin', () => {
  assert.equal(parsePublicUrl('https://pcp.example.com'), 'https://pcp.example.com')
  assert.equal(parsePublicUrl('https://pcp.example.com/'), 'https://pcp.example.com')
  assert.equal(parsePublicUrl('HTTP://PCP.Example.com:80'), 'http://pcp.example.com')
  assert.equal(parsePublicUrl('http://localhost:3000'), 'http://localhost:3000')
})

test('parsePublicUrl rejects anything that is not a bare http(s) origin', () => {
  for (const value of [
    'pcp.example.com',
    'localhost:3000',
    'not a url',
    'ftp://pcp.example.com',
    'https://pcp.example.com/pcp',
    'https://pcp.example.com?x=1',
    'https://pcp.example.com/#x',
    'https://user@pcp.example.com',
    'https://:secret@pcp.example.com',
  ]) {
    assert.throws(() => parsePublicUrl(value), /PUBLIC_URL must be an http\(s\) origin/, value)
  }
})
