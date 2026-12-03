import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { callMcpTool, MCP_GATEWAY_URL } from "../api.ts";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const DEFAULT_GATEWAY_URL =
  "https://public-onemap-gateway-hoaiixjtvz.gateway.bedrock-agentcore.ap-southeast-1.amazonaws.com/mcp";

const originalFetch = globalThis.fetch;
let fetchCalls: FetchCall[] = [];

function mockFetch(respond: (call: FetchCall) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = { url: String(input), init: init ?? {} };
    fetchCalls.push(call);
    return respond(call);
  }) as typeof fetch;
}

function bodyOf(call: FetchCall): any {
  return JSON.parse(call.init.body as string);
}

// MCP_GATEWAY_URL is read once when api.ts is first loaded, so checking the
// env-var branches needs a fresh Node process per case.
function loadGatewayUrlInChild(env: Record<string, string | undefined>): string {
  const apiUrl = new URL("../api.ts", import.meta.url).href;
  const childEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete childEnv.MCP_GATEWAY_URL;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import(${JSON.stringify(apiUrl)}).then(m => process.stdout.write(m.MCP_GATEWAY_URL))`],
    { env: childEnv, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

beforeEach(() => {
  fetchCalls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("MCP_GATEWAY_URL defaults to the OneMap gateway when the env var is unset", () => {
  assert.equal(loadGatewayUrlInChild({ MCP_GATEWAY_URL: undefined }), DEFAULT_GATEWAY_URL);
});

test("MCP_GATEWAY_URL is taken from the environment when set", () => {
  assert.equal(
    loadGatewayUrlInChild({ MCP_GATEWAY_URL: "http://localhost:9999/mcp" }),
    "http://localhost:9999/mcp",
  );
});

test("MCP_GATEWAY_URL export matches the value the module was loaded with", () => {
  assert.equal(typeof MCP_GATEWAY_URL, "string");
  assert.match(MCP_GATEWAY_URL, /^https?:\/\//);
});

test("callMcpTool POSTs a JSON-RPC tools/call to the gateway with a bearer token", async () => {
  mockFetch(() => new Response("{}", { status: 200 }));

  await callMcpTool("token-abc", { searchVal: "Raffles Place" });

  assert.equal(fetchCalls.length, 1);
  const [call] = fetchCalls;
  assert.equal(call.url, MCP_GATEWAY_URL);
  assert.equal(call.init.method, "POST");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(headers["Accept"], "application/json");
  assert.equal(headers["Authorization"], "Bearer token-abc");
  const body = bodyOf(call);
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.method, "tools/call");
  assert.equal(body.params.name, "address___search");
  assert.deepEqual(body.params.arguments, { searchVal: "Raffles Place" });
});

test("callMcpTool forwards all optional search arguments when provided", async () => {
  mockFetch(() => new Response("{}", { status: 200 }));

  await callMcpTool("t", {
    searchVal: "119077",
    returnGeom: "N",
    getAddrDetails: "Y",
    pageNum: 3,
  });

  assert.deepEqual(bodyOf(fetchCalls[0]).params.arguments, {
    searchVal: "119077",
    returnGeom: "N",
    getAddrDetails: "Y",
    pageNum: 3,
  });
});

test("callMcpTool omits optional search arguments that are not provided", async () => {
  mockFetch(() => new Response("{}", { status: 200 }));

  await callMcpTool("t", { searchVal: "x" });

  const args = bodyOf(fetchCalls[0]).params.arguments;
  assert.deepEqual(Object.keys(args), ["searchVal"]);
});

test("callMcpTool increments the JSON-RPC id on every call", async () => {
  mockFetch(() => new Response("{}", { status: 200 }));

  await callMcpTool("t", { searchVal: "a" });
  await callMcpTool("t", { searchVal: "b" });
  await callMcpTool("t", { searchVal: "c" });

  const ids = fetchCalls.map((c) => bodyOf(c).id);
  assert.equal(ids.length, 3);
  assert.equal(ids[1], ids[0] + 1);
  assert.equal(ids[2], ids[1] + 1);
});

test("callMcpTool returns the fetch Response when the gateway responds OK", async () => {
  const upstream = new Response('{"result":{}}', { status: 200 });
  mockFetch(() => upstream);

  const res = await callMcpTool("t", { searchVal: "a" });

  assert.equal(res, upstream);
  assert.deepEqual(await res.json(), { result: {} });
});

test("callMcpTool throws with status and statusText when the gateway returns a non-OK status", async () => {
  mockFetch(() => new Response("nope", { status: 401, statusText: "Unauthorized" }));

  await assert.rejects(
    callMcpTool("bad-token", { searchVal: "a" }),
    { message: "MCP endpoint error: 401 Unauthorized" },
  );
});

test("callMcpTool throws on 5xx responses too", async () => {
  mockFetch(() => new Response("boom", { status: 503, statusText: "Service Unavailable" }));

  await assert.rejects(
    callMcpTool("t", { searchVal: "a" }),
    { message: "MCP endpoint error: 503 Service Unavailable" },
  );
});

test("callMcpTool propagates network errors from fetch", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed");
  });

  await assert.rejects(callMcpTool("t", { searchVal: "a" }), TypeError);
});
