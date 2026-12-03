// proxy.ts
import http from "node:http";
import { createOneMapClient } from "./api.ts";
import { createTokenProvider, type TokenState } from "./auth.ts";
import { handleRequest } from "./handler.ts";
import { createMemoryStore } from "./store.ts";

const PORT = Number(process.env.PORT) || 3000;

const { retrieveAccessToken } = createTokenProvider({
  store: createMemoryStore<TokenState>(),
  credentials: {
    email: process.env.ONEMAP_EMAIL,
    password: process.env.ONEMAP_PASSWORD,
  },
});

const oneMap = createOneMapClient({
  getAccessToken: retrieveAccessToken,
  cache: createMemoryStore<string>(),
  gatewayUrl: process.env.MCP_GATEWAY_URL,
});

// Adapts node:http to the web-standard handler shared with other runtimes.
const server = http.createServer(async (req, res) => {
  const request = new Request(new URL(req.url ?? "/", `http://${req.headers.host}`));
  const response = await handleRequest(request, oneMap);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});

server.listen(PORT, () => {
  console.log(`Proxy listening on http://localhost:${PORT}`);
  console.log(`Try: GET /search?searchVal=Raffles%20Place`);
});
