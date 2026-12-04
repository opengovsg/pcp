// proxy.ts
import http from 'node:http'
import { createOneMapClient } from './onemap/api.ts'
import { createTokenProvider } from './onemap/auth.ts'
import { handleRequest } from './handler/index.ts'
import { createRequestListener, parsePublicUrl } from './node/listener.ts'
import { createMemoryStore } from './store/index.ts'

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
// Throws, so the server does not start, if PUBLIC_URL is set but invalid.
const origin = parsePublicUrl(process.env.PUBLIC_URL)

const server = http.createServer(
  createRequestListener((request) => handleRequest(request, oneMap), origin),
)

server.listen(PORT, () => {
  console.log(`Proxy listening on http://localhost:${PORT}`)
  console.log(`Try: GET /search?searchVal=Raffles%20Place`)
})
