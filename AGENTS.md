# AGENTS.md — `paintel` Agent Knowledge Base & Architectural Invariants

Read this file before modifying any code, SQL queries, OpenAPI schemas, background workers, UI components, or Debian packaging scripts in `paintel`.

---

## 1. Core Architectural Rules

1. **Local Monorepo Build & Rootless `.deb` Output:**
   - Develop, typecheck, and run `vitest` locally within this TypeScript monorepo.
   - Packaging (`npm run build:deb` / `scripts/build-deb.sh`) uses standard `dpkg-deb --build --root-owner-group` (zero `sudo` or external Ruby/Go `fpm` tools) to build two self-contained Debian packages into `./dist-deb/`:
     - `dist-deb/paintel-api_<ver>_amd64.deb`
     - `dist-deb/paintel-web_<ver>_amd64.deb`
2. **Non-Destructive PostgreSQL Operations & Versioned SQL Migrations (`PostGIS` + `pgvector`):**
   - **NEVER** run `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, role alterations, `PUBLIC` permission changes, or superuser-only `CREATE EXTENSION` statements in startup or runtime migration paths (`packages/api/migrations/*.sql`).
   - `checkRequiredExtensions` (`packages/api/src/db/migrations.ts`) checks `pg_extension` read-only and `runMigrations` applies unapplied `.sql` files transactionally with SHA-256 `schema_migrations` checksum verification (bundled into `/opt/paintel-api/migrations/` by `scripts/build-deb.sh`).
   - Keep `packages/api/src/db/pool.ts` (`verifyLiveSchemaNonDestructive`) strictly read-only/idempotent, and verify SQL repositories and `feed-sql.ts` against in-process WASM PostgreSQL (`@electric-sql/pglite` + `pglite-pgvector` + `pglite-postgis` in `devDependencies` only — never ship `pglite` in production `.deb` archives).
   - Respect table check constraints on `items`:
     - `chk_event_end_after_start`: `ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at`
     - `chk_rrule_requires_start`: `rrule IS NULL OR starts_at IS NOT NULL`
     - `chk_non_event_no_schedule`: `entity_type = 'event' OR (starts_at IS NULL AND ends_at IS NULL AND rrule IS NULL AND rrule_until IS NULL)`
     - `chk_price_non_negative`: `price IS NULL OR price >= 0`
     - `media` items MUST always have `summary = NULL` (memes render image-only; put descriptive text in `attributes.vibe`).
3. **Single-Chat-Model Ollama Discipline & VRAM-Preserving Pause Latch (`OllamaPauseController`):**
   - **NEVER mix two different chat model tags** across extraction, vision OCR, custom-rule verification, or tag backfill—doing so causes repeated model swaps in GPU memory. Always use the single configured `config.ollamaChatModel` (`OLLAMA_CHAT_MODEL`) alongside `config.ollamaEmbedModel` (`OLLAMA_EMBED_MODEL`, `1024-dim`).
   - **NEVER send `keep_alive: 0` or unload models from Ollama** when pausing GPU work: `OllamaPauseController` (`packages/api/src/services/ollama-pause.ts`, persisted in `system_settings`) strictly holds `paintel-api`'s outgoing `/api/chat` and `/api/embed` calls on an async latch while keeping `GET /api/ps` unblocked so resident VRAM state stays untouched.
4. **Strict Client / Backend Decoupling (`paintel-api` vs `paintel-web` & Mobile Clients):**
   - `paintel-api` owns **100%** of PostgreSQL access, background workers, floating `rrule.js` calendar occurrence expansion, and Bayesian/Canopy ranking math, exposing `GET /openapi.json` (OpenAPI 3.1.0).
   - `paintel-web` (and mobile clients) MUST hold **zero PostgreSQL credentials** and **zero duplicated `rrule` or Bayesian ranking math**.
   - `packages/web` does not depend on `@paintel/shared`, `pg`, `rrule`, or `node-ical`. Whenever you add or modify a route or TypeBox schema in `packages/api`, run `npm run generate:openapi` to update `packages/api/openapi.json` and regenerate `packages/web/src/lib/api/openapi-types.ts`.

---

## 2. Critical Domain & Security Guardrails (Do Not Regress!)

### A. Outbound SSRF Guard (`packages/api/src/security/ssrf-guard.ts`)
- All direct external HTTP fetches made by `paintel-api` (`.ics` calendar downloads, `<head>` `<link rel="alternate">` RSS discovery probes, and flyer/meme image fetches) **MUST** go through `ssrfSafeFetch` / `ssrfSafeFetchImage` using native **`node:http` / `node:https`**.
- **NEVER** replace `ssrfSafeFetch` with global `fetch()` or `undici`—`undici` ignores `http.Agent`, bypassing the DNS lookup hook!
- Keep all 3 layers of IP validation intact:
  1. **Pre-connect check** on `url.hostname` (stripping `[` `]` brackets) because Node's `net.connect` skips `options.lookup` whenever `net.isIP(host) !== 0` (and WHATWG `new URL()` normalizes decimal/hex/octal IPv4 literals like `http://2130706433/` to `127.0.0.1`).
  2. **`Agent` `lookup` hook (`createSsrfLookupHook`)** validating **both** single address strings and Node 20/22+ `options.all === true` address arrays (`[{ address, family }]`), rejecting if *any* returned record is blocked.
  3. **Manual `30x` redirect loop** (`maxRedirects = 3`), validating every `Location` hop.
- Blocked ranges include `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `240.0.0.0/4`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`, `64:ff9b::/96` (NAT64), `2002::/16` (6to4), and `ff00::/8`.
- `ssrfSafeFetchImage` enforces `8 MB` max stream size, `10s` timeout, and raster-only MIME types (`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`—never `image/svg+xml`).

### B. URL Canonicalization, Reddit Thread Dedup & Hub Fragments (`packages/shared/src/canonicalize.ts`)
- Unwrap Google Alerts `/url` wrappers (`url` or `q` param) and strip external `#fragment` unless `#item-*` or `#uid-*`.
- **Reddit Thread Normalizer:** Force `www.reddit.com` and collapse `/r/<sub>/comments/<post_id>/...` to `/r/<sub_lower>/comments/<id_lower>` with `u.search = ''` so multiple indexed comments never duplicate cards. Exclude `*.reddit.com` and `redd.it` from 1-hop Firecrawl scrapes (`isRedditHost` guard).
- **Hub Fragment Minting (`mintHubItemUrl`):** Validate `rrule` first (fail open to `null`), strip volatile title prefixes/suffixes (`SOLD OUT`, `CANCELLED`, `TONIGHT`, `NEW`, `RESCHEDULED`), and format `#item-event-<slug>-<YYYY-MM-DD>` in **`source.timezone_hint` local wall-clock date** (never UTC, which shifts evening local events to the next calendar day!).

### C. `.ics` `UID` / `RECURRENCE-ID` Grouping & Floating `rrule.js` DST Math (`packages/shared/src/ical-grouping.ts`, `temporal.ts`, `packages/api/src/services/ical-parser.ts`)
- `node-ical` stores `RECURRENCE-ID` overrides inside `ev.recurrences` under **two keys** (`YYYY-MM-DD` and full ISO) referencing the **same object**—always deduplicate via `new Set(Object.values(ev.recurrences))` in `ical-parser.ts`.
- Group all `VEVENT`s by `UID` before DB lookup; mint `<source_url>#uid-<encodeURIComponent(UID)>` whenever `URL:` is missing, invalid, root `/`, matches `source.url`, or is shared by `> 1` distinct `UID`s.
- **Exception `VEVENT` (`RECURRENCE-ID` present):** Never expire the master `VEVENT`! Add the exception's original `RECURRENCE-ID` UTC timestamp to master `attributes.exdates`; if `STATUS:CANCELLED`, expire `#uid-<UID>-rec-<RECURRENCE-ID>`; if rescheduled, emit a standalone one-off `event` (`rrule = null`).
- **Floating `rrule.js` Expansion (`expandEventOccurrences`):** Always project `starts_at` and **every timestamp in `attributes.exdates`** through `item.timezone` (via Luxon) into floating `new Date(Date.UTC(Y, M - 1, D, h, m, s))` **without `tzid`** before calling `rruleSet.exdate()`, then map occurrences back through `item.timezone` to UTC instants.

### D. 3-State Anti-Zombie Gate, Static-Hub Leases & Atomic Ratchet (`packages/shared/src/ratchet.ts`, `packages/api/src/workers/pipeline.ts`)
- When Firecrawl `sha256(markdown) === source.last_markdown_hash`, renew rolling 35-day `expires_at` leases on unbounded recurring events and drain up to 10 unenriched stubs without re-running hub LLM extraction.
- Always set `seen_urls.canonical_item_id = items.id` on primary inserts, `dHash` meme duplicates (`popcount` `5..59` and `<~> <= 4`), and cross-source event merges (`±1h` + `250m`, or `1500m` with `<=> < 0.08` when `approx_location = true`).
- `atomicRatchetMerge`: pairs `(starts_at, ends_at, is_all_day)` atomically; caps non-system open attributes at `<= 8` (prioritizing `GUIDED_ATTRIBUTE_KEYS[entity_type]`, exempting `exdates`, `alternate_urls`, `approx_location`, `previous_price`, `status`, `vibe`); tracks price drops in `attributes.previous_price` (deleting on price increases); and computes `content_hash` **excluding `tags`** so tag backfills do not invalidate `rule_verifications`.

### E. Ollama GBNF Schema & Embedding Prefixes (`packages/api/src/services/ollama.ts`, `packages/shared/src/bayesian.ts`)
- `POST /api/chat`: `"think": false, "stream": false, "options": { "num_predict": 8192, "temperature": 0.1 }`. JSON schemas compiled to llama.cpp GBNF MUST use KV-array `attributes` (`[{"key": "...", "value": "..."}]`), `"additionalProperties": false`, zero `"maxLength" > 2000`, and `"maxItems": 0` when `allowedTagSlugs` is empty.
- Exact embedding prefixes (`assertValidEmbeddingVector` asserts `dim === 1024` and `L2_norm > 1e-6` on all vectors):
  - `feeds.seed_embedding`: `Instruct: Given a user interest profile, retrieve matching events, personals, listings, discussions, places, or media\nQuery: <comma-joined seed_topics>`
  - `tags.tag_embedding`: `Instruct: Given a category definition, retrieve matching events, personals, listings, discussions, places, or media\nQuery: <tag.name> - <tag.definition>`
  - `items.embedding` (**NO `Instruct:` prefix!**): `[<entity_type>] <title>. <summary ?? attributes.vibe ?? ''> Location: <location_name ?? 'N/A'>. Tags: <comma-joined tags> Attributes: <key=val pairs>`

### F. Read-Time SQL, Explicit `$N::type` Casts, Bayesian Log-Odds, Source Affinity & Canopy Transactions (`packages/api/src/services/feed-sql.ts`, `packages/api/src/db/repositories/`)
- **Mandatory Bijective `$1..$N` Binding & Explicit PostgreSQL `::type` Casts (`assertValidParameterizedSql`):** Every SQL query across `packages/api/src/` (`feed-sql.ts`, `db/repositories/*.ts`, `routes/*.ts`, `workers/**/*.ts`, `services/geocoder/geocoder-service.ts`, `db/pool.ts`, `db/migrations.ts`) MUST reference every bound parameter `$1..$N` without gaps (`buildHardFilterFragments` only allocates `maxAgeParam` when `includeTemporalStream !== false` so scheduled Calendar queries never push unreferenced parameters!) and MUST carry an explicit PostgreSQL `::type` cast on EVERY `$N` placeholder (`::int`, `::bigint`, `::smallint`, `::numeric`, `::float8`, `::boolean`, `::text`, `::text[]`, `::int[]`, `::bigint[]`, `::timestamptz`, `::jsonb`, `::geography`, `::bit(64)`, `::halfvec(1024)`). Enforced both at runtime (`assertValidParameterizedSql`) and by recursive static scanning across all `.ts` files in `packages/api/src/` (`packages/api/test/fastify-routes.test.ts`).
- Negative keywords (`exclude_keywords`) MUST use `WITH excluded_fts AS MATERIALIZED (...)` + `AND NOT EXISTS (...)` so PostgreSQL evaluates the GIN exclusion bitmap once instead of scanning row-by-row.
- Negative `z_base` is damped by learned positive prototypes via `CASE WHEN z_base >= 0.0 THEN z_base + z_pos ELSE z_base * exp(-z_pos) + z_pos END`, and `z_total` adds the clamped Laplace-smoothed per-feed source affinity prior `z_source = CLAMP(0.35 * LN((pos_mass + 2.0) / (neg_mass + 2.0)), -1.25, +0.75)` computed across `item_sources` (`score_breakdown.z_source`).
- `POST /api/feeds/:slug/items/:id/react` locks `SELECT id FROM feeds WHERE id = $1::int FOR UPDATE`. Fresh votes (`old_reaction IS NULL`) merge into the highest-similarity same-polarity prototype `>= 0.80` (capping at `64` per polarity by evicting lowest `strength * exp(-age_days / 90.0)`). Vote edits or undos (`old_reaction !== NULL`) delete `feed_taste_prototypes` for that `feed_id` and replay remaining `feed_interactions` chronologically (`ORDER BY fi.updated_at ASC, fi.item_id ASC`).

### G. Frontend Svelte 5 Coercion, URL State, Map Tiles & Debian Packaging (`packages/web`, `packaging/`, `scripts/build-deb.sh`)
- **Svelte 5 Number Input Coercion (`packages/web/src/lib/ui-helpers.ts`):** `<input type="number" bind:value>` mutates bound `$state` runes to `number | null` at runtime—never call `.trim()` directly on bound form state; always pass values through `safeTrim`, `parseOptionalNumber`, `parseOptionalInt`, and `buildUpsertFeedPayload`. Keep all `TagMultiSelect.svelte` buttons `type="button"` and `event.preventDefault()` on `Enter` so tag selection never submits an outer `<form>`.
- **SSR URL State & Local-Noon Date Parsing (`packages/web/src/lib/url-state.ts`):** Keep workspace views and active feed/calendar state synchronized to SvelteKit routes and URL query params (`302` temporary redirect on `/`), and parse `YYYY-MM-DD` date params at local noon (`parseDateParamLocal`) so negative UTC offsets never shift calendar dates back one day.
- **Hotspots Map CARTO Dark Matter & Scoped Referrer Policy (`packages/web/src/lib/map-config.ts`, `src/app.html`, `src/app.css`):** Use `DEFAULT_MAP_TILE_CONFIG` (`https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png`, `subdomains: 'abcd'`, `referrerPolicy: 'strict-origin-when-cross-origin'`). Never set a global `<meta name="referrer" content="no-referrer" />` in `app.html` or a CSS `invert(100%)` filter on `.leaflet-tile-pane`—keep `referrerpolicy="no-referrer"` scoped strictly to external item `<img>` elements.
- **Independent `.deb` Versioning & Comment-Safe `postinst` Guard (`scripts/build-deb.sh`, `packaging/*/debian/postinst`):** `scripts/build-deb.sh` reads `API_DEB_VERSION` (`packages/api/package.json`) and `WEB_DEB_VERSION` (`packages/web/package.json`) independently and asserts `< 95 MB` per file for GitHub Pages APT hosting. Both `DEBIAN/postinst` scripts MUST use `grep -Eq '^[[:space:]]*[^#[:space:]][^=]*=.*CHANGE_ME'` (tested in `packages/api/test/packaging-postinst.test.ts`) so `#` comments in `/etc/paintel/*.env` never block `systemctl restart` during `apt upgrade`.

### H. 2-Lane Persistent `JobManager` (`io` vs `gpu`), Scoped Two-Tier RSS & Multi-Source Provenance (`packages/api/src/workers/`, `packages/api/src/db/repositories/`)
- **2-Lane Persistent Queue Without Recursive Deadlock (`background_jobs`):** `PipelineEngine.jobs` (`JobManager`) runs an **`io` lane (`concurrency = 2`)** that is never blocked by `OllamaPauseController` (`.ics` refreshes, Miniflux feed-list/OPML sync, SearXNG scout, geocode backfill, GC) alongside a **`gpu` lane (`concurrency = 1`)** gated by `OllamaPauseController` before claiming queued work (waking automatically via `ollamaPause.onStateChange`), backed by PostgreSQL `background_jobs` with startup crash recovery (`recoverOrphanedJobs()`). Top-level public methods enqueue jobs while internal sub-steps (`*Internal(..., ctx)`) reuse the active `JobExecutionContext` (`ctx.signal`, `ctx.update(...)`)—**NEVER** call `jobs.enqueue*` and `await` inside an already-running job callback!
- **True In-Flight Socket Cancellation & Non-Penalizing Aborts:** In-memory `Map<jobId, AbortController>` threads `ctx.signal` (`composeAbortSignal` / `abortableSleep` / `ssrfSafeFetch(..., { signal })`) into Ollama, Firecrawl, SearXNG, Miniflux, geocoder, and SSRF-guarded HTTP calls; begin every `catch (err)` block with `if (isAbortError(err)) throw err;` so user cancellation closes HTTP sockets immediately without incrementing `sources.consecutive_failures`.
- **Scoped Two-Tier RSS (`extraction_mode` + `default_entity_type`) & Multi-Source Provenance (`item_sources`):** Keep `llm_extract` as default for prose event/venue feeds; opt-in `fast_rss` skips chat LLM extraction and vision OCR completely (~100x faster), enforcing `summary = NULL` + `attributes.vibe` when `default_entity_type = 'media'` and matching tags via zero-LLM cosine similarity (`matchTagsByCosine`). Record `(item_id, source_id)` in `item_sources` on every primary insert, ratchet merge, URL alias hit, and RSS fingerprint hit, and store internal pipeline flags (`rss_fingerprint`) in `items.system_meta` rather than user-facing `items.attributes`.
- **Decoupled Auto-Scout, 60s Global/Override Polling & 24h Exponential Backoff (`packages/api/src/workers/source-backoff.ts`):** `POST /api/jobs/scout` only discovers and registers sources (`io` lane), `WorkerScheduler` checks due sources every 60s, `sources.poll_interval_mins IS NULL` follows `system_settings.default_poll_interval_mins`, and scrape/iCal failures apply `LEAST(360, effective_interval * power(2, LEAST(consecutive_failures, 6)))` backoff—only auto-pausing when BOTH `consecutive_failures >= 6` AND `(NOW() - first_failing_at) >= INTERVAL '24 hours'`.

---

## 3. Codebase Map

- `packages/shared/src/types.ts` — Shared TypeBox schemas (`SourceExtractionModeSchema`, `SourceDefaultEntityTypeSchema`, `JobLaneSchema`), guided attribute keys, system attribute set
- `packages/shared/src/canonicalize.ts` — RFC 3986 + Google Alerts + Reddit URL normalizer, Windows-to-IANA TZID mapper, volatile affix stripper, local wall-clock `#item-` fragment minter
- `packages/shared/src/ical-grouping.ts` — Pre-write `.ics` `UID` & `RECURRENCE-ID` grouping logic
- `packages/shared/src/temporal.ts` — All-day inclusive clamping, recurring multi-week `ends_at` clamp, `expires_at` TTL rules, floating `Date.UTC` `rrule.js` + `exdate` expansion
- `packages/shared/src/ratchet.ts` — `canOneHopEnrich`, `atomicRatchetMerge`, `enforceAttributeKeyCap`, tag-independent `computeItemContentHash`
- `packages/shared/src/bayesian.ts` — Embedding prefixes, `L2_norm > 1e-6` assertion, Bayesian log-odds/sigmoid scorer, `computeClampedSourceAffinityZ`, Canopy merge/eviction/replay
- `packages/api/migrations/001..003_*.sql` & `packages/api/src/db/migrations.ts` — Versioned non-destructive SQL migrations (`001_baseline`, `002_system_settings_and_backoff`, `003_persistent_jobs_and_provenance`) & `pg_extension` preflight runner
- `packages/api/src/db/repositories/*.ts` — Typed SQL repositories (`bookmarks`, `feeds`, `interactions`, `items`, `jobs`, `logs`, `settings`, `sources`, `tags`)
- `packages/api/src/routes/*.ts` & `packages/api/src/{app,index,export-openapi}.ts` — Modular Fastify OpenAPI 3.1 route plugins (`bookmarks`, `feeds`, `health`, `jobs`, `settings`, `sources`, `tags`, `webhooks`, `utils`), daemon entrypoint, and offline `openapi.json` exporter
- `packages/api/src/security/{ssrf-guard,auth}.ts` — Native `node:http`/`https` 3-layer outbound SSRF guard, raster MIME image fetcher, constant-time Bearer token & raw-Buffer `X-Miniflux-Signature` HMAC verifier
- `packages/api/src/services/feed-sql.ts` — Dynamic parameterized SQL compiler (`assertValidParameterizedSql`) for Feed Stream (`z_source` + `item_sources`), Alerts (`z_jitter = 0` + 5% price-drop re-alert), Calendar Grid, and 9-stage Filter Funnel (`after_sources`)
- `packages/api/src/services/{ollama,ollama-pause,image-dhash,ical-parser,external-clients,geocoder/*}.ts` — Service adapters (`OllamaPauseController`, `PhotonProvider`/`NominatimProvider` cached geocoder, `10s` SearXNG throttle, `sharp` 9x8 `dHash`, `AbortSignal` socket plumbing)
- `packages/api/src/workers/{job-manager,pipeline,item-persister,rule-verifier,alerts,scout,maintenance,scheduler,source-backoff,pipeline-helpers}.ts` & `workers/ingestors/{rss,ical,scrape}-ingestor.ts` — 2-lane persistent `JobManager` (`io` + `gpu`), modular ingestion workers, `fast_rss` vs `llm_extract`, `item_sources` provenance persister, rule verifier, decoupled scout, and hourly/nightly maintenance
- `packages/api/test/{helpers/pglite-db,*}.test.ts` — Offline unit/route tests plus real WASM PostgreSQL + `pgvector` + `PostGIS` migration, repository, queue, `fast_rss`, and provenance contract tests
- `packages/web/src/lib/api/{openapi-types,client}.ts` — Generated OpenAPI 3.1 TypeScript definitions and typed fetch client
- `packages/web/src/lib/{ui-helpers,url-state,stream-state,job-poller,map-config,pipeline-stages}.ts` — Pure form coercion, tag/source filtering, optimistic stream triage & undo state, conditional job poller, SvelteKit URL state helpers, CARTO Dark Matter tile config, and pipeline stage metadata
- `packages/web/src/routes/**` & `packages/web/src/lib/components/*.svelte` — SSR-preloaded SvelteKit routes and decomposed Svelte 5 runes UI components (`ItemCard`, `CalendarView`, `MapView`, `FilterFunnelView`, `FeedEditorForm`, `FunnelAndFeedBuilder`, `TagMultiSelect`, `SourceMultiSelect`, `InfoTooltip`, `BookmarksView`, `SemanticTagsPanel`, `SourcesManagerPanel`, `TagsAndSourcesView`, `LiveJobsPanel`, `HealthOverviewCards`, `PipelineStageFunnel`, `SystemHealthView`)
- `scripts/build-deb.sh`, `packaging/paintel-{api,web}/`, & `.github/workflows/apt-repo.yml` — Rootless `.deb` staging (`< 95 MB` guard, bundled `/opt/paintel-api/migrations/*.sql`), `DEBIAN/conffiles`, `DEBIAN/postinst` `CHANGE_ME` guard, and signed SHA512 GitHub Pages `gh-pages` APT repository workflow

---

## 4. Mandatory Workflow & Verification Checklist for Future Changes

1. **Test-Driven Changes:** Add or update unit/integration tests in `packages/*/test/*.test.ts` first, watch the test fail (`npx vitest run <file>`), then implement minimal code to pass.
2. **Regenerate OpenAPI Types After API Schema Edits:**
   ```bash
   npm run build:api && npm run generate:openapi
   ```
3. **Full Quality Gate Before Committing or Packaging:**
   ```bash
   npm test
   npm run typecheck
   npm run build
   npm run build:deb
   ```
4. **Verify `.deb` Archive Integrity When Touching `packaging/` or `dependencies`:**
   - Check `dpkg-deb -I dist-deb/paintel-api_<ver>_amd64.deb` and `paintel-web_<ver>_amd64.deb`.
   - Confirm `DEBIAN/conffiles` lists `/etc/paintel/paintel-<svc>.env` with a leading `/`.
   - Confirm `DEBIAN/{postinst,prerm,postrm}` pass `sh -n` and retain mode `0755` with the `CHANGE_ME` first-install guard.
