import { withRetry, type RetryDeps } from './retry.ts'
import { setBestEffort, type Store } from '../store/index.ts'

const MCP_AUTH_BASE = 'https://www.onemap.gov.sg/api/mcp'
const RENEW_MARGIN_MS = 60_000

/** A token as issued by OneMap. */
interface IssuedToken {
  value: string
  /** When the token expires, in milliseconds since the epoch. */
  expiresAt: number
}

export interface TokenProviderDeps extends RetryDeps {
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

/**
 * OneMap's token endpoints throttle under load, and the refresh endpoint does
 * so as a 500 "Incorrect username or password" even for valid credentials.
 * So 5xx and 429 are worth retrying; any other error is not.
 */
function isRetryable(status: number): boolean {
  return status >= 500 || status === 429
}

/** Builds the error for a failed token request, and frees the unread response's connection. */
function endpointError(name: string, res: Response): Error {
  void res.body?.cancel()
  return new Error(`${name} token endpoint error: ${res.status} ${res.statusText}`)
}

export function createTokenProvider({
  store,
  credentials,
  // Wrapped rather than referenced directly: Workers throws "Illegal
  // invocation" when fetch is called detached from its global.
  fetch = (...args) => globalThis.fetch(...args),
  now = Date.now,
  sleep,
  random,
}: TokenProviderDeps): {
  retrieveAccessToken(): Promise<string>
  renewRefreshToken(): Promise<void>
} {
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

  /** Retries throttled and failed requests. Once attempts run out the last response is returned. */
  function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    return withRetry(
      () => fetch(url, init),
      (res) => {
        const retry = isRetryable(res.status)
        if (retry) {
          void res.body?.cancel() // the response is dropped: free its connection
        }
        return retry
      },
      { sleep, random },
    )
  }

  async function rotateRefreshToken(): Promise<IssuedToken> {
    const res = await fetchWithRetry(`${MCP_AUTH_BASE}/auth/v1/token/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    })
    if (!res.ok) {
      throw endpointError('Refresh', res)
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
    const res = await fetchWithRetry(`${MCP_AUTH_BASE}/auth/v1/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: credentials.email, refreshToken }),
    })
    if (!res.ok) {
      throw endpointError('Access', res)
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

  /**
   * Replaces the stored refresh token with a new one, even if it is still
   * fresh. If this fails, the stored token is untouched. See `scheduled` in
   * cloudflare/worker.ts for why.
   */
  async function renewRefreshToken(): Promise<void> {
    await storeToken('refresh', await rotateRefreshToken())
  }

  return { retrieveAccessToken, renewRefreshToken }
}
