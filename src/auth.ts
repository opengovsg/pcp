import { setBestEffort, type Store } from "./store.ts";

const MCP_AUTH_BASE = "https://www.onemap.gov.sg/api/mcp";
const RENEW_MARGIN_MS = 60_000;

export interface TokenState {
  value: string;
  expiresAt: number;
}

export interface TokenProviderDeps {
  /** Holds the "refresh" and "access" tokens. */
  store: Store<TokenState>;
  credentials: { email?: string; password?: string };
  fetch?: typeof fetch;
  now?: () => number;
}

export function createTokenProvider({
  store,
  credentials,
  // Wrapped rather than referenced directly: Workers throws "Illegal
  // invocation" when fetch is called detached from its global.
  fetch = (...args) => globalThis.fetch(...args),
  now = Date.now,
}: TokenProviderDeps): { retrieveAccessToken(): Promise<string> } {
  let inFlightRefresh: Promise<string> | undefined;

  function isFresh(token: TokenState | undefined, at: number): token is TokenState {
    return token !== undefined && token.expiresAt - at > RENEW_MARGIN_MS;
  }

  async function rotateRefreshToken(): Promise<TokenState> {
    const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    });
    if (!res.ok) {
      throw new Error(`Refresh token endpoint error: ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    return {
      value: data.refresh_token,
      expiresAt: Number(data.expiry_timestamp) * 1000,
    };
  }

  async function retrieveRefreshToken(at: number): Promise<string> {
    let refresh = await store.get("refresh");
    if (!isFresh(refresh, at)) {
      refresh = await rotateRefreshToken();
      await setBestEffort(store, "refresh", refresh);
    }
    return refresh.value;
  }

  async function rotateAccessToken(refreshToken: string): Promise<TokenState> {
    const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: credentials.email, refreshToken }),
    });
    if (!res.ok) {
      throw new Error(`Access token endpoint error: ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    return {
      value: data.access_token,
      expiresAt: Number(data.expiry_timestamp) * 1000,
    };
  }

  async function refreshAccessToken(): Promise<string> {
    const refreshToken = await retrieveRefreshToken(now());
    const access = await rotateAccessToken(refreshToken);
    await setBestEffort(store, "access", access);
    return access.value;
  }

  async function retrieveAccessToken(): Promise<string> {
    const access = await store.get("access");
    if (isFresh(access, now())) {
      return access.value;
    }
    // Concurrent callers in this instance share one refresh.
    inFlightRefresh ??= refreshAccessToken().finally(() => {
      inFlightRefresh = undefined;
    });
    return inFlightRefresh;
  }

  return { retrieveAccessToken };
}
