# `paintel` — Personal World-Model & Standing-Query Engine

`paintel` is a self-hosted personal world-model and standing-query engine. It continuously ingests, deduplicates, geocodes, embeds, and ranks real-world **events, personals, listings, media/memes, discussions, articles, and places** across web scrapes, RSS/Atom feeds, and `.ics` calendars, learning per-feed user preferences via **Bayesian Log-Odds** and **Canopy Taste Prototypes**.

---

## 1. Architecture Overview

`paintel` enforces a strict boundary between its stateful backend (`paintel-api`) and stateless HTTP clients (`paintel-web` and mobile clients):

| Component | Default Port | Role |
| :--- | :--- | :--- |
| **`paintel-api`** | `:4000` | Headless Fastify OpenAPI 3.1 REST backend + background `croner` ingestion workers. |
| **`paintel-web`** | `:3000` | Stateless SvelteKit (`adapter-node`) dark-mode Web UI proxying authenticated API requests server-side. |
| **PostgreSQL** | `:5432` | Relational store using `PostGIS` + `pgvector` (`halfvec(1024)` + `BIT(64)` HNSW indexes). |
| **Ollama** | `:11434` | Local LLM structured extraction, vision OCR, custom-rule verification, and 1024-dim embeddings. |
| **Firecrawl** | `:3002` | Headless Chromium scraper (`/v1/scrape` returning `markdown` + `rawHtml`). |
| **SearXNG** | `:8888` | JSON metasearch (`/search?q=...&format=json`) for autonomous source discovery. |
| **Miniflux** | `:8080` | `ETag`-cached RSS/Atom poller with HMAC-signed webhook delivery. |
| **ntfy** *(optional)* | Configurable | Push notifications for high-probability matches and $\ge 5\%$ listing price drops. |

### Key Features
- **7-Entity Standing Queries & Per-Feed Source Provenance Filters:** Combines fast SQL hard predicates (entity types, per-feed multi-source `include_source_ids` / `exclude_source_ids` over `item_sources`, boolean semantic tags, materialized GIN full-text positive/negative keywords, PostGIS `ST_DWithin` radius + remote toggle, price guards, and temporal recency/calendar windows) with asynchronous LLM standing rules (`strict` or `permissive`).
- **Hybrid Bayesian Log-Odds, Canopy Prototypes, Source Affinity (`z_source`) & Inbox Triage (`✨ Unseen` / `❤️ Liked` / `📚 All`):** Feed Stream defaults to `Unseen` (`?filter=unseen | liked | all`) with live pill counts, inline reaction Undo, standalone 1-tap `✓ Dismiss` (0 taste impact) + `✓ Dismiss Visible Page` batch dismissal, `❤️` badges on liked Calendar events, up to 64 L2-normalized Canopy prototypes per feed, and a clamped Laplace-smoothed per-feed source affinity prior (`z_source ∈ [-1.25, +0.75]`) learned from historical reactions.
- **Headless Miniflux Management, Scoped Two-Tier RSS (`llm_extract` vs `fast_rss`) & 24h Backoff:** Manage all RSS/Atom feeds and OPML imports directly inside `/sources` (`Auto-Detect (Prefer RSS)` via Miniflux `POST /v1/discover`, raw OPML upload via `POST /v1/import`, 2-way pause/resume/reject/refresh lifecycle), opt pure blogs/news/meme RSS sources into **`fast_rss`** (embed-only + zero-LLM cosine tag matching, ~100x faster while keeping **`llm_extract`** as default for prose event/venue feeds), and configure Global/Per-Source polling intervals (`GET / PATCH /api/settings`) with 24h exponential failure backoff.
- **2-Lane Persistent PostgreSQL Work Queue (`io` vs `gpu`) & VRAM-Preserving Ollama Pause Latch:** `JobManager` persists jobs in `background_jobs` with crash recovery and runs non-LLM tasks (`.ics` refreshes, OPML/feed-list syncs, SearXNG scout, geocoding, GC) on an unblocked **`io` lane (`concurrency = 2`)** while isolating inference onto a **`gpu` lane (`concurrency = 1`)** gated by `OllamaPauseController` (`POST /api/ollama/pause`, never sending `keep_alive: 0` or unloading VRAM models) with instant `AbortController` HTTP socket cancellation.
- **Anti-Zombie & Ratchet Ingestion:** Single-join 3-state `seen_urls` gate, static-hub 35-day `RRULE` rolling lease renewal, 1-hop leaf enrichment, `sharp` 64-bit `dHash` HNSW meme deduplication, cross-source event merging (`±1h` + `250m`), and price-drop tracking (`attributes.previous_price`).
- **DST-Safe Server-Side Calendar, CARTO Dark Map & URL-Driven SvelteKit UI:** Pre-write `UID` / `RECURRENCE-ID` `.ics` grouping with Windows-to-IANA `TZID` normalization and floating `Date.UTC` `rrule.js` expansion across DST transitions; SSR-preloaded SvelteKit URL routing (`/feeds/[slug]`, `/calendar`, `/map`, `/bookmarks`, `/tags`, `/sources`, `/health`) with CARTO Dark Matter hotspot map tiles and progressive-disclosure feed builder tooltips.
- **Live Job Control, Instant HTTP Socket Cancellation & 1-Click Web UI Self-Updater:** Serialized `JobManager` queue tracks active, queued, and recent background jobs with live progress, target URLs, and `GPU Lane` / `IO Lane` badges (`AbortController` closes in-flight sockets immediately on cancel); `/health` checks the configured signed APT repository (`Packages` index) and exposes independent **Backend (`paintel-api`)** and **Frontend (`paintel-web`)** upgrade buttons (`from → to` versions) backed by detached `systemd` `.path` units (`paintel-api-updater.path`, `paintel-web-updater.path`) so upgrades succeed without `sudo`, `NoNewPrivileges` violations, or cgroup self-termination.
- **Decoupled Geocoder Provider Adapters (`Photon` Default + `Nominatim`):** Pluggable `GeocoderProvider` interface wrapped by a PostgreSQL-cached `GeocoderService` (`GEOCODER_PROVIDER=photon | nominatim`, optional `GEOCODER_URL` & `GEOCODER_API_KEY`), with `(0, 0)` Null-Island rejection, startup feed-center self-healing, and missing-coordinate item backfills.
- **Outbound SSRF Guard:** Direct `.ics`, `<head>` RSS discovery, and raster image fetches (`8 MB` cap, `10s` timeout) run over native `node:http` / `node:https` blocking private/reserved IPv4 & IPv6 transition prefixes (`::ffff:0:0/96`, `64:ff9b::/96`, `2002::/16`) before connect, inside DNS `options.all` lookup hooks, and across every `30x` redirect.

---

## 2. Monorepo Structure

```text
.
├── .github/workflows/
│   └── apt-repo.yml           # Automated .deb CI build & SHA512-signed GitHub Pages (gh-pages) APT publisher
├── AGENTS.md                  # Architecture invariants & developer guidelines for coding agents
├── README.md                  # Setup, development, packaging, and deployment documentation
├── package.json               # Root workspace scripts (build, typecheck, test, generate:openapi, build:deb)
├── packages/
│   ├── shared/                # @paintel/shared: TypeBox schemas, URL/Reddit canonicalizer, iCal UID grouping,
│   │                          #   floating rrule.js DST expansion, Atomic Ratchet merge, Bayesian/Canopy math
│   ├── api/                   # @paintel/api: Fastify OpenAPI 3.1 server, SSRF guard, dynamic SQL compiler,
│   │                          #   Ollama/Firecrawl/Miniflux/SearXNG/Nominatim/ntfy clients, croner workers
│   └── web/                   # @paintel/web: Svelte 5 / SvelteKit (adapter-node) dark-mode UI consuming
│                              #   generated OpenAPI 3.1 TypeScript client via server-side Bearer proxy
├── packaging/
│   ├── paintel-api/           # systemd unit, /etc/paintel/paintel-api.env template, DEBIAN/{control.in,conffiles,postinst,prerm,postrm}
│   └── paintel-web/           # systemd unit, /etc/paintel/paintel-web.env template, DEBIAN/{control.in,conffiles,postinst,prerm,postrm}
├── scripts/
│   ├── install-build-deps.sh  # Idempotent build prerequisite installer (Node 22+, dpkg-dev, binutils)
│   └── build-deb.sh           # Rootless deterministic .deb packager (independent api/web versions, <95 MB guard)
└── dist-deb/                  # Generated .deb packages & flat APT repository index (gitignored)
```

---

## 3. Development & Building `.deb` Packages

### Prerequisites
Ensure Node.js $\ge 20$ (Node 22 LTS recommended) and Debian packaging utilities (`dpkg-dev`, `binutils`, `file`) are installed:

```bash
./scripts/install-build-deps.sh
npm install
```

### Core Commands

```bash
# Run the offline Vitest test suite
npm test

# Typecheck all workspaces (tsc --noEmit + svelte-check)
npm run typecheck

# Export OpenAPI 3.1 schema from paintel-api and regenerate paintel-web TypeScript types
npm run generate:openapi

# Compile shared, api, OpenAPI types, and SvelteKit adapter-node frontend
npm run build

# Build production Debian packages into ./dist-deb/ (rootless via dpkg-deb --root-owner-group)
npm run build:deb
```

`npm run build:deb` produces:
- `dist-deb/paintel-api_<version>-1_amd64.deb`
- `dist-deb/paintel-web_<version>-1_amd64.deb`
- `dist-deb/Packages` & `dist-deb/Packages.gz`

*(Optional flags for `scripts/build-deb.sh`: `--pkg-rel <N>`, `--arch <amd64|arm64>`, `--skip-build`.)*

---

## 4. Debian Package Deployment & Upgrades

Target Debian 12/13 or Ubuntu 24.04 servers and LXCs only require Node.js $\ge 20$ (`Depends: nodejs (>= 20.0.0), ca-certificates, adduser`). No `npm`, `git`, or compilers are required in production.

> **First-Install `CHANGE_ME` Safety Guard:** Both packages install placeholder `CHANGE_ME` values in `/etc/paintel/paintel-*.env` (registered in `DEBIAN/conffiles`). On initial install, `postinst` creates the `paintel` system user, sets `.env` permissions to `root:paintel` (`0640`), enables the `systemd` unit, checks active non-comment `KEY=VALUE` assignments (`grep -Eq '^[[:space:]]*[^#[:space:]][^=]*=.*CHANGE_ME'`), prints configuration instructions, and exits `0` without starting an unconfigured service. On subsequent `apt upgrade` runs (once active `CHANGE_ME` assignments have been replaced—even if `#` comments still mention `CHANGE_ME`), `dpkg` preserves your `.env` secrets and restarts the service automatically.

### APT Installation (GitHub Pages Repository)

Configure the signed flat APT repository on any Debian 12/13 or Ubuntu `amd64` host (no `gnupg` required on minimal LXCs because `pubkey.gpg` is pre-exported in binary keyring format):

```bash
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://gcoffland.github.io/paintel/pubkey.gpg -o /etc/apt/keyrings/paintel.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/paintel.gpg] https://gcoffland.github.io/paintel/ ./" > /etc/apt/sources.list.d/paintel.list
apt-get update
```

*(Replace `gcoffland` / `paintel` if installing from a fork: `https://<owner>.github.io/<repo>/`.)*

Then install or upgrade either service via `apt`:

```bash
# On the API host:
apt-get install -y paintel-api

# On the Web UI host:
apt-get install -y paintel-web
```

### Direct Local `.deb` Install

#### A. Install `paintel-api` (`:4000`)

```bash
apt install ./dist-deb/paintel-api_0.1.9-1_amd64.deb
$EDITOR /etc/paintel/paintel-api.env
systemctl start paintel-api
systemctl status paintel-api
```

Verify health and OpenAPI 3.1 schema:

```bash
curl -s http://127.0.0.1:4000/api/health | jq .
curl -s http://127.0.0.1:4000/openapi.json | jq .info
```

#### Miniflux Webhook Setup
In Miniflux (`Settings -> Integrations -> Webhook`):
- **Webhook URL:** `http://<paintel-api-host>:4000/api/webhooks/miniflux`
- **Webhook Secret:** Copy into `MINIFLUX_WEBHOOK_SECRET` inside `/etc/paintel/paintel-api.env` (`paintel-api` verifies `X-Miniflux-Signature` against the raw HTTP request buffer and handles both `new_entries` and `save_entry`, reconciled hourly via `GET /v1/entries?status=unread`).

#### B. Install `paintel-web` (`:3000`)

```bash
apt install ./dist-deb/paintel-web_0.1.11-1_amd64.deb
$EDITOR /etc/paintel/paintel-web.env
systemctl start paintel-web
systemctl status paintel-web
```

Set `ORIGIN` to your public URL, `PAINTEL_API_URL` to your `paintel-api` base URL, and `PAINTEL_API_KEY` matching `paintel-api.env`. Browser clients never receive raw backend tokens; SvelteKit's `/api/[...path]` server route injects `Authorization: Bearer` server-side.

---

## 5. Configuration Reference

### `/etc/paintel/paintel-api.env`

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `0.0.0.0` / `4000` | Fastify bind address and port. |
| `DATABASE_URL` | *Required* | PostgreSQL connection URI (`postgresql://user:pass@host:5432/paintel`). |
| `PAINTEL_API_KEY` | *Required* | Bearer token authenticating `paintel-web` and API clients. |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama REST API base URL. |
| `OLLAMA_CHAT_MODEL` | `qwen2.5:14b` | Single chat/extraction/vision/rules model tag. |
| `OLLAMA_EMBED_MODEL` | `qwen3-embedding` | 1024-dim embedding model for `halfvec(1024)` columns. |
| `FIRECRAWL_URL` | `http://127.0.0.1:3002` | Firecrawl `/v1/scrape` endpoint. |
| `SEARXNG_URL` | `http://127.0.0.1:8888` | SearXNG JSON search endpoint. |
| `MINIFLUX_URL` | `http://127.0.0.1:8080` | Miniflux REST endpoint. |
| `MINIFLUX_API_KEY` | *Required* | Miniflux `X-Auth-Token` for feed sync & hourly reconciliation. |
| `MINIFLUX_WEBHOOK_SECRET` | *Required* | Shared HMAC-SHA256 secret for `X-Miniflux-Signature`. |
| `GEOCODER_PROVIDER` | `photon` | Geocoder adapter (`photon` `1 req/s` fuzzy OSM search, or `nominatim` `1 req/2s`). |
| `GEOCODER_URL` | Provider default | Optional custom geocoder endpoint (`https://photon.komoot.io/api` or `https://nominatim.openstreetmap.org`). |
| `GEOCODER_API_KEY` | `""` | Optional Bearer token hook for authenticated/self-hosted geocoder gateways. |
| `NTFY_URL` / `NTFY_TOPIC` | `""` / `paintel` | Optional `ntfy` server URL and topic (`NTFY_TOKEN` optional). |
| `IMAP_HOST` / `IMAP_PORT` | `imap.gmail.com` / `993` | Optional direct IMAP host/port (`IMAP_SECURE=true`, `IMAP_USER`, `IMAP_PASSWORD`) for `imap://<label>` notification sources. |

### `/etc/paintel/paintel-web.env`

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `0.0.0.0` / `3000` | SvelteKit `adapter-node` listen address and port. |
| `ORIGIN` | `https://paintel.example.com` | Public external origin when placed behind a reverse proxy. |
| `PAINTEL_API_URL` | `http://127.0.0.1:4000` | Base URL of `paintel-api`. |
| `PAINTEL_API_KEY` | *Required* | Server-side Bearer token forwarded to `paintel-api`. |

---

## 6. OpenAPI 3.1 Endpoints (`paintel-api :4000`)

- `GET /openapi.json` — Full OpenAPI 3.1.0 specification (used to generate client types for `paintel-web` and mobile clients)
- `GET /api/health`, `GET /api/health/logs`, `POST /api/ollama/pause`, & `GET | PATCH /api/settings` — Service heartbeats, active Ollama `/api/ps` models, VRAM-preserving `OllamaPauseController` latch (`30m / 1h / 4h / Until resumed`), global `default_poll_interval_mins` setting, queue depths, 24h `pipeline_logs` stage funnel, and per-stage drill-down logs
- `GET | POST /api/feeds` & `PUT | DELETE /api/feeds/:slug` — Standing-query feed CRUD (`seed_embedding` + `syncFeedRules`)
- `GET /api/feeds/:slug/items` — Deterministic paginated Bayesian-ranked Feed Stream (`filter=unseen|liked|all` defaulting to `unseen` with live filter counts, `as_of_ts`, `refresh_seed`)
- `POST /api/feeds/:slug/dismiss-batch` — Batch-dismiss visible unvoted cards (`is_dismissed = true, reaction = null`, 0 taste impact)
- `GET /api/feeds/:slug/funnel` — 8-stage Filter Funnel survival inspector
- `GET /api/feeds/:slug/calendar` — Server-expanded floating `RRULE` occurrences + unscheduled events (including `reaction` for `❤️` badges)
- `GET /api/items/:id/calendar.ics` — RFC 5545 `.ics` export
- `GET /api/feeds/:slug/map` — Geotagged hotspot pins & radius metadata
- `POST /api/feeds/:slug/items/:id/react` — Transactional Canopy prototype reaction / dismissal update
- `GET | POST /api/bookmarks` & `PATCH | DELETE /api/bookmarks/:itemId` — Folder & note bookmarks
- `GET | POST /api/tags` & `DELETE /api/tags/:slug` — Semantic tags with `match_items_for_tag` LLM backfill and `array_remove` cleanup
- `GET | POST /api/sources`, `POST /api/sources/import-opml`, `PATCH /api/sources/:id`, & `POST /api/sources/:id/poll` — Headless Miniflux auto-discovery (`"auto"` / `"rss"` / `"ical"` / `"scrape"`), raw XML OPML import, 2-way pause/resume/reject/refresh sync, and nullable per-source polling rate overrides (`NULL` = Follow Global Default)
- `GET /api/jobs`, `POST /api/jobs/:id/cancel`, `POST /api/jobs/cancel-all`, `POST /api/jobs/poll`, `POST /api/jobs/miniflux-sync`, `POST /api/jobs/scout`, & `POST /api/jobs/geocode-backfill` — Live Job Manager queue snapshot, instant `AbortController` job cancellation, manual poller, Miniflux OPML feed-list & unread sync, decoupled Auto-Scout, and missing-coordinate backfill triggers
- `POST /api/webhooks/miniflux` — Raw-body `X-Miniflux-Signature` HMAC webhook (`new_entries` & `save_entry`)
