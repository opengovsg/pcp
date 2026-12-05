# PCP

A proxy for OneMap postal code lookups (and other search queries).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/opengovsg/pcp)

PCP exposes a single `GET /search` endpoint that forwards address searches to
[OneMap](https://www.onemap.gov.sg/) through its MCP gateway. It handles OneMap
authentication for you, and caches postal code lookups so repeat requests skip
OneMap entirely.

It runs as a Node.js server, or on Cloudflare Workers with Workers KV.

## Usage

```
GET /search?searchVal=018956
```

| Parameter        | Required | Default | Description                          |
| ---------------- | -------- | ------- | ------------------------------------ |
| `searchVal`      | Yes      |         | A postal code, address or building.  |
| `returnGeom`     | No       | `Y`     | `Y` or `N`: include coordinates.     |
| `getAddrDetails` | No       | `N`     | `Y` or `N`: include address fields.  |
| `pageNum`        | No       | `1`     | Page of results to return.           |
| `f`              | No       | `json`  | Response format: `json` or `jsonfg`. |

Responses:

- **200**: OneMap's search result, for example
  `{"found":1,"totalNumPages":1,"pageNum":1,"results":[...]}`, or `{}` when
  OneMap returns no usable result.
- **400**: `searchVal` is missing.
- **404**: any path other than `/search`.
- **400**: `f` is not a supported format.
- **422**: on Node, `f=jsonfg` when `PUBLIC_URL` is not set. See
  [Public URL](#public-url).
- **429**: OneMap is throttling requests, and still was after PCP retried
  (up to three attempts in all, with jittered backoff). The response has a
  `Retry-After: 1` header and the body
  `{"error": "OneMap is rate limiting requests"}`. Nothing is cached. Callers
  should back off and try again, and keep their request rate down.
  On Cloudflare Workers, a caller that sends too many requests gets a 429 of
  its own, with `Retry-After: 10` and the body
  `{"error": "Too many requests"}`.
- **502**: OneMap or its token endpoints returned an error. The body is
  `{"error": "<message>"}`.

### JSON-FG

`f=jsonfg` returns the results as a [JSON-FG](https://docs.ogc.org/is/21-045r1/21-045r1.html)
1.0.0 `FeatureCollection`, which GIS tools such as QGIS and GDAL can load
directly from the URL. It is served as `application/geo+json`, and plain
GeoJSON readers can use it too.

```
GET /search?searchVal=018956&f=jsonfg
```

```json
{
  "type": "FeatureCollection",
  "conformsTo": ["http://www.opengis.net/spec/json-fg-1/1.0/conf/core"],
  "coordRefSys": "http://www.opengis.net/def/crs/EPSG/0/3414",
  "numberMatched": 1,
  "numberReturned": 1,
  "links": [
    { "rel": "profile", "href": "http://www.opengis.net/def/profile/OGC/0/jsonfg-plus" },
    { "rel": "self", "href": "…", "type": "application/geo+json" }
  ],
  "features": [
    {
      "type": "Feature",
      "geometry": { "type": "Point", "coordinates": [103.8584053916593, 1.282397137717063] },
      "place": { "type": "Point", "coordinates": [29426.49351353012, 30791.95647611376] },
      "properties": { "SEARCHVAL": "SANDS EXPO AND CONVENTION CENTRE", "…": "…" }
    }
  ]
}
```

- `geometry` is WGS 84, as `[longitude, latitude]`.
- `place` is SVY21 (EPSG:3414), in that CRS's official axis order:
  `[northing, easting]`, which is OneMap's `[Y, X]`. Some tools assume easting
  first, so check yours.
- `properties` is OneMap's result, unchanged.
- `numberMatched`, `numberReturned` and the `prev`/`next` links follow
  OGC API – Features.
- `returnGeom` is ignored: coordinates are always requested.
- A search with no usable result returns an empty `FeatureCollection`.

### Caching

Only postal code lookups are cached: a `searchVal` of exactly six digits that
returns at least one result. Each combination of parameters is cached
separately, for one year, so changes such as a redeveloped housing estate are
eventually picked up. Empty results and errors are never cached.

### Rate limits

If you send lookups too fast, PCP answers **429 Too Many Requests**. Wait for
the number of seconds in the `Retry-After` header, then try again.

PCP caches postal code lookups. Every other lookup goes to OneMap, which
may limit the request rate. PCP will retry a few times before it gives up.

- **Running locally:** PCP itself doesn't limit how fast you send requests.
  Take extra care (especially when deploying this to production) to ensure that
  some rate limiting or access control is in place, to prevent your OneMap
  account being flagged for abuse.

- **On Cloudflare Workers:** anyone with your URL can send requests, and each
  uncached lookup uses your credentials and your allowance. So the Worker
  limits each IP address to 200 `/search` requests every 10 seconds, then
  answers 429 with `Retry-After: 10`. To change this, edit `ratelimits` in
  `wrangler.jsonc`. The count is approximate, so it guards against abuse and
  isn't an exact quota.

## Running locally

You need a current Node.js LTS release. PCP runs its TypeScript directly with
Node's built-in type stripping, so there is no build step for development.

Dependencies install from OGP's Chainguard registry, so npm must be
authenticated to `libraries.cgr.dev` first.

```sh
npm install
```

Create `.env.local` with your OneMap credentials:

```sh
ONEMAP_EMAIL=you@example.com
ONEMAP_PASSWORD=...
# Optional:
# PORT=3000
# MCP_GATEWAY_URL=https://...
# Needed for f=jsonfg. See "Public URL" below.
# PUBLIC_URL=https://pcp.example.com
```

Then start the server:

```sh
npm start
curl 'http://localhost:3000/search?searchVal=018956'
```

On Node, tokens and the cache are held in memory, so they reset when the server
restarts.

### Public URL

JSON-FG responses (`f=jsonfg`) contain absolute `self`, `prev` and `next`
links, so the server needs to know the address clients reach it on. The Node
server takes this from `PUBLIC_URL` only. It never uses the request's `Host`
header, so a client cannot change the links or break the request with a
malformed `Host`.

- **`PUBLIC_URL` set:** it must be a bare `http` or `https` origin, such as
  `https://pcp.example.com` or `http://localhost:3000`. A trailing slash is
  fine. A path, query, fragment or credentials is not, and neither is a value
  without a scheme. If the value is invalid, the server refuses to start and
  says why.
- **`PUBLIC_URL` not set:** `f=json` (the default) works as usual. A
  `/search` request with `f=jsonfg` gets a **422** with
  `{"error": "This server does not have PUBLIC_URL configured, ..."}`, because
  its links cannot be built.

The Worker does not need `PUBLIC_URL`: Cloudflare supplies the request URL.

The Node server also answers **400** `{"error": "Bad request"}` to a request
target that is not a path, such as `//host/...`, `http://host/...` or `*`, and
a generic **500** `{"error": "Internal server error"}` if anything unexpected
fails.

## Deploying to Cloudflare Workers

On Workers, tokens and the postal code cache live in a Workers KV namespace, so
they are shared across isolates.

Tokens are encrypted in KV with AES-256-GCM, because anyone with access to the
namespace can read KV values back, which is not true of Worker secrets. The key
is the `TOKEN_ENCRYPTION_KEY` secret: 32 random bytes, base64-encoded. To make
one:

```sh
openssl rand -base64 32
```

The Worker fails closed: without a valid key, every request returns 500 and
OneMap is never called. To rotate the key, set a new one. Tokens encrypted with
the old key are treated as missing and replaced with new ones. The postal code
cache is public data, so it is not encrypted.

The quickest way is the **Deploy to Cloudflare** button above. It copies this
repository into your GitHub account, creates the KV namespace, asks for your
OneMap credentials and encryption key, and deploys the Worker.

> [!NOTE]
> The first build from the button fails. `package-lock.json` points at OGP's
> private npm registry, which Cloudflare cannot download from. To fix it,
> regenerate the lockfile against the public npm registry in your copy of the
> repository, then push. Workers Builds reruns on the push:
>
> ```sh
> rm package-lock.json
> npm install --package-lock-only
> git commit -am 'chore: regenerate lockfile against the public npm registry'
> git push
> ```
>
> Editing the registry URLs in the lockfile is not enough, because the package
> hashes differ between registries. If the rerun reports a missing
> `ONEMAP_EMAIL`, `ONEMAP_PASSWORD` or `TOKEN_ENCRYPTION_KEY`, set them in the
> Worker's settings in the Cloudflare dashboard.

To deploy from your own checkout instead:

1. Set the OneMap credentials and encryption key as secrets:

   ```sh
   npx wrangler secret put ONEMAP_EMAIL
   npx wrangler secret put ONEMAP_PASSWORD
   openssl rand -base64 32 | npx wrangler secret put TOKEN_ENCRYPTION_KEY
   ```

2. Deploy:

   ```sh
   npm run deploy:worker
   ```

   The first deploy creates the KV namespace and writes its id into
   `wrangler.jsonc`. Commit that change so later deploys reuse the namespace.

### Token renewal

A Cron Trigger (`triggers.crons` in `wrangler.jsonc`) renews the OneMap refresh
token in KV every Monday at 03:00 Singapore time (Sunday 19:00 UTC). The token lasts 30 days, so a failed run
leaves several more tries before it expires, and a failure shows up in the
Cloudflare dashboard. Requests then find a fresh refresh token already stored.

The access token, which lasts a day, is not renewed by the cron. Requests renew
it, using the stored refresh token. That is safe even when many isolates do so
at once: the access endpoint took 60 requests per second and a burst of 50
without errors when tested. The refresh endpoint is the fragile one. From about
2.5 requests per second it answered some requests with a 500
`Incorrect username or password`, despite valid credentials. That endpoint is
the one to keep requests away from.

Until the first run (up to a week after the first deploy), the first requests
fetch the refresh token themselves. To avoid that, trigger the schedule once by hand from
the dashboard, or locally with `npx wrangler dev --test-scheduled` and
`curl 'http://localhost:8787/__scheduled'`.

If the refresh token is missing anyway, for example because KV lost it, requests
fetch a new one, and are exposed to a herd until the next Monday run. Token
calls that fail with a 5xx or 429 are retried up to twice more, with
exponential backoff and jitter, which softens that.

**Why not a Durable Object?** A Durable Object could serialise token renewal
through one global instance, which is the only fully consistent fix. We chose
not to use one: every token read would then travel to that one location, trading
latency on every cold path for a problem that, with the cron, can only occur
when KV has lost the refresh token. We also do not cache tokens in module-level
variables beyond the existing per-isolate sharing of one in-flight renewal,
because how long isolates (and their equivalents on other platforms, such as
AWS Lambda) keep global state is not something to depend on. If a spike
during an unplanned token loss turns out to be a real problem, a Durable Object
is the upgrade to make.

To run the Worker locally, copy `.dev.vars.example` to `.dev.vars`, fill in the
credentials and an encryption key, and run `npm run dev:worker`.

## Development

| Command                 | What it does                                        |
| ----------------------- | --------------------------------------------------- |
| `npm test`              | Runs all tests (`src/**/__tests__/**/*.test.ts`).   |
| `npm run typecheck`     | Type-checks everything, including tests and Worker. |
| `npm run lint`          | Lints with oxlint.                                  |
| `npm run format`        | Formats with oxfmt (single quotes, no semicolons).  |
| `npm run format:check`  | Checks formatting without writing.                  |
| `npm run build`         | Compiles the Node server to `dist/`.                |
| `npm run dev`           | Starts the Node server with the inspector attached. |
| `npm run dev:worker`    | Runs the Worker locally with wrangler.              |
| `npm run deploy:worker` | Deploys the Worker.                                 |

CI runs format check, lint, type check, tests and a Worker bundle on every pull
request.

### Layout

```
src/
  index.ts               Node server: wires up config and in-memory stores
  handler/
    index.ts             /search routing, shared by Node and Workers
    json-fg.ts           Converts OneMap results to JSON-FG
  onemap/
    api.ts               OneMap search client, with postal code caching
    auth.ts              OneMap token handling
    retry.ts             Retry with jittered backoff, for both of the above
  store/
    index.ts             Store interface and in-memory implementation
    encrypted.ts         Store wrapper that encrypts values at rest
  node/
    listener.ts          Adapts node:http requests to handler/
  cloudflare/
    worker.ts            Workers entry point
    kv-store.ts          Store backed by Workers KV
```

Tests sit in a `__tests__` directory next to the code they test.

```

## License

[MIT](LICENSE)
```
