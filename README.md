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

| Parameter        | Required | Default | Description                         |
| ---------------- | -------- | ------- | ----------------------------------- |
| `searchVal`      | Yes      |         | A postal code, address or building. |
| `returnGeom`     | No       | `Y`     | `Y` or `N`: include coordinates.    |
| `getAddrDetails` | No       | `N`     | `Y` or `N`: include address fields. |
| `pageNum`        | No       | `1`     | Page of results to return.          |

Responses:

- **200**: OneMap's search result, for example
  `{"found":1,"totalNumPages":1,"pageNum":1,"results":[...]}`, or `{}` when
  OneMap returns no usable result.
- **400**: `searchVal` is missing.
- **404**: any path other than `/search`.
- **502**: OneMap or its token endpoints returned an error. The body is
  `{"error": "<message>"}`.

### Caching

Only postal code lookups are cached: a `searchVal` of exactly six digits that
returns at least one result. Each combination of parameters is cached
separately, for one year, so changes such as a redeveloped housing estate are
eventually picked up. Empty results and errors are never cached.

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
```

Then start the server:

```sh
npm start
curl 'http://localhost:3000/search?searchVal=018956'
```

On Node, tokens and the cache are held in memory, so they reset when the server
restarts.

## Deploying to Cloudflare Workers

On Workers, tokens and the postal code cache live in a Workers KV namespace, so
they are shared across isolates.

The quickest way is the **Deploy to Cloudflare** button above. It copies this
repository into your GitHub account, creates the KV namespace, asks for your
OneMap credentials, and deploys the Worker.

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
> `ONEMAP_EMAIL` or `ONEMAP_PASSWORD`, set them in the Worker's settings in the
> Cloudflare dashboard.

To deploy from your own checkout instead:

1. Set the OneMap credentials as secrets:

   ```sh
   npx wrangler secret put ONEMAP_EMAIL
   npx wrangler secret put ONEMAP_PASSWORD
   ```

2. Deploy:

   ```sh
   npm run deploy:worker
   ```

   The first deploy creates the KV namespace and writes its id into
   `wrangler.jsonc`. Commit that change so later deploys reuse the namespace.

To run the Worker locally, copy `.dev.vars.example` to `.dev.vars`, fill in the
credentials, and run `npm run dev:worker`.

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
  index.ts             Node server: wires up config and in-memory stores
  handler.ts           /search routing, shared by Node and Workers
  api.ts               OneMap search client, with postal code caching
  auth.ts              OneMap token handling
  store.ts             Store interface and in-memory implementation
  cloudflare/
    worker.ts          Workers entry point
    kv-store.ts        Store backed by Workers KV
```

## License

[MIT](LICENSE)
