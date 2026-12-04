import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'

// Stands in for the origin when PUBLIC_URL is not set. Only absolute links
// (f=jsonfg) expose the origin, and those requests are refused without one.
const PLACEHOLDER_ORIGIN = 'http://localhost'

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Turns the PUBLIC_URL setting into an origin for {@link createRequestListener}.
 *
 * @param value - PUBLIC_URL, e.g. `https://pcp.example.com`. A trailing slash
 *   is allowed and dropped.
 * @returns The normalised origin, or undefined if `value` is empty or unset.
 * @throws If `value` is not a bare http(s) origin: it must have no path,
 *   query, fragment or credentials.
 */
export function parsePublicUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  const url = URL.parse(value)
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'PUBLIC_URL must be an http(s) origin with no path, query or credentials, e.g. https://pcp.example.com',
    )
  }
  return url.origin
}

/**
 * Adapts node:http to a web-standard request handler.
 *
 * The request URL is built from `origin` and the request target's path and
 * query. The Host header is ignored, so a client cannot choose the origin.
 *
 * Every request gets a response: 400 if the request target is not a path
 * (for example absolute-form, `*` or `//host`); 422 for `/search?f=jsonfg`
 * when there is no `origin`, since its links need one; and a generic 500 if
 * anything else fails.
 *
 * @param handle - Handles one request.
 * @param origin - The public origin, from {@link parsePublicUrl}, or
 *   undefined if none is configured.
 */
export function createRequestListener(
  handle: (request: Request) => Promise<Response>,
  origin: string | undefined,
): RequestListener {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? ''
    // Only origin-form targets ('/path?query'). Appending one to the origin can
    // only add a path and query, never change the host.
    if (!target.startsWith('/') || target.startsWith('//')) {
      sendJson(res, 400, { error: 'Bad request' })
      return
    }
    try {
      const url = new URL((origin ?? PLACEHOLDER_ORIGIN) + target)
      if (!origin && url.pathname === '/search' && url.searchParams.get('f') === 'jsonfg') {
        sendJson(res, 422, {
          error:
            'This server does not have PUBLIC_URL configured, which f=jsonfg needs to build its links. Use f=json instead.',
        })
        return
      }
      const response = await handle(new Request(url))
      // Read the body before writing anything, so a failure can still be
      // reported as a 500.
      const body = await response.text()
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(body)
    } catch {
      // writeHead validates headers before sending any, so none are sent yet.
      sendJson(res, 500, { error: 'Internal server error' })
    }
  }
}
