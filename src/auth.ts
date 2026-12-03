import { setBestEffort, type Store } from './store.ts'

const MCP_AUTH_BASE = 'https://www.onemap.gov.sg/api/mcp'
const RENEW_MARGIN_MS = 60_000

/** A token as issued by OneMap. */
interface IssuedToken {
  value: string
  /** When the token expires, in milliseconds since the epoch. */
  expiresAt: number
}

export interface TokenProviderDeps {
  /**
   * Holds the "refresh" and "access" tokens, each until a minute before it
   * expires. Relies on the Store contract that `get()` never returns an entry
   * past its TTL, so anything it returns is fresh.
   */
  store: Store<string>
  credentials: { email?: string; password?: string }
  fetch?: typeof fetch
  now?: () => number
}

export function createTokenProvider({
  store,
  credentials,
  // Wrapped rather than referenced directly: Workers throws "Illegal
  // invocation" when fetch is called detached from its global.
  fetch = (...args) => globalThis.fetch(...args),
  now = Date.now,
}: TokenProviderDeps): { retrieveAccessToken(): Promise<string> } {
  let inFlightRefresh: Promise<string> | undefined

  /**
   * Stores a token until a minute before it expires. This is the only place
   * freshness is checked: a token with under a minute left is used once, but
   * not stored.
   */
  async function storeToken(key: string, token: IssuedToken): Promise<void> {
    const ttlSeconds = Math.floor((token.expiresAt - now() - RENEW_MARGIN_MS) / 1000)
    if (ttlSeconds > 0) {
      await setBestEffort(store, key, token.value, { ttlSeconds })
    }
  }

  async function rotateRefreshToken(): Promise<IssuedToken> {
    const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    })
    if (!res.ok) {
      throw new Error(`Refresh token endpoint error: ${res.status} ${res.statusText}`)
    }
    const data = await res.json()
    return {
      value: data.refresh_token,
      expiresAt: Number(data.expiry_timestamp) * 1000,
    }
  }

  async function retrieveRefreshToken(): Promise<string> {
    const stored = await store.get('refresh')
    if (stored !== undefined) {
      return stored
    }
    const refresh = await rotateRefreshToken()
    await storeToken('refresh', refresh)
    return refresh.value
  }

  async function rotateAccessToken(refreshToken: string): Promise<IssuedToken> {
    const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: credentials.email, refreshToken }),
    })
    if (!res.ok) {
      throw new Error(`Access token endpoint error: ${res.status} ${res.statusText}`)
    }
    const data = await res.json()
    return {
      value: data.access_token,
      expiresAt: Number(data.expiry_timestamp) * 1000,
    }
  }

  async function refreshAccessToken(): Promise<string> {
    const refreshToken = await retrieveRefreshToken()
    const access = await rotateAccessToken(refreshToken)
    await storeToken('access', access)
    return access.value
  }

  async function retrieveAccessToken(): Promise<string> {
    const stored = await store.get('access')
    if (stored !== undefined) {
      return stored
    }
    // Concurrent callers in this instance share one refresh.
    inFlightRefresh ??= refreshAccessToken().finally(() => {
      inFlightRefresh = undefined
    })
    return inFlightRefresh
  }

  return { retrieveAccessToken }
}
