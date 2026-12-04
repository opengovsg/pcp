// proxy.ts
import http from 'node:http'
import { createOneMapClient } from './api.ts'
import { createTokenProvider } from './auth.ts'
import { handleRequest } from './handler.ts'
import { createRequestListener } from './node.ts'
import { createMemoryStore } from './store.ts'

const PORT = Number(process.env.PORT) || 3000

const { retrieveAccessToken } = createTokenProvider({
  store: createMemoryStore<string>(),
  credentials: {
    email: process.env.ONEMAP_EMAIL,
    password: process.env.ONEMAP_PASSWORD,
  },
})

const oneMap = createOneMapClient({
  getAccessToken: retrieveAccessToken,
  cache: createMemoryStore<string>(),
  gatewayUrl: process.env.MCP_GATEWAY_URL,
})

// The origin in absolute links (JSON-FG paging). Never taken from the request.
const origin = new URL(process.env.PUBLIC_URL || `http://localhost:${PORT}`).origin

const server = http.createServer(
  createRequestListener((request) => handleRequest(request, oneMap), origin),
)

server.listen(PORT, () => {
  console.log(`Proxy listening on http://localhost:${PORT}`)
  console.log(`Try: GET /search?searchVal=Raffles%20Place`)
})
