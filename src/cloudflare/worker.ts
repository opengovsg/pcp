import { createOneMapClient, type OneMapClient } from '../api.ts'
import { createTokenProvider } from '../auth.ts'
import { createEncryptedStore, decodeEncryptionKey } from '../encrypted-store.ts'
import { handleRequest } from '../handler.ts'
import { createKvStore, type KvNamespaceLike } from './kv-store.ts'

/**
 * The subset of Cloudflare's Workers Rate Limiting binding that the Worker
 * uses. Declared here so this module needs no Cloudflare type dependency; the
 * real binding satisfies it structurally.
 */
export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/**
 * What a rate-limited caller is told to wait, in seconds. This is the longest
 * the limiter's window can be, so it should match `period` in the `ratelimits`
 * binding in wrangler.jsonc.
 */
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
 * Whether the caller may proceed. Approximate by design: Cloudflare counts per
 * location and updates counts in the background, so a caller can briefly
 * exceed the limit, and one served by several locations gets a limit in each.
 * A caller is told apart by IP, which is all an anonymous proxy has, so callers
 * behind one shared IP share a limit. It fails open: a limiter that is missing
 * or erroring must not take the proxy down with it.
 */
async function withinRateLimit(request: Request, env: Env): Promise<boolean> {
  if (!env.RATE_LIMITER) {
    return true
  }
  try {
    const key = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    return (await env.RATE_LIMITER.limit({ key })).success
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
   * Cron Trigger (see wrangler.jsonc): renews the OneMap refresh token in KV
   * long before it expires, so requests find a fresh one already stored.
   * Without this, isolates only notice an expired token at the same moment,
   * and during a traffic spike they would all call OneMap's refresh endpoint at
   * once. It starts failing at about 2.5 requests per second. Isolates share
   * no memory, and KV is eventually consistent with no compare-and-swap, so
   * they cannot coordinate that renewal themselves. The access token is not
   * renewed here: its endpoint copes with a herd. Errors are rethrown so
   * Cloudflare records the run as failed.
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
