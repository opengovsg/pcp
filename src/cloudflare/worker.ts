import { createOneMapClient, type OneMapClient } from "../api.ts";
import { createTokenProvider, type TokenState } from "../auth.ts";
import { handleRequest } from "../handler.ts";
import { createKvStore, type KvNamespaceLike } from "./kv-store.ts";

/** Bindings configured in wrangler.jsonc, plus secrets set with `wrangler secret put`. */
export interface Env {
  ONEMAP_KV: KvNamespaceLike;
  ONEMAP_EMAIL?: string;
  ONEMAP_PASSWORD?: string;
  MCP_GATEWAY_URL?: string;
}

// Built once per isolate and reused across requests, so concurrent requests in
// one isolate share a single token refresh. Keyed on env so a different set of
// bindings always gets its own client.
const clients = new WeakMap<Env, OneMapClient>();

function clientFor(env: Env): OneMapClient {
  let client = clients.get(env);
  if (!client) {
    const { retrieveAccessToken } = createTokenProvider({
      store: createKvStore<TokenState>(env.ONEMAP_KV, "token:"),
      credentials: { email: env.ONEMAP_EMAIL, password: env.ONEMAP_PASSWORD },
    });
    client = createOneMapClient({
      getAccessToken: retrieveAccessToken,
      cache: createKvStore<string>(env.ONEMAP_KV, "cache:"),
      gatewayUrl: env.MCP_GATEWAY_URL || undefined,
    });
    clients.set(env, client);
  }
  return client;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, clientFor(env));
  },
};
