import { setBestEffort, type Store } from './store.ts'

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

export interface OneMapClientDeps {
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
}: OneMapClientDeps): OneMapClient {
  let requestId = 0

  async function callMcpTool(params: SearchParams): Promise<string | undefined> {
    const accessToken = await getAccessToken()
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

    if (!res.ok) {
      throw new Error(`MCP endpoint error: ${res.status} ${res.statusText}`)
    }

    const result = await res.json()
    if (result?.result && !result.result.isError && result.result.content?.at(0)?.text) {
      return result.result.content.at(0).text as string
    }
    return undefined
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
