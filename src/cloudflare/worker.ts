import { createOneMapClient, type OneMapClient } from '../api.ts'
import { createTokenProvider } from '../auth.ts'
import { createEncryptedStore, decodeEncryptionKey } from '../encrypted-store.ts'
import { handleRequest } from '../handler.ts'
import { createKvStore, type KvNamespaceLike } from './kv-store.ts'

/** Bindings configured in wrangler.jsonc, plus secrets set with `wrangler secret put`. */
export interface Env {
  ONEMAP_KV: KvNamespaceLike
  ONEMAP_EMAIL?: string
  ONEMAP_PASSWORD?: string
  /** Base64-encoded 32-byte key that encrypts tokens in KV. Required. */
  TOKEN_ENCRYPTION_KEY?: string
  MCP_GATEWAY_URL?: string
}

// Built once per isolate and reused across requests, so concurrent requests in
// one isolate share a single token refresh. Keyed on env so a different set of
// bindings always gets its own client.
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

function clientFor(env: Env): OneMapClient {
  let client = clients.get(env)
  if (!client) {
    // Tokens are encrypted, since KV values can be read back by anyone with
    // access to the namespace, unlike secrets. The cache holds public data.
    const { retrieveAccessToken } = createTokenProvider({
      store: createEncryptedStore<string>(createKvStore(env.ONEMAP_KV, 'token:'), tokenKey(env)),
      credentials: { email: env.ONEMAP_EMAIL, password: env.ONEMAP_PASSWORD },
    })
    client = createOneMapClient({
      getAccessToken: retrieveAccessToken,
      cache: createKvStore<string>(env.ONEMAP_KV, 'cache:'),
      gatewayUrl: env.MCP_GATEWAY_URL || undefined,
    })
    clients.set(env, client)
  }
  return client
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
}
