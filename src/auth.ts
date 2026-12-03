const MCP_AUTH_BASE = "https://www.onemap.gov.sg/api/mcp";

interface TokenState {
  value: string;
  expiresAt: number;
}

const tokens = {
  access: undefined as TokenState | undefined,
  refresh: undefined as TokenState | undefined,
};

async function rotateRefreshToken(): Promise<TokenState> {
  const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token/refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email: process.env.ONEMAP_EMAIL, password: process.env.ONEMAP_PASSWORD }),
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

async function retrieveRefreshToken(now: number): Promise<string> {
  if (!tokens.refresh ||  tokens.refresh.expiresAt - now <= 60_000) {
    tokens.refresh = await rotateRefreshToken();
  }
  return tokens.refresh.value;
}

async function rotateAccessToken(refreshToken: string): Promise<TokenState> {
  const res = await fetch(`${MCP_AUTH_BASE}/auth/v1/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email: process.env.ONEMAP_EMAIL, refreshToken }),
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

export async function retrieveAccessToken(): Promise<string> {
  const now = Date.now();

  if (!tokens.access || tokens.access.expiresAt - now <= 60_000) {
    const refreshToken = await retrieveRefreshToken(now);
    tokens.access = await rotateAccessToken(refreshToken);
  }

  return tokens.access.value;
}
