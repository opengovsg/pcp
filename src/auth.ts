import { setBestEffort, type Store } from './store.ts'

const MCP_AUTH_BASE = 'https://www.onemap.gov.sg/api/mcp'
const RENEW_MARGIN_MS = 60_000

/** A token as issued by OneMap. */
export interface TokenState {
  value: string
  /** When the token expires, in milliseconds since the epoch. */
  expiresAt: number
}

export interface TokenProviderDeps {
  /**
   * Holds the "refresh" and "access" tokens. Entries are stored with a TTL so
   * the store can drop expired tokens, but freshness is always checked on
   * read: a store's expiry is not guaranteed to be exact.
   */
  store: Store<TokenState>
  credentials: { email?: string; password?: string }
  fetch?: typeof fetch
  now?: () => number
}

/** A token is considered fresh until a minute before it expires. */
function isFresh(token: TokenState | undefined, at: number): token is TokenState {
  return token !== undefined && token.expiresAt - at > RENEW_MARGIN_MS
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
   * Stores a token, with a TTL ending when it expires.
   * A token is stored only if its expiry is beyond the renewal margin.
   */
  async function storeToken(key: string, token: TokenState): Promise<void> {
    const at = now()
    if (isFresh(token, at)) {
      const ttlSeconds = Math.ceil((token.expiresAt - at) / 1000)
      await setBestEffort(store, key, token, { ttlSeconds })
    }
  }

  async function rotateRefreshToken(): Promise<TokenState> {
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
    if (isFresh(stored, now())) {
      return stored.value
    }
    const refresh = await rotateRefreshToken()
    await storeToken('refresh', refresh)
    return refresh.value
  }

  async function rotateAccessToken(refreshToken: string): Promise<TokenState> {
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
    if (isFresh(stored, now())) {
      return stored.value
    }
    // Concurrent callers in this instance share one refresh.
    inFlightRefresh ??= refreshAccessToken().finally(() => {
      inFlightRefresh = undefined
    })
    return inFlightRefresh
  }

  return { retrieveAccessToken }
}
