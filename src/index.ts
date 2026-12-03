// proxy.ts
import http from "node:http";
import { URL } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createOneMapClient } from "./api.ts";
import { createTokenProvider, type TokenState } from "./auth.ts";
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
    const jsonTextResponse = await oneMap.searchAddress({
      searchVal,
      returnGeom: (url.searchParams.get("returnGeom") as "Y" | "N") ?? "Y",
      getAddrDetails: (url.searchParams.get("getAddrDetails") as "Y" | "N") ?? "N",
      pageNum: url.searchParams.get("pageNum")
        ? Number(url.searchParams.get("pageNum"))
        : 1,
    });

    if (jsonTextResponse !== undefined) {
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
