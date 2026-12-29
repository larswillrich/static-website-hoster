# HostMyPage

**Drop a file. Get a link. Instantly.**

HostMyPage is a small, self-hostable service for static websites. Drag an HTML file or a ZIP archive onto the page and get a shareable link within seconds. There is no signup and no configuration. Uploads are paid per use with prepaid credit codes via Stripe Checkout, and the whole thing runs as a single Docker container.

## Features

- **Instant hosting.** Upload a file and the site is live under its own link right away
- **Drag and drop.** Drop an `.html`, `.htm` or `.zip` file onto the landing page
- **Multi-file sites.** ZIP archives are extracted; a ZIP with one wrapping folder is flattened automatically
- **Pay per upload.** 100 uploads for €0.59 via Stripe Checkout. Buyers get a credit code and need no account
- **Change sites later.** Every upload returns a private manage link that only the uploader has. It replaces the content under the same URL, free of charge and without changing the expiry date, or deletes the site after a confirmation click
- **MCP server.** AI assistants such as Claude Code can publish, change, list and delete sites with a credit code (see [MCP server](#mcp-server))
- **Abuse reporting.** Visitors can report a hosted site; reports are stored for review
- **Content scanning.** Uploads are checked for blocked file types and common phishing and miner patterns, and rejected content is remembered by hash
- **Auto-expiry.** Sites are removed after 30 days by default (configurable)
- **Own origin for uploaded sites.** With `SITES_HOST`, hosted sites run on a separate domain, away from the credit codes and the API
- **Multilingual landing page.** English, German, Spanish, French, Russian and Chinese, translated on the server for search engines, with language subdomains, `hreflang` tags and a sitemap
- **Privacy-friendly analytics.** Daily event logs without cookies, with IP addresses stored only as salted hashes
- **Admin panel.** Overview and deletion of all hosted sites, plus aggregated analytics. Protected by a token
- **Reverse-proxy ready.** `BASE_PATH` serves the app under a sub-path, and `X-Forwarded-*` headers produce correct public URLs

## Tech stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js 20 (Docker image `node:20-alpine`) |
| Web server | Express 4 |
| Uploads | Multer 2 |
| ZIP extraction | adm-zip |
| Rate limiting | express-rate-limit |
| Payments | Stripe (Checkout + signed webhooks) |
| MCP server | `@modelcontextprotocol/server` (Streamable HTTP) |
| OG image generation | sharp (build time only) |
| Frontend | Plain HTML, CSS and JavaScript, no build step. Chart.js on the admin page |
| CI/CD | GitHub Actions, multi-arch image pushed to GHCR |

## Project structure

```
.
├── server.js                 # Express app: routes, uploads, payments, scanning, analytics, admin API
├── mcp.js                    # MCP server: tools for publishing and deleting sites
├── test/mcp.test.js          # End-to-end test of publishing and deleting
├── test/sites-host.test.js   # End-to-end test with uploaded sites on their own host (SITES_HOST)
├── public/
│   ├── index.html            # Landing page with the drag-and-drop UI (served with per-language SEO tags)
│   ├── admin.html            # Admin panel (served only through the token-protected route)
│   ├── imprint.html, privacy.html, terms.html, disclaimer.html
│   ├── blog/                 # Blog articles (served with hreflang tags)
│   ├── favicon.svg, favicon.ico, favicon-32.png, apple-touch-icon.png
│   ├── og-image.svg          # Source for the social preview image
│   ├── og-image.png          # Generated at build time
│   ├── robots.txt, sitemap.xml
├── scripts/
│   └── generate-og.js        # Generates the OG image and icons from the SVG sources
├── docs/
│   └── DEPLOYMENT-HOSTINGER.md  # Operator notes for the Hostinger VPS (German)
├── Dockerfile
├── .github/workflows/docker-publish.yml   # Build and push the image to GHCR on every push to main
├── package.json
└── package-lock.json
```

Runtime data lives outside the source tree and is ignored by Git:

| Path | Content |
|------|---------|
| `uploads/` | Hosted sites, one directory per slug |
| `data/payments.json` | Orders and credit codes (the most important file to back up) |
| `data/sites-meta/` | Creation date and private token (manage and delete link) per site, plus a hash of the credit code for sites published through MCP. Never served publicly |
| `data/analytics/` | Daily analytics events (`YYYY-MM-DD.json`) |
| `data/reports/` | Abuse reports (`YYYY-MM-DD.json`) |
| `data/flagged-hashes.json` | Content hashes of rejected uploads |

## Prerequisites

- **Docker** (recommended), or
- **Node.js 20 or newer** and npm for running from source
- A **Stripe account** if you want to sell upload credits. Without Stripe, no credits can be bought. Only the owner key (see below) can upload
- For the OG image at build time: nothing extra. The Dockerfile installs the required fonts

## Quick start

### Docker

```bash
docker run -d \
  -p 3000:3000 \
  -v hostmypage-uploads:/app/uploads \
  -v hostmypage-data:/app/data \
  -e STRIPE_SECRET_KEY=sk_test_... \
  -e STRIPE_WEBHOOK_SECRET=whsec_... \
  -e PUBLIC_URL=http://localhost:3000 \
  -e ADMIN_TOKEN=change-me-to-a-long-random-string \
  ghcr.io/larswillrich/static-website-hoster:latest
```

Then open [http://localhost:3000](http://localhost:3000).

> Mount `/app/data` as a volume. It holds `payments.json` with every order and credit code. Without a volume, all purchased credits are lost when the container is replaced.

### Build the image yourself

```bash
docker build -t hostmypage .
```

### From source

```bash
git clone https://github.com/larswillrich/static-website-hoster.git
cd static-website-hoster
npm ci
npm start
```

The server starts on [http://localhost:3000](http://localhost:3000). Without Stripe variables it still starts, but no credits can be bought.

### Local development with payments

```bash
stripe listen --forward-to localhost:3000/api/stripe/webhook
```

```bash
STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
PUBLIC_URL=http://localhost:3000 ALLOWED_ORIGIN=http://localhost:3000 npm start
```

Use the `whsec_…` value printed by `stripe listen`. Test cards: `4242 4242 4242 4242` (any future date, any CVC) succeeds, `4000 0025 0000 3155` triggers 3-D Secure and `4000 0000 0000 9995` is declined.

## Configuration

All configuration is done through environment variables. Secrets must never be committed.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Port the server listens on |
| `BASE_PATH` | *(empty)* | URL path prefix when running under a reverse proxy, e.g. `/staticwebsite` |
| `BASE_DOMAIN` | `host-my-page.com` | Main domain. Used for canonical URLs, the sitemap and the CORS allowlist |
| `SITES_HOST` | *(empty)* | Host that serves uploaded sites, e.g. `sites.example.com`. **Set this in production** (see [Uploaded sites on their own origin](#uploaded-sites-on-their-own-origin)). Without it, sites are served under `/sites/` on the main domain and the server logs a warning |
| `PUBLIC_URL` | *(empty)* | Origin Stripe redirects back to, e.g. `http://localhost:3000` (without `BASE_PATH`, which is added automatically). Without it, the redirect goes to `https://[lang.]BASE_DOMAIN` |
| `ALLOWED_ORIGIN` | *(empty)* | Extra origin allowed to call `/upload` and `/api/checkout`, e.g. `http://localhost:3000` for local development |
| `ADMIN_TOKEN` | *(empty)* | Token for the admin panel and the admin API. Without it they are disabled |
| `OWNER_CREDIT_CODE` | *(empty)* | Credit code for the operator that never runs out (see [Owner key](#owner-key)) |
| `STRIPE_SECRET_KEY` | *(empty)* | Stripe secret key (`sk_test_…` / `sk_live_…`). Without it, credits can't be bought |
| `STRIPE_WEBHOOK_SECRET` | *(empty)* | Signing secret of the Stripe webhook endpoint (`whsec_…`). Without it, payments are disabled |
| `RECAPTCHA_SECRET_KEY` | *(empty)* | Secret key for reCAPTCHA v3. When set, uploads must pass a score of at least 0.5. The matching site key is in `public/index.html` |
| `SITE_MAX_AGE_DAYS` | `30` | Sites older than this many days are deleted automatically |
| `NODE_ENV` | *(empty)* | Set to `production` to disable the live reload of `public/index.html` during development |

### Reverse proxy

If the app is served at `https://example.com/staticwebsite/`:

```bash
docker run -d \
  -p 3000:3000 \
  -e BASE_PATH=/staticwebsite \
  -e PUBLIC_URL=https://example.com \
  -v hostmypage-uploads:/app/uploads \
  -v hostmypage-data:/app/data \
  ghcr.io/larswillrich/static-website-hoster:latest
```

The server reads `X-Forwarded-Proto` and `X-Forwarded-Host`, so generated URLs match the public address. Nginx example:

```nginx
location /staticwebsite/ {
    proxy_pass http://127.0.0.1:3000/staticwebsite/;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    client_max_body_size 50M;
}
```

Only run the app behind a proxy that overwrites these headers. Otherwise clients can spoof their IP address for rate limiting.

### Uploaded sites on their own origin

Uploaded sites contain arbitrary JavaScript. On the same origin as the landing page, that JavaScript could read a visitor's credit code from `localStorage` and upload with it. `SITES_HOST` serves every uploaded site from a separate host:

- `https://sites.example.com/<slug>/` serves the site. That host serves nothing else: no landing page, no API, no uploads, and `robots.txt` disallows everything.
- Old links `https://example.com/sites/<slug>/` redirect there with a `301`.
- Requests from the sites host to the main API are cross-origin and blocked by the browser.

Setup:

1. **DNS:** add an `A` record for `sites` pointing to the server (or a `CNAME` to the main domain).
2. **Reverse proxy:** route that host to the container. With Traefik, for example:

   ```yaml
   - "traefik.http.routers.staticwebsite-sites.rule=Host(`sites.example.com`)"
   - traefik.http.routers.staticwebsite-sites.tls=true
   - traefik.http.routers.staticwebsite-sites.entrypoints=web,websecure
   - traefik.http.routers.staticwebsite-sites.tls.certresolver=mytlschallenge
   ```

3. **Environment:** set `SITES_HOST=sites.example.com` and restart.

### Owner key

`OWNER_CREDIT_CODE` is one credit code for the operator. It works like a bought code: enter it under “Have a code?” or send it as the `X-Credit-Code` header. It is never used up and never expires. The page shows “Unlimited uploads”, and the rate limits for uploads and credit lookups don't apply to it.

It must have the format of a bought code: 16 characters from `A-HJ-NP-Z2-9` (no `I`, `O`, `0` or `1`). Generate one:

```bash
node -e "const c=require('crypto'),A='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';console.log(Array.from(c.randomBytes(16),b=>A[b%32]).join(''))"
```

Anyone who has this code can upload for free, so keep it out of the repository and out of screenshots. It is never written to `data/payments.json`. To revoke it, change the variable and restart. A malformed value is ignored and logged as a warning at startup.

## How it works

1. A user drops an `.html`, `.htm` or `.zip` file onto the landing page
2. Without an available credit, the user buys 100 uploads in Stripe Checkout. The dropped file is kept in the browser and published right after payment
3. The server generates a random 8-character hex slug (e.g. `a3f1c8e2`)
4. HTML files are saved as `index.html` in the slug directory
5. ZIP files are validated (magic bytes, path traversal, symlinks, file count and extracted size), extracted, and flattened if they have a single root folder. They must contain `index.html` at the top level
6. The content scan runs. Only when it passes is one credit used and the site published at `https://{SITES_HOST}/{slug}/` (or `{host}/sites/{slug}/` without `SITES_HOST`)

## MCP server

AI assistants can publish, change and delete sites over the [Model Context Protocol](https://modelcontextprotocol.io). The endpoint is `{BASE_PATH}/mcp` (Streamable HTTP, stateless). It needs a credit code, either bought or the owner key, as `Authorization: Bearer <code>` or `X-Credit-Code: <code>`.

Claude Code:

```bash
claude mcp add --transport http --scope user hostmypage https://host-my-page.com/mcp \
  --header "Authorization: Bearer ABCD-EFGH-JKLM-NPQR"
```

Cursor and other clients that use `mcpServers` (VS Code uses the key `servers` in `.vscode/mcp.json` instead):

```json
{
  "mcpServers": {
    "hostmypage": {
      "type": "http",
      "url": "https://host-my-page.com/mcp",
      "headers": { "Authorization": "Bearer ABCD-EFGH-JKLM-NPQR" }
    }
  }
}
```

| Tool | Purpose |
|------|---------|
| `publish_website` | Publish a site from `html` or a list of `files` (text or base64, up to 10 MB per request) |
| `update_website` | Change a site under the same URL: add or overwrite `files`, remove `delete_paths`, or start over with `replace_all` |
| `create_upload_link` | One-time link, valid for 15 minutes, to publish (or, with `site`, replace a site with) an existing `.html` or `.zip` file (up to 50 MB) with `curl`. The file does not pass through the conversation |
| `list_websites` | Sites published through MCP with this code, with expiry date, manage link and delete link |
| `delete_website` | Delete a site by URL or ID, or any site by its private link |
| `get_credits` | Remaining uploads |

- Publishing uses one credit and runs through the same checks as a web upload. Changing and deleting are free; deleting does not refund the credit. A change is checked and prepared next to the live version, then swapped in.
- **Anyone with the credit code can list, change and delete the sites published through MCP with it.** Sites uploaded on the web page are not affected; they can only be managed with their private link.
- CSRF token and reCAPTCHA don't apply here. The credit code in a header takes their place.
- Clients that only support OAuth for remote servers can't connect.
- Upload links are kept in memory, so a restart invalidates them.

## Payments (Stripe)

Uploads are sold as a pack of **100 uploads for €0.59**. The price is defined only on the server (`CREDIT_PACK` in `server.js`). The client never sends an amount. The €0.59 price also keeps the pack above Stripe's minimum charge in the account's settlement currency (CHF 0.50), with room for exchange-rate changes.

```
Browser ──POST /api/checkout──▶ Server: order "pending" in data/payments.json, Checkout Session
Browser ──redirect──▶ Stripe Checkout ──redirect──▶ /?checkout=success&session_id=…
Stripe  ──signed webhook──▶ /api/stripe/webhook: verifies signature, payment_status and amount → order "completed" with a credit code
Browser ──GET /api/checkout/status/:sessionId (polling)──▶ credit code, stored in localStorage
Browser ──POST /upload + X-Credit-Code──▶ site published, one credit used
```

- **Only the webhook** marks an order as paid. The success redirect is not trusted.
- Credit codes have 16 characters (80 bits of randomness) and are shown as `ABCD-EFGH-JKLM-NPQR`. Users can enter a code on another device to use their remaining uploads.
- The credit is checked before the upload is accepted and consumed only after the site is published. Rejected uploads don't use a credit.
- Failed orders (declined or expired checkout sessions) are removed after 48 hours.

### Setup

1. **API key:** copy the secret key from the Stripe dashboard into `STRIPE_SECRET_KEY`. Use test keys first.
2. **Payment methods:** enable them under *Settings → Payment methods*. Card payments confirm instantly. Delayed methods such as SEPA Direct Debit only add credits days later, so consider disabling them for this product.
3. **Webhook:** under *Developers → Webhooks → Add endpoint*, enter `https://<your-domain>{BASE_PATH}/api/stripe/webhook` and select:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`

   Copy the signing secret into `STRIPE_WEBHOOK_SECRET` and restart. Test and live mode have separate endpoints and secrets.

### Going live

- Live secret key and a **separate** live webhook with the four events above
- Business details, support email, terms and privacy URLs under *Settings → Public details*
- For EU consumers, decide on VAT (`automatic_tax`) and invoices (`invoice_creation`), and collect consent to start the service before the withdrawal period ends (`consent_collection` and `custom_text`). The options are prepared as comments in `POST /api/checkout`
- Terms and privacy policy must describe the paid service and Stripe as payment provider

## API

All routes are prefixed with `BASE_PATH` if configured.

| Method | Path | Purpose | Auth |
|--------|------|---------|------|
| `GET` | `/api/csrf-token` | One-time token required for uploads (expires after 10 minutes) | none |
| `POST` | `/upload` | Upload an HTML or ZIP file | credit code in `X-Credit-Code` |
| `POST` | `/api/checkout` | Create a Stripe Checkout Session for one credit pack | none (rate limited) |
| `GET` | `/api/checkout/status/:sessionId` | Payment status and credit code after checkout | knowledge of the session ID |
| `GET` | `/api/credits` | Remaining uploads for a code | `X-Credit-Code` header |
| `POST` | `/api/stripe/webhook` | Stripe webhook, verified by signature | `Stripe-Signature` |
| `GET` / `POST` | `/manage/:slug/:token` | Replace the content of a site with its private link (multipart field `site`), 60 changes per 15 minutes | the token from the upload |
| `GET` / `POST` | `/delete/:slug/:token` | Delete a site with its private link. `GET` only shows a confirmation page | the token from the upload |
| `POST` | `/mcp` | MCP server | credit code as Bearer token or in `X-Credit-Code` |
| `POST` | `/mcp/upload/:ticket` | Upload a file through a link from `create_upload_link` (multipart field `site`) | the one-time link |
| `POST` | `/api/report` | Report a hosted site (`{ "slug", "reason" }`) | none (rate limited) |
| `GET` | `/api/health` | Health check | none |
| `GET` | `/api/sites` | List all hosted sites | admin |
| `DELETE` | `/api/sites/:slug` | Delete a hosted site | admin |
| `GET` | `/api/analytics?days=30` | Aggregated analytics (max. 90 days) | admin |

Admin routes accept the token as `X-Admin-Token` header or as `?token=` query parameter. The admin panel itself is at a path defined in `server.js`; it is deliberately not documented here.

### Upload

```
POST /upload
Content-Type: multipart/form-data
X-Credit-Code: ABCD-EFGH-JKLM-NPQR
Fields: site (file), csrf_token (from GET /api/csrf-token), recaptcha_token (only with reCAPTCHA)
```

Accepts `.html`, `.htm` or `.zip` files up to **50 MB**. Without a usable credit the server answers `402 Payment Required`.

Success:

```json
{
  "success": true,
  "url": "https://sites.example.com/a3f1c8e2/",
  "manageUrl": "https://example.com/manage/a3f1c8e2/<64-character token>",
  "deleteUrl": "https://example.com/delete/a3f1c8e2/<64-character token>",
  "slug": "a3f1c8e2",
  "remaining": 9,
  "unlimited": false
}
```

Error:

```json
{
  "success": false,
  "error": "Your ZIP must contain an index.html at the root level."
}
```

### Credits and checkout responses

```json
{ "paymentStatus": "completed", "code": "ABCDEFGHJKLMNPQR", "remaining": 100 }
```

```json
{ "remaining": 7 }
```

`GET /api/credits` returns `404` for an unknown code. The owner key answers `{ "remaining": 999999, "unlimited": true }`.

## Rate limits

| Endpoint | Limit |
|----------|-------|
| `POST /api/checkout` | 10 requests per IP per 15 minutes |
| `GET /api/checkout/status/…`, `GET /api/credits`, `POST /upload` (flood guard) | 100 requests per IP per 15 minutes |
| `POST /upload` with a valid credit | 20 **failed** uploads per IP per 15 minutes (successful uploads don't count) |
| `/mcp` | 300 requests per IP per 15 minutes |
| `POST /mcp/upload/…` | Shares the limit of 20 failed uploads |
| `POST /api/report` | 5 requests per IP per 15 minutes |

The owner key bypasses the upload and credit lookup limits.

## Security

- Slugs are validated against `/^[0-9a-f]{8}$/`, which prevents directory traversal
- ZIP extraction rejects path traversal, symlinks, more than 500 files and more than 200 MB extracted
- Uploads are scanned for blocked file types (PHP, server scripts, executables) and for phishing, obfuscation, credential harvesting and crypto miners. Rejected content is remembered by hash
- Hosted sites are sent with `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff` and a restrictive `Permissions-Policy`, and with `X-Robots-Tag: noindex`
- The main site uses a Content Security Policy and `nosniff`, `Referrer-Policy` and `X-Frame-Options` headers
- Uploaded sites run on their own origin when `SITES_HOST` is set, so their scripts can't read credit codes or call the API
- Credits are issued only by the signature-verified Stripe webhook, with the single exception of `OWNER_CREDIT_CODE`
- The owner key and the admin token are compared in constant time
- Delete tokens are stored in `data/sites-meta/`, never under the public uploads directory
- Analytics contain no cookies, and IP addresses are stored only as daily-salted hashes

## Analytics and abuse reports

- Page views, landing visits and uploads are logged per day in `data/analytics/`. The admin API aggregates them
- Abuse reports land in `data/reports/`. Review them there. The app does not send notifications
- `data/` should be backed up together with `uploads/`, but analytics and reports can be discarded

## Development

There is no build step beyond the Docker build. The tests cover publishing and deleting, through MCP and the web upload. They run in a temporary directory and need the `zip` command. Useful checks:

```bash
npm test                        # end-to-end tests
node --check server.js          # syntax check
npm start                       # run locally on PORT (default 3000)
curl http://localhost:3000/api/health
```

The landing page reloads `public/index.html` on change when `NODE_ENV` is not `production`.

## Deployment

The CI workflow `.github/workflows/docker-publish.yml` builds the image for `linux/amd64` and `linux/arm64` and pushes it to GHCR on every push to `main`. It tags the image as `latest` and with the commit SHA. A newer push cancels an older build that is still running.

Run the container with volumes for `/app/uploads` and `/app/data` and with the environment from the [Configuration](#configuration) table. For the concrete setup on the operator's VPS, see [docs/DEPLOYMENT-HOSTINGER.md](docs/DEPLOYMENT-HOSTINGER.md).

## Known limitations

- The container runs as root. Switching to a non-root user needs its volumes to be re-owned first
- The Dockerfile does not define a health check
- Rate limits and analytics trust the first `X-Forwarded-For` address. This is correct only behind a proxy that sets the header
- Credit codes and orders live in a JSON file, which suits a single instance but not horizontal scaling
- Uploaded HTML is not sanitised: sites may run arbitrary JavaScript (this is intended, and the reason for `SITES_HOST`)

## License

This repository does not include a license file yet. Until one is added, all rights are reserved by the author.
