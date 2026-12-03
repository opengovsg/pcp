import type { OneMapClient } from "./api.ts";

/**
 * Handles a /search request using web-standard Request and Response, so the
 * same routing serves the Node server (index.ts) and fetch-style runtimes.
 */
export async function handleRequest(request: Request, oneMap: OneMapClient): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname !== "/search") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const searchVal = url.searchParams.get("searchVal");
  if (!searchVal) {
    return Response.json({ error: "searchVal is required" }, { status: 400 });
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

    return new Response(jsonTextResponse ?? JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 502 });
  }
}
