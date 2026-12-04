import { createOneMapClient, type OneMapClient } from '../onemap/api.ts'
import { createTokenProvider } from '../onemap/auth.ts'
import { createEncryptedStore, decodeEncryptionKey } from '../store/encrypted.ts'
import { handleRequest } from '../handler/index.ts'
import { createKvStore, type KvNamespaceLike } from './kv-store.ts'

/**
 * The subset of Cloudflare's Workers Rate Limiting binding that the Worker
 * uses. Declared here so this module needs no Cloudflare type dependency; the
 * real binding satisfies it structurally.
 */
export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** What a rate-limited caller is told to wait: the `period` of the `ratelimits` binding. */
const RATE_LIMIT_RETRY_AFTER_SECONDS = 10

/** Bindings configured in wrangler.jsonc, plus secrets set with `wrangler secret put`. */
export interface Env {
  ONEMAP_KV: KvNamespaceLike
  /**
   * Limits requests per caller IP. Optional: without it, requests are not
   * limited.
   */
  RATE_LIMITER?: RateLimiterLike
  ONEMAP_EMAIL?: string
  ONEMAP_PASSWORD?: string
  /** Base64-encoded 32-byte key that encrypts tokens in KV. Required. */
  TOKEN_ENCRYPTION_KEY?: string
  MCP_GATEWAY_URL?: string
}

type TokenProvider = ReturnType<typeof createTokenProvider>

// Built once per isolate and reused across requests, so concurrent requests in
// one isolate share a single token refresh. Keyed on env so a different set of
// bindings always gets its own client.
const tokenProviders = new WeakMap<Env, TokenProvider>()
const clients = new WeakMap<Env, OneMapClient>()

function tokenKey(env: Env): Uint8Array<ArrayBuffer> {
  if (!env.TOKEN_ENCRYPTION_KEY) {
    throw new Error('TOKEN_ENCRYPTION_KEY is not set')
  }
  try {
    return decodeEncryptionKey(env.TOKEN_ENCRYPTION_KEY)
  } catch (err) {
    throw new Error(`TOKEN_ENCRYPTION_KEY is invalid: ${(err as Error).message}`, { cause: err })
  }
}

function tokenProviderFor(env: Env): TokenProvider {
  let provider = tokenProviders.get(env)
  if (!provider) {
    // Tokens are encrypted, since KV values can be read back by anyone with
    // access to the namespace, unlike secrets. The cache holds public data.
    provider = createTokenProvider({
      store: createEncryptedStore<string>(createKvStore(env.ONEMAP_KV, 'token:'), tokenKey(env)),
      credentials: { email: env.ONEMAP_EMAIL, password: env.ONEMAP_PASSWORD },
    })
    tokenProviders.set(env, provider)
  }
  return provider
}

function clientFor(env: Env): OneMapClient {
  let client = clients.get(env)
  if (!client) {
    client = createOneMapClient({
      getAccessToken: tokenProviderFor(env).retrieveAccessToken,
      cache: createKvStore<string>(env.ONEMAP_KV, 'cache:'),
      gatewayUrl: env.MCP_GATEWAY_URL || undefined,
    })
    clients.set(env, client)
  }
  return client
}

/**
 * Whether the caller may proceed. Only /search is limited, and only when the
 * caller's IP is known: callers are told apart by IP, so callers behind one
 * shared IP share a limit. Fails open: a limiter that is missing or erroring
 * must not take the proxy down with it.
 */
async function withinRateLimit(request: Request, env: Env): Promise<boolean> {
  const ip = request.headers.get('CF-Connecting-IP')
  if (!env.RATE_LIMITER || !ip || new URL(request.url).pathname !== '/search') {
    return true
  }
  try {
    return (await env.RATE_LIMITER.limit({ key: ip })).success
  } catch (err) {
    console.warn(`Rate limiter failed, allowing the request: ${(err as Error).message}`)
    return true
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await withinRateLimit(request, env))) {
      return Response.json(
        { error: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': String(RATE_LIMIT_RETRY_AFTER_SECONDS) } },
      )
    }
    let client: OneMapClient
    try {
      client = clientFor(env)
    } catch (err) {
      // Building the client only fails on bad configuration. Fail closed:
      // never fall back to storing tokens in plaintext.
      console.error(`Worker is misconfigured: ${(err as Error).message}`)
      return Response.json({ error: 'Worker is misconfigured' }, { status: 500 })
    }
    return handleRequest(request, client)
  },

  /**
   * Cron Trigger: renews the refresh token in KV well before it expires. Left
   * to requests, every isolate would notice the expiry at once and call OneMap's
   * refresh endpoint together, which starts failing at about 2.5 requests per
   * second. Isolates share no memory, and KV has no compare-and-swap, so they
   * cannot coordinate that themselves. The access token is left to requests: its
   * endpoint copes with a herd. Rethrows so Cloudflare marks the run as failed.
   */
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    try {
      await tokenProviderFor(env).renewRefreshToken()
    } catch (err) {
      console.error(`Scheduled refresh token renewal failed: ${(err as Error).message}`)
      throw err
    }
  },
}
