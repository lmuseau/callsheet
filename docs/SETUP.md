# Setup

Everything Callsheet needs to run, service by service. All five have free tiers that cover
development; the project is designed to cost $0/mo.

Fill values into `apps/server/.env` (copy it from `.env.example`), then run:

```bash
pnpm verify:env
```

That script checks each service and prints pass/fail. It never prints your credentials.

---

## 0. Local prerequisites

Node 20+, pnpm 9+, Docker.

```bash
pnpm install
```

```bash
docker compose up -d
```

Local Postgres and Redis are enough to run and test everything except the R2 upload path. You can
work through this document in any order — `verify:env` reports each service independently.

---

## 1. Secrets

Two values you generate yourself. Run this twice and paste the results into `ENCRYPTION_KEY` and
`SESSION_SECRET`:

```bash
openssl rand -hex 32
```

`ENCRYPTION_KEY` must be exactly 64 hex characters — it is the AES-256 key protecting every stored
OAuth token.

> **Rotating `ENCRYPTION_KEY` makes every stored token undecryptable** and forces all users to
> reconnect their accounts. The `v1.` prefix on stored ciphertext exists so a future rotation can be
> staged rather than forced, but that migration does not exist yet. Back this value up.

**Done when:** `verify:env` reports the encryption key as valid.

---

## 2. Cloudflare R2 — video storage

Fills: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
`R2_PUBLIC_BASE_URL`

1. Sign in to the Cloudflare dashboard and open **R2**. Enable it if prompted — the free tier needs
   a card on file but bills nothing under 10GB storage and has **zero egress fees**, which is the
   reason this project uses R2 rather than S3.
2. **Create bucket** → name it `callsheet-media` (or match `R2_BUCKET`).
3. From **R2 → Overview**, copy the **Account ID** on the right-hand side → `R2_ACCOUNT_ID`.
4. **Manage R2 API Tokens** → **Create API token**:
   - Permission: **Object Read & Write**
   - Scope it to the single bucket rather than all buckets.
   - On the confirmation screen copy the **Access Key ID** → `R2_ACCESS_KEY_ID` and the
     **Secret Access Key** → `R2_SECRET_ACCESS_KEY`. **The secret is shown once.**

### Custom domain — required for TikTok

TikTok's `PULL_FROM_URL` publishing verifies the **domain** serving the video, and
`<account>.r2.cloudflarestorage.com` belongs to Cloudflare — you cannot verify it as yours. So
TikTok publishing needs media served from a domain you control.

In **R2 → your bucket → Settings → Public access → Custom domain**, connect a subdomain you own
(e.g. `media.yourdomain.com`), then set `R2_PUBLIC_BASE_URL=https://media.yourdomain.com`.

Instagram and Facebook accept ordinary presigned URLs, so this is TikTok-only. Leave
`R2_PUBLIC_BASE_URL` blank if you are not publishing to TikTok yet.

**Done when:** `verify:env` passes the R2 round trip — it presigns an upload, PUTs about 1KB,
reads it back, and deletes it.

---

## 3. Neon — PostgreSQL

Fills: `DATABASE_URL`

1. Create a project at neon.tech.
2. **Connection Details** → select the **Pooled connection** string. It contains `-pooler` in the
   hostname.
3. Ensure it ends with `?sslmode=require`.

> Use the pooled string, not the direct one. Neon's free tier has a low connection ceiling, and
> Callsheet runs two processes (API and worker) against it. The direct string exhausts that cap
> under any real concurrency.

Apply the schema:

```bash
pnpm db:migrate
```

To keep using local Docker Postgres instead, use the commented local URL in `.env.example`.

**Done when:** `verify:env` reports the database reachable with all migrations applied.

---

## 4. Upstash — Redis

Fills: `REDIS_URL`

1. Create a Redis database at upstash.com.
2. Copy the **`rediss://` connection URL** from the console.

> Take the Redis-protocol URL, **not** the REST URL. BullMQ needs blocking commands (`BRPOPLPUSH`),
> which the REST API does not provide. The URL starts `rediss://` — two `s`, meaning TLS.

**Done when:** `verify:env` reports Redis reachable and TLS in use.

---

## 5. Meta — Instagram Reels and Facebook Reels

Fills: `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI`, `META_GRAPH_VERSION`

One Meta app covers both networks.

1. At developers.facebook.com → **My Apps** → **Create App** → use case **Other** → type
   **Business**.
2. **App Settings → Basic**: copy **App ID** → `META_APP_ID` and **App Secret** → `META_APP_SECRET`.
3. Add the **Facebook Login** product. Under its settings, add to **Valid OAuth Redirect URIs**:
   `http://localhost:4000/api/auth/meta/callback` (development), plus your production URL later.
4. Set `META_GRAPH_VERSION` to the current version — **`v25.0`** at time of writing. Pin it
   explicitly; Meta deprecates versions on a schedule and an unpinned client breaks without a deploy.

### Requirements that gate publishing

- Instagram must be a **Business or Creator** account, linked to a Facebook Page.
- Publishing needs these permissions, all of which require **App Review**:
  `pages_manage_posts`, `pages_read_engagement`, `pages_show_list`, `instagram_content_publish`
- Before review, only users with a **role on the app** (admin, developer, tester) can authorise it.
  That is enough to test the full flow with your own account.

> Meta does **not** support PKCE on this flow, and has **no `refresh_token` grant**. Long-lived
> user tokens (~60 days) are re-exchanged via `grant_type=fb_exchange_token`; long-lived **Page**
> tokens do not expire at all. Callsheet's refresh job handles this correctly — worth knowing so the
> absence of a refresh token does not look like a bug.

**Done when:** `verify:env` reports the Meta config well-formed. Full verification requires App
Review.

---

## 6. TikTok — Content Posting API

> **Deferred.** Callsheet does not publish to TikTok yet. `PULL_FROM_URL` requires a verified media
> domain, and `*.r2.cloudflarestorage.com` belongs to Cloudflare — so TikTok needs an R2 custom
> domain, which means owning a domain (~$10/year). The dispatcher is stubbed and returns a clear
> error. Everything below applies when you enable it.

Fills: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_REDIRECT_URI`

1. At developers.tiktok.com → **Manage apps** → create an app.
2. Copy **Client key** → `TIKTOK_CLIENT_KEY` and **Client secret** → `TIKTOK_CLIENT_SECRET`.
   (TikTok says "client key", not "client ID".)
3. Add the **Content Posting API** product and request the `video.publish` scope.
4. Register a redirect URI.

> **TikTok rejects `http://localhost`.** Redirect URIs must be `https`. For local development use a
> tunnel such as `ngrok http 4000` and register the resulting HTTPS URL, then set
> `TIKTOK_REDIRECT_URI` to match it exactly — TikTok compares the string literally.

5. Under **URL properties**, verify the domain in `R2_PUBLIC_BASE_URL` (section 2). Publishing via
   `PULL_FROM_URL` fails without it.

### Requirements that gate publishing

- Until your app passes **audit**, posts can only go to the creator's own **private drafts**. This
  is TikTok's rule, not a bug in Callsheet.
- Access tokens live **24 hours**; refresh tokens live 365 days and **rotate on every refresh**.
  Callsheet's hourly refresh job handles rotation — if it stops running for a day, connected TikTok
  accounts go stale and need reconnecting.

**Done when:** `verify:env` reports the TikTok config well-formed and the redirect URI is HTTPS.

---

## Verifying

```bash
pnpm verify:env
```

Reports each service independently and exits non-zero on failure, so it also works as a pre-deploy
gate. It prints hostnames, bucket names, and server versions — never keys, tokens, or presigned
URLs.

Then run the app:

```bash
pnpm dev
```

```bash
pnpm dev:worker
```

## Security notes

- `.env` is gitignored. Only `.env.example` is committed. Keep it that way.
- Use **separate credentials per environment**. A leaked development key should never reach
  production data.
- `ENCRYPTION_KEY` is the one value with no recovery path — losing it means every connected account
  must be reconnected.
