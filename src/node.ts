import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * Adapts node:http to a web-standard request handler.
 *
 * The request URL is built from `origin` and the request target's path and
 * query. The Host header is ignored, so a client cannot choose the origin.
 *
 * Every request gets a response: 400 if the request target is not a path
 * (for example absolute-form, `*` or `//host`), and a generic 500 if anything
 * else fails.
 *
 * @param handle - Handles one request.
 * @param origin - The origin requests are served on, e.g.
 *   `http://localhost:3000`, with no trailing slash.
 */
export function createRequestListener(
  handle: (request: Request) => Promise<Response>,
  origin: string,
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
      const response = await handle(new Request(origin + target))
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
