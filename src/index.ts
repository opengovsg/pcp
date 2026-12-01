// proxy.ts
import http from "node:http";
import { URL } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const MCP_AUTH_BASE = "https://www.onemap.gov.sg/api/mcp";
const MCP_GATEWAY_URL = process.env.MCP_GATEWAY_URL ?? "https://public-onemap-gateway-hoaiixjtvz.gateway.bedrock-agentcore.ap-southeast-1.amazonaws.com/mcp"
const PORT = Number(process.env.PORT) || 3000;

interface SearchParams {
  searchVal: string;
  returnGeom?: "Y" | "N";
  getAddrDetails?: "Y" | "N";
  pageNum?: number;
}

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

async function retrieveAccessToken(): Promise<string> {
  const now = Date.now();

  if (!tokens.access || tokens.access.expiresAt - now <= 60_000) {
    const refreshToken = await retrieveRefreshToken(now);
    tokens.access = await rotateAccessToken(refreshToken);
  }

  return tokens.access.value;
}

let requestId = 0;

async function callMcpTool(accessToken: string, params: SearchParams): Promise<Response> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      name: "address___search",
      arguments: {
        searchVal: params.searchVal,
        returnGeom: params.returnGeom,
        getAddrDetails: params.getAddrDetails,
        pageNum: params.pageNum,
      },
    },
    id: ++requestId,
  });

  const res = await fetch(MCP_GATEWAY_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body,
  });

  if (!res.ok) {
    throw new Error(`MCP endpoint error: ${res.status} ${res.statusText}`);
  }

  return res;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (url.pathname !== "/search") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  const searchVal = url.searchParams.get("searchVal");
  if (!searchVal) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "searchVal is required" }));
    return;
  }

  try {
    const accessToken = await retrieveAccessToken();
    const fetchRes = await callMcpTool(accessToken, {
      searchVal,
      returnGeom: (url.searchParams.get("returnGeom") as "Y" | "N") ?? "Y",
      getAddrDetails: (url.searchParams.get("getAddrDetails") as "Y" | "N") ?? "N",
      pageNum: url.searchParams.get("pageNum")
        ? Number(url.searchParams.get("pageNum"))
        : 1,
    });

    const result = await fetchRes.json();

    if (result?.result && !result.result.isError && result.result.content?.at(0)?.text) {
      const jsonTextResponse = result.result.content?.at(0)?.text as string;
      res.writeHead(200, { "Content-Type": "application/json" });
      await pipeline(Readable.from([jsonTextResponse]), res);
    } else {
      res.end(JSON.stringify({}));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: message }));
  }
});

server.listen(PORT, () => {
  console.log(`Proxy listening on http://localhost:${PORT}`);
  console.log(`Try: GET /search?searchVal=Raffles%20Place`);
});
