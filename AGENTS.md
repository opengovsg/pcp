# AGENTS.md

Guidance for AI coding agents working on PCP, a proxy for OneMap postal code
lookups (and other search queries). See README.md for what it does and how to
run it.

## Before you finish

Run all of these and make sure they pass:

```sh
npm run format:check   # or `npm run format` to fix
npm run lint
npm run typecheck
npm test
```

If you touch `src/cloudflare/` or `wrangler.jsonc`, also check that the Worker
still bundles: `npx wrangler deploy --dry-run --outdir <scratch dir>`. Never run
`wrangler deploy` without `--dry-run` unless asked.

## Code style

- Single quotes, no semicolons. oxfmt enforces this, so run `npm run format`
  rather than formatting by hand.
- Relative imports include the `.ts` extension (`import { x } from './api.ts'`),
  and a directory is imported through its `index.ts`
  (`import { x } from '../store/index.ts'`). Node runs the TypeScript source
  directly, and `tsc` rewrites the extensions on build.
- Tests use `node:test` and `node:assert/strict`, and live in a `__tests__`
  directory next to the code they test. Shared test helpers go in
  `__tests__/helpers/`, not in `*.test.ts` files.
- Keep coverage of `src/` (apart from `index.ts`) at 100% lines and branches.
  To check:

  ```sh
  node --test --experimental-test-coverage \
    --test-coverage-include='src/**/*.ts' \
    --test-coverage-exclude='src/index.ts' \
    --test-coverage-exclude='src/**/__tests__/**' \
    'src/**/__tests__/**/*.test.ts'
  ```

## Architecture rules

- **Keep the core runtime-agnostic.** Everything in `src/` except `node/`,
  `cloudflare/` and `index.ts` (that is, `handler/`, `onemap/` and `store/`)
  must run on both Node and Cloudflare Workers. Do not use `process.env` or
  `node:` modules in them. Pass configuration and dependencies
  in through factory arguments. Only entry points (`index.ts`,
  `cloudflare/worker.ts`) read the environment.
- **State goes through `Store`.** Anything that must survive between requests
  (tokens, cache entries) uses the async `Store` interface. Values must be
  JSON-serialisable. Use `setBestEffort()` for cache-style writes, so a failed
  write never fails a request.
- **A `Store` never returns an entry past its TTL.** Callers rely on this
  instead of checking expiry themselves. Any new implementation must check
  expiry on read rather than trust the backend, as `kv-store.ts` does with KV
  metadata. Most backends expire entries lazily or serve cached copies.
- **Tokens are encrypted at rest in any shared store.** On Workers, the token
  store is wrapped in `createEncryptedStore()`, and the Worker fails closed if
  `TOKEN_ENCRYPTION_KEY` is missing or invalid. Never add a plaintext fallback.
  The postal code cache is public data and stays unencrypted.
- **Default `fetch` must stay wrapped:** `(...args) => globalThis.fetch(...args)`.
  Workers throws "Illegal invocation" if `fetch` is called detached.
- **Platform code lives in its own directory.** Cloudflare-specific code goes in
  `src/cloudflare/`, which the Node build (`tsconfig.build.json`) excludes.
  Node-specific code other than the entry point goes in `src/node/`. Follow the
  same pattern for any new platform.

## Repository rules

- Commit messages follow Conventional Commits, for example
  `feat(api): ...`, `fix(auth): ...`, `chore: ...`.
- Never commit secrets or local config: `.npmrc`, `.env.local`, `.dev.vars`.
  All are gitignored.
- npm installs from OGP's Chainguard registry (`libraries.cgr.dev`). If an
  install fails with E401, the local credentials have expired. Ask the user to
  re-authenticate rather than switching registries.
- Do not reformat `.github/workflows/codeql.yml`. It is the standard OGP
  CodeQL template.
