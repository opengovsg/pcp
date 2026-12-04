import { withRetry, type RetryDeps } from './retry.ts'
import { setBestEffort, type Store } from '../store/index.ts'

export const DEFAULT_MCP_GATEWAY_URL =
  'https://public-onemap-gateway-hoaiixjtvz.gateway.bedrock-agentcore.ap-southeast-1.amazonaws.com/mcp'

/**
 * Postal codes rarely change what they point to, but can: for example, when a
 * public housing estate is redeveloped. A year bounds how stale a result can get.
 */
export const DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS = 365 * 24 * 60 * 60

const POSTAL_CODE = /^\d{6}$/

export interface SearchParams {
  searchVal: string
  returnGeom?: 'Y' | 'N'
  getAddrDetails?: 'Y' | 'N'
  pageNum?: number
}

/**
 * OneMap is throttling requests, and still was after retrying. Callers should
 * back off and try again later.
 */
export class OneMapRateLimitedError extends Error {
  constructor() {
    super('OneMap is rate limiting requests')
    this.name = 'OneMapRateLimitedError'
  }
}

/**
 * The gateway does not fail a throttled request: it answers HTTP 200 with an
 * error result whose text carries the upstream status, such as
 * `Client error: API request failed with status: 429 - {"message":"Too Many
 * Requests"}`. That text is the only signal there is.
 */
function isThrottledResult(result: any): boolean {
  return (
    result?.result?.isError === true &&
    /status: 429\b/.test(String(result.result.content?.at(0)?.text))
  )
}

/** The outcome of one call to the gateway. */
type Outcome = { throttled: true } | { throttled: false; payload: string | undefined }

export interface OneMapClientDeps extends RetryDeps {
  getAccessToken: () => Promise<string>
  /** Holds JSON payloads of postal code lookups. */
  cache: Store<string>
  /** How long a cached postal code lookup is kept. Defaults to one year. */
  cacheTtlSeconds?: number
  gatewayUrl?: string
  fetch?: typeof fetch
}

export interface OneMapClient {
  /** Returns the JSON text payload, or undefined when there is no usable result. */
  searchAddress(params: SearchParams): Promise<string | undefined>
}

/** Only postal code lookups are cached; returns undefined for anything else. */
function cacheKeyFor(params: SearchParams): string | undefined {
  const searchVal = params.searchVal.trim()
  if (!POSTAL_CODE.test(searchVal)) {
    return undefined
  }
  return JSON.stringify([
    'postal',
    searchVal,
    params.returnGeom ?? null,
    params.getAddrDetails ?? null,
    params.pageNum ?? null,
  ])
}

/**
 * Empty results are not cached, since new postal codes appear when new
 * buildings are added. Payloads that are not recognisable are not cached either.
 */
function hasResults(payload: string): boolean {
  try {
    const parsed = JSON.parse(payload)
    return Array.isArray(parsed?.results) && parsed.results.length > 0
  } catch {
    return false
  }
}

export function createOneMapClient({
  getAccessToken,
  cache,
  cacheTtlSeconds = DEFAULT_POSTAL_CODE_CACHE_TTL_SECONDS,
  gatewayUrl = DEFAULT_MCP_GATEWAY_URL,
  // Wrapped rather than referenced directly: Workers throws "Illegal
  // invocation" when fetch is called detached from its global.
  fetch = (...args) => globalThis.fetch(...args),
  sleep,
  random,
}: OneMapClientDeps): OneMapClient {
  let requestId = 0

  async function callOnce(accessToken: string, params: SearchParams): Promise<Outcome> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'address___search',
        arguments: {
          searchVal: params.searchVal,
          returnGeom: params.returnGeom,
          getAddrDetails: params.getAddrDetails,
          pageNum: params.pageNum,
        },
      },
      id: ++requestId,
    })

    const res = await fetch(gatewayUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body,
    })

    if (res.status === 429) {
      await res.body?.cancel() // the response is dropped: free its connection
      return { throttled: true }
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`MCP endpoint error: ${res.status} ${res.statusText}`)
    }

    const result = await res.json()
    if (isThrottledResult(result)) {
      return { throttled: true }
    }
    if (result?.result && !result.result.isError && result.result.content?.at(0)?.text) {
      return { throttled: false, payload: result.result.content.at(0).text as string }
    }
    return { throttled: false, payload: undefined }
  }

  /**
   * Throttled calls are retried with backoff. If every attempt is throttled,
   * throws OneMapRateLimitedError, which is not cached or confused with an
   * empty result.
   */
  async function callMcpTool(params: SearchParams): Promise<string | undefined> {
    const accessToken = await getAccessToken()
    const outcome = await withRetry(
      () => callOnce(accessToken, params),
      (o) => o.throttled,
      { sleep, random },
    )
    if (outcome.throttled) {
      throw new OneMapRateLimitedError()
    }
    return outcome.payload
  }

  async function searchAddress(params: SearchParams): Promise<string | undefined> {
    const key = cacheKeyFor(params)
    if (key !== undefined) {
      const cached = await cache.get(key)
      if (cached !== undefined) {
        return cached
      }
    }

    const payload = await callMcpTool(params)
    if (key !== undefined && payload !== undefined && hasResults(payload)) {
      await setBestEffort(cache, key, payload, { ttlSeconds: cacheTtlSeconds })
    }
    return payload
  }

  return { searchAddress }
}
