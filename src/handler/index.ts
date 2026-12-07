import { OneMapRateLimitedError, type OneMapClient } from '../onemap/api.ts'
import { JSONFG_PLUS_PROFILE, toJsonFg } from './json-fg.ts'

/**
 * Response formats, selected with the `f` query parameter:
 * - `json` (default): OneMap's search response, as-is.
 * - `jsonfg`: a JSON-FG FeatureCollection, served as `application/geo+json`.
 *   See {@link toJsonFg}.
 */
const FORMATS = ['json', 'jsonfg'] as const
type Format = (typeof FORMATS)[number]

function isFormat(value: string): value is Format {
  return (FORMATS as readonly string[]).includes(value)
}

/**
 * Handles a /search request using web-standard Request and Response, so the
 * same routing serves the Node server (index.ts) and fetch-style runtimes.
 *
 * @param request - The incoming request. Its query parameters are:
 *   - `searchVal` (required): a postal code, address or building name.
 *   - `returnGeom`: `Y` (default) or `N`. Always `Y` when `f` is `jsonfg`.
 *   - `getAddrDetails`: `Y` or `N` (default).
 *   - `pageNum`: the page of results to return. Defaults to 1.
 *   - `f`: the response format, one of {@link FORMATS}. Defaults to `json`.
 * @param oneMap - The client used to search OneMap.
 * @returns The search results in the requested format with status 200;
 *   400 if `searchVal` is missing or `f` is unsupported; 404 for any path
 *   other than /search; 429, with `Retry-After`, if OneMap is still
 *   throttling after retries; or 502 if OneMap fails or returns an
 *   unrecognisable response. Error bodies are JSON: `{ "error": "<message>" }`.
 */
async function route(request: Request, oneMap: OneMapClient): Promise<Response> {
  const url = new URL(request.url)

  if (url.pathname !== '/search') {
    return Response.json({ error: 'Not found' }, { status: 404 })
  }

  const searchVal = url.searchParams.get('searchVal')
  if (!searchVal) {
    return Response.json({ error: 'searchVal is required' }, { status: 400 })
  }

  const format = url.searchParams.get('f') ?? 'json'
  if (!isFormat(format)) {
    return Response.json(
      { error: `Unsupported format "${format}". Use one of: ${FORMATS.join(', ')}` },
      { status: 400 },
    )
  }

  const pageNum = url.searchParams.get('pageNum') ? Number(url.searchParams.get('pageNum')) : 1

  try {
    const jsonTextResponse = await oneMap.searchAddress({
      searchVal,
      // JSON-FG needs coordinates, so always ask OneMap for them.
      returnGeom:
        format === 'jsonfg' ? 'Y' : ((url.searchParams.get('returnGeom') as 'Y' | 'N') ?? 'Y'),
      getAddrDetails: (url.searchParams.get('getAddrDetails') as 'Y' | 'N') ?? 'N',
      pageNum,
    })

    if (format === 'jsonfg') {
      const pageLink = (page: number) => {
        const link = new URL(url)
        link.searchParams.set('pageNum', String(page))
        return link.toString()
      }
      return Response.json(toJsonFg(jsonTextResponse, pageLink, pageNum), {
        status: 200,
        headers: {
          'Content-Type': 'application/geo+json',
          Link: `<${JSONFG_PLUS_PROFILE}>; rel="profile"`,
        },
      })
    }

    return new Response(jsonTextResponse ?? JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (err) {
    if (err instanceof OneMapRateLimitedError) {
      return Response.json({ error: err.message }, { status: 429, headers: { 'Retry-After': '1' } })
    }
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: message }, { status: 502 })
  }
}

/** Lets browsers on any origin read responses. The API is public and GET-only. */
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  // Retry-After and Link are not readable cross-origin unless exposed.
  'Access-Control-Expose-Headers': 'Retry-After, Link',
}

/**
 * Serves {@link route} with CORS headers on every response, and answers
 * preflight (`OPTIONS`) requests directly. Only GET (and HEAD) is allowed.
 */
export async function handleRequest(request: Request, oneMap: OneMapClient): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Max-Age': '86400',
      },
    })
  }
  const response = await route(request, oneMap)
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    response.headers.set(name, value)
  }
  return response
}
