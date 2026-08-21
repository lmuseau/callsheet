# Callsheet

[![CI](https://github.com/lmuseau/callsheet/actions/workflows/ci.yml/badge.svg)](https://github.com/lmuseau/callsheet/actions/workflows/ci.yml)

Multi-platform short-form video scheduler for **TikTok**, **Instagram Reels**, and **Facebook Reels**.

Modular monolith on a $0/mo stack: Next.js (App Router), Node/Express, Neon PostgreSQL,
Upstash Redis, BullMQ, Cloudflare R2, Docker.

> **Phase 3.** Meta OAuth, proactive token refresh, and Instagram/Facebook Reels publishing are
> built. TikTok is deferred — it needs a verified media domain. The Meta drivers are written
> against published contracts and tested with mocked HTTP; they are **unverified against the live
> API** until the app passes App Review.

## Architecture

Video bytes never pass through the API server. The browser requests a presigned URL, uploads
straight to R2, and hands back only an object key. On a free tier that is not an optimisation —
a 500MB upload through a 512MB dyno is a crash, and R2's zero egress fee is what keeps the bill
at zero.

```
Browser ──1. POST /api/uploads/presign──▶ API (Express)
   │                                        │
   │◀─────── presigned PUT URL ─────────────┘
   │
   └──2. PUT video bytes ────────────▶ Cloudflare R2
                                            ▲
API ──3. schedulePost() ──▶ Redis ──▶ Worker ┘
                          (BullMQ)     │
                                       ├─ validate  (HeadObject)
                                       ├─ transcode (Phase 1: pass-through)
                                       └─ dispatch  (decrypt token → platform stub)
```

Two processes, deliberately: an API redeploy must not kill a publish that is mid-flight.

## Quickstart

```bash
pnpm install
```

```bash
docker compose up -d
```

```bash
cp apps/server/.env.example apps/server/.env
```

Generate the encryption key and paste it into `apps/server/.env`:

```bash
openssl rand -hex 32
```

Fill in the values — **[docs/SETUP.md](docs/SETUP.md) walks through every service** — then check
your configuration:

```bash
pnpm verify:env
```

It reports each service independently and prints no secrets. Then run the two processes in
separate shells:

```bash
pnpm dev
```

```bash
pnpm dev:worker
```

Check it came up:

```bash
curl -s localhost:4000/readyz
```

## Scripts

| Command | Purpose |
| --- | --- |
| `pnpm dev` | API server, watch mode |
| `pnpm dev:worker` | Job worker, watch mode |
| `pnpm typecheck` | `tsc --noEmit` across the workspace |
| `pnpm lint` | ESLint with type-aware rules |
| `pnpm test` | Vitest |
| `pnpm build` | Compile to `dist/` (tests excluded) |
| `pnpm db:up` / `db:down` | Start / stop local Postgres + Redis |
| `pnpm db:generate` | Generate a migration from the schema |
| `pnpm db:migrate` | Apply pending migrations |
| `pnpm db:studio` | Browse the database in Drizzle Studio |
| `pnpm verify:env` | Check every external service is reachable and configured |
| `pnpm db:reset` | Destroy volumes and recreate |

## Layout

```
apps/server/src/
  config/env.ts          Zod-validated environment; fails fast at boot
  db/schema.ts           Drizzle schema — five tables, enums, constraints
  db/index.ts            Connection; picks the driver from the URL
  db/seed.ts             Development-only user seed
  utils/crypto.ts        AES-256-GCM token encryption at rest
  utils/errors.ts        Error taxonomy — drives HTTP status and retry policy
  utils/logger.ts        Pino, with secret redaction
  services/storage.ts    Cloudflare R2 presigning and object metadata
  services/accountRepository.ts   OAuth tokens, encrypted at rest
  services/deliveryRepository.ts  Per-platform delivery bookkeeping
  services/dispatchers/  Instagram + Facebook drivers, shared HTTP classification
  services/oauth/        Meta OAuth client (code exchange, long-lived tokens)
  routes/auth/           /api/auth/meta/{connect,callback}
  jobs/tokenRefreshJob.ts  Daily credential renewal
  jobs/postQueue.ts      BullMQ queue, worker, and publish pipeline
  jobs/steps/            validate → transcode → dispatch
  index.ts               API entrypoint
  worker.ts              Worker entrypoint
```

## Things that will bite you

Each of these cost real debugging time and is commented at the relevant line.

- **R2 presigning and SDK checksums.** Since v3.729 the AWS SDK computes a CRC32 on every request,
  which signs headers a browser `PUT` never sends. Without
  `requestChecksumCalculation: "WHEN_REQUIRED"` on the S3 client, every upload fails with
  `403 SignatureDoesNotMatch` — and only in the browser, never in the server logs.
- **`ContentType` on the command is not enough.** The presigner drops it from the signature unless
  you also pass `signableHeaders`. Without that, the URL accepts any content type.
- **BullMQ v6.** `ioredis` is an optional peer dependency and must be installed explicitly.
  `Queue#client` and `Worker#blockingClient` are gone (use `getBackend()`), and legacy repeatable
  jobs were removed. Workers require `maxRetriesPerRequest: null`.
- **`enableOfflineQueue: false` on the producer** means a command issued before the socket is up
  throws rather than buffering. The readiness probe waits for `ready` first.
- **TypeScript is pinned to 5.9.3**, not the newer 7.x. TS 7.0 ships no public compiler API until
  7.1, and `typescript-eslint` declares `typescript >=4.8.4 <6.1.0` — 7.x would disable type-aware
  linting entirely. Revisit after 7.1.
- **`@neondatabase/serverless` cannot reach a local Postgres.** It talks to Neon's proxy, not the
  wire protocol over TCP, so `db/index.ts` picks `node-postgres` for non-Neon URLs. Neon uses the
  WebSocket driver rather than `neon-http`, which cannot do multi-statement transactions.
- **Token AAD is bound to the business key**, not the row uuid. `saveSocialAccount` upserts, so a
  reconnect keeps the original id — a uuid-based AAD would stop decrypting after the first
  reconnect.
- **Integration tests use one database per Vitest worker.** Vitest runs test files in parallel;
  sharing a database means one file's truncation deletes rows another is asserting on.
- **Meta has no PKCE and no `refresh_token` grant.** Long-lived tokens are re-exchanged via
  `grant_type=fb_exchange_token`; Page tokens never expire. The refresh job renews the *user* token
  stored alongside the Page token — losing it means losing the ability to re-derive a Page token.
- **Node 20 vs 22.** The AWS SDK warns that releases after January 2027 will require Node ≥ 22.
  Fine today; plan the bump.

## Phase 3

- **Authentication** — `/api/auth/meta/*` and the presign route are development-only until real
  sessions exist
- TikTok publishing — needs a verified media domain
- Real ffmpeg transcoding (`fluent-ffmpeg` + `ffmpeg-static`)
- Platform dispatchers — see the per-platform notes in `jobs/steps/dispatch.ts`
- **Authentication on `POST /api/uploads/presign`.** It currently hardcodes a dev user, and
  `userId` scopes the object key. This must not ship as-is.
- `apps/web` — Next.js App Router frontend

## License

MIT — see [LICENSE](LICENSE).
