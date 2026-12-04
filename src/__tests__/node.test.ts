import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequestListener } from '../node.ts'
import { rawStatus } from './helpers/raw-http.ts'

const ORIGIN = 'http://pcp.test'

let seen: string[] = []
let handle: (request: Request) => Promise<Response>
let server: http.Server
let port: number

before(async () => {
  server = http.createServer(createRequestListener((request) => handle(request), ORIGIN))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

after(() => server.close())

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
