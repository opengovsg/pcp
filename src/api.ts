export const MCP_GATEWAY_URL = process.env.MCP_GATEWAY_URL ?? "https://public-onemap-gateway-hoaiixjtvz.gateway.bedrock-agentcore.ap-southeast-1.amazonaws.com/mcp"

interface SearchParams {
  searchVal: string;
  returnGeom?: "Y" | "N";
  getAddrDetails?: "Y" | "N";
  pageNum?: number;
}

let requestId = 0;

export async function callMcpTool(accessToken: string, params: SearchParams): Promise<Response> {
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
