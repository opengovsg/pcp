import { test } from "node:test";
import assert from "node:assert/strict";
import type { OneMapClient, SearchParams } from "../api.ts";
import { handleRequest } from "../handler.ts";

function fakeClient(searchAddress: (params: SearchParams) => Promise<string | undefined>) {
  const calls: SearchParams[] = [];
  const client: OneMapClient = {
    async searchAddress(params) {
      calls.push(params);
      return searchAddress(params);
    },
  };
  return { client, calls };
}

const ok = () => fakeClient(async () => '{"found":1,"results":[{}]}');

test("returns 404 JSON for paths other than /search", async () => {
  const { client, calls } = ok();
  const res = await handleRequest(new Request("http://w/other"), client);

  assert.equal(res.status, 404);
  assert.match(res.headers.get("Content-Type") ?? "", /application\/json/);
  assert.deepEqual(await res.json(), { error: "Not found" });
  assert.equal(calls.length, 0);
});

test("returns 400 when searchVal is missing or empty", async () => {
  for (const url of ["http://w/search", "http://w/search?searchVal="]) {
    const { client, calls } = ok();
    const res = await handleRequest(new Request(url), client);

    assert.equal(res.status, 400, url);
    assert.deepEqual(await res.json(), { error: "searchVal is required" });
    assert.equal(calls.length, 0);
  }
});

test("applies the same defaults as the Node server", async () => {
  const { client, calls } = ok();
  await handleRequest(new Request("http://w/search?searchVal=018956"), client);

  assert.deepEqual(calls, [{ searchVal: "018956", returnGeom: "Y", getAddrDetails: "N", pageNum: 1 }]);
});

test("forwards explicit query parameters", async () => {
  const { client, calls } = ok();
  await handleRequest(
    new Request("http://w/search?searchVal=Raffles%20Place&returnGeom=N&getAddrDetails=Y&pageNum=3"),
    client,
  );

  assert.deepEqual(calls, [{ searchVal: "Raffles Place", returnGeom: "N", getAddrDetails: "Y", pageNum: 3 }]);
});

test("returns the payload as JSON with status 200", async () => {
  const { client } = ok();
  const res = await handleRequest(new Request("http://w/search?searchVal=018956"), client);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal(await res.text(), '{"found":1,"results":[{}]}');
});

test("returns an empty JSON object when there is no usable result", async () => {
  const { client } = fakeClient(async () => undefined);
  const res = await handleRequest(new Request("http://w/search?searchVal=x"), client);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal(await res.text(), "{}");
});

test("returns 502 with the error message when the lookup fails", async () => {
  const { client } = fakeClient(async () => {
    throw new Error("MCP endpoint error: 503 Service Unavailable");
  });
  const res = await handleRequest(new Request("http://w/search?searchVal=x"), client);

  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "MCP endpoint error: 503 Service Unavailable" });
});

test("returns 502 for non-Error throws too", async () => {
  const { client } = fakeClient(async () => {
    throw "plain string";
  });
  const res = await handleRequest(new Request("http://w/search?searchVal=x"), client);

  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "plain string" });
});
