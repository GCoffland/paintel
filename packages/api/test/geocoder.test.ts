import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { loadApiConfig } from '../src/config.js';
import type { DbPoolLike } from '../src/db/pool.js';
import { assertValidParameterizedSql } from '../src/services/feed-sql.js';
import { buildExtractionJsonSchema } from '../src/services/ollama.js';
import { PipelineEngine } from '../src/workers/pipeline.js';
import {
  GeocoderHttpError,
  GeocoderService,
  NominatimProvider,
  PhotonProvider,
  createGeocoderProvider,
  normalizeCoordinates,
  type GeocoderProvider,
  type GeocoderProviderResult,
  type GeocoderResolveOptions,
} from '../src/services/geocoder/index.js';

describe('Decoupled GeocoderProvider Architecture & Null-Island Guard', () => {
  it('rejects (0, 0) Null Island, empty strings, NaN, and out-of-range coordinates', () => {
    expect(normalizeCoordinates(0, 0)).toBeNull();
    expect(normalizeCoordinates('0', '0')).toBeNull();
    expect(normalizeCoordinates('', '')).toBeNull();
    expect(normalizeCoordinates(null, null)).toBeNull();
    expect(normalizeCoordinates(undefined, undefined)).toBeNull();
    expect(normalizeCoordinates(47.8107, null)).toBeNull();
    expect(normalizeCoordinates(95, -122.3774)).toBeNull();
    expect(normalizeCoordinates(47.8107, -185)).toBeNull();

    expect(normalizeCoordinates(47.8107, -122.3774)).toEqual({
      lat: 47.8107,
      lng: -122.3774,
    });
  });

  it('defaults config to photon provider and honors GEOCODER_PROVIDER, GEOCODER_URL, and GEOCODER_API_KEY', () => {
    const defaultCfg = loadApiConfig({});
    expect(defaultCfg.geocoderProvider).toBe('photon');
    expect(defaultCfg.geocoderUrl).toBe('https://photon.komoot.io/api');

    const defaultProvider = createGeocoderProvider(defaultCfg);
    expect(defaultProvider.name).toBe('photon');
    expect(defaultProvider.minIntervalMs).toBe(1000);

    const nomCfg = loadApiConfig({
      GEOCODER_PROVIDER: 'nominatim',
      GEOCODER_URL: 'https://nominatim.example.org/',
      GEOCODER_API_KEY: 'test-token',
    });
    expect(nomCfg.geocoderProvider).toBe('nominatim');
    expect(nomCfg.geocoderUrl).toBe('https://nominatim.example.org');
    expect(nomCfg.geocoderApiKey).toBe('test-token');

    const nomProvider = createGeocoderProvider(nomCfg);
    expect(nomProvider.name).toBe('nominatim');
    expect(nomProvider.minIntervalMs).toBe(2000);
  });

  it('parses Photon GeoJSON [lon, lat] responses, sends lat/lon bias + User-Agent, and distinguishes HTTP 200 empty from HTTP 503', async () => {
    const seenRequests: Array<{ url: string; userAgent: string | undefined; auth: string | undefined }> = [];
    let nextStatus = 200;
    let nextBody: unknown = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: [-122.3774, 47.8107],
          },
          properties: {
            name: 'Edmonds Center for the Arts',
            housenumber: '410',
            street: '4th Avenue North',
            city: 'Edmonds',
            state: 'Washington',
            postcode: '98020',
            country: 'United States',
            type: 'house',
          },
        },
      ],
    };

    const server = createServer((req, res) => {
      seenRequests.push({
        url: req.url ?? '',
        userAgent: req.headers['user-agent'],
        auth: req.headers.authorization,
      });
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(nextBody));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    try {
      const photon = new PhotonProvider({
        baseUrl: `http://127.0.0.1:${port}/api/`,
        userAgent: 'paintel-test/0.1.4',
        apiKey: 'optional-key',
      });

      const hit = await photon.resolve('410 4th Ave N, Edmonds, WA', {
        biasCoords: { lat: 47.81, lng: -122.37 },
      });
      expect(hit).not.toBeNull();
      expect(hit?.lat).toBeCloseTo(47.8107, 4);
      expect(hit?.lng).toBeCloseTo(-122.3774, 4);
      expect(hit?.formattedAddress).toContain('410 4th Avenue North');
      expect(hit?.formattedAddress).toContain('Edmonds');
      expect(hit?.isApproximate).toBe(false);

      expect(seenRequests[0].userAgent).toBe('paintel-test/0.1.4');
      expect(seenRequests[0].auth).toBe('Bearer optional-key');
      expect(seenRequests[0].url).toContain('lat=47.81000');
      expect(seenRequests[0].url).toContain('lon=-122.37000');

      // Authoritative HTTP 200 empty FeatureCollection -> null
      nextBody = { type: 'FeatureCollection', features: [] };
      const emptyHit = await photon.resolve('Nonexistent Place XYZ');
      expect(emptyHit).toBeNull();

      // Transient HTTP 503 -> throws GeocoderHttpError so GeocoderService will NOT cache it
      nextStatus = 503;
      await expect(photon.resolve('Edmonds, WA')).rejects.toBeInstanceOf(GeocoderHttpError);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('caches authoritative HTTP 200 results in PostgreSQL geocache, skips caching non-200 errors, and ignores poisoned (0, 0) cache rows', async () => {
    const cacheStore = new Map<
      string,
      { formatted_address: string | null; lat: number | null; lng: number | null; retry_after: string | null }
    >();
    // Seed a poisoned (0, 0) cache entry to verify GeocoderService self-heals past it
    cacheStore.set('edmonds, washington, usa', {
      formatted_address: 'Null Island Poison',
      lat: 0,
      lng: 0,
      retry_after: null,
    });

    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);
        if (text.includes('SELECT') && text.includes('FROM geocache')) {
          const key = String(values[0]);
          const entry = cacheStore.get(key);
          return { rows: entry ? [entry] : [], rowCount: entry ? 1 : 0 } as any;
        }
        if (text.includes('INSERT INTO geocache')) {
          const key = String(values[0]);
          if (values.length === 1) {
            cacheStore.set(key, {
              formatted_address: null,
              lat: null,
              lng: null,
              retry_after: new Date(Date.now() + 86_400_000).toISOString(),
            });
          } else {
            const wkt = String(values[2]);
            const m = /^POINT\(([-\d.]+)\s+([-\d.]+)\)$/.exec(wkt);
            cacheStore.set(key, {
              formatted_address: (values[1] as string | null) ?? null,
              lng: m ? Number(m[1]) : null,
              lat: m ? Number(m[2]) : null,
              retry_after: null,
            });
          }
          return { rows: [], rowCount: 1 } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    let providerCalls = 0;
    let mode: 'hit' | 'empty200' | 'http503' = 'hit';
    const fakeProvider: GeocoderProvider = {
      name: 'mock-photon',
      minIntervalMs: 0,
      async resolve(
        _query: string,
        _options?: GeocoderResolveOptions
      ): Promise<GeocoderProviderResult | null> {
        providerCalls += 1;
        if (mode === 'http503') {
          throw new GeocoderHttpError('mock-photon', 503, 'Service Unavailable');
        }
        if (mode === 'empty200') {
          return null;
        }
        return {
          lat: 47.8107,
          lng: -122.3774,
          formattedAddress: 'Edmonds, Snohomish County, Washington, 98020, United States',
          isApproximate: false,
        };
      },
    };

    const service = new GeocoderService(pool, fakeProvider);

    // 1. Poisoned (0, 0) cache entry is ignored and overwritten with real coordinates
    const res1 = await service.geocode({
      locationAddress: 'Edmonds, Washington, USA',
      locationName: 'Edmonds, Washington, USA',
    });
    expect(providerCalls).toBe(1);
    expect(res1.lat).toBeCloseTo(47.8107, 4);
    expect(res1.lng).toBeCloseTo(-122.3774, 4);
    expect(res1.approxLocation).toBe(false);

    // 2. Second lookup hits PostgreSQL geocache without invoking provider
    const res2 = await service.geocode({
      locationAddress: 'Edmonds, Washington, USA',
      locationName: null,
    });
    expect(providerCalls).toBe(1);
    expect(res2.lat).toBeCloseTo(47.8107, 4);

    // 3. Transient HTTP 503 error is NOT cached in geocache and falls back to defaultLat/defaultLng
    mode = 'http503';
    const res3 = await service.geocode({
      locationAddress: '500 Pine St, Seattle, WA',
      locationName: null,
      defaultLat: 47.6062,
      defaultLng: -122.3321,
    });
    expect(providerCalls).toBe(2);
    expect(res3).toEqual({
      lat: 47.6062,
      lng: -122.3321,
      formattedAddress: null,
      approxLocation: true,
    });
    expect(cacheStore.has('500 pine st, seattle, wa')).toBe(false);

    // 4. Authoritative HTTP 200 empty response IS cached with retry_after
    mode = 'empty200';
    const res4 = await service.geocode({
      locationAddress: 'Unknown Mars Colony 99',
      locationName: null,
    });
    expect(providerCalls).toBe(3);
    expect(res4.lat).toBeNull();
    expect(cacheStore.get('unknown mars colony 99')?.retry_after).toBeTruthy();

    // Subsequent call within retry_after window skips provider
    await service.geocode({
      locationAddress: 'Unknown Mars Colony 99',
      locationName: null,
    });
    expect(providerCalls).toBe(3);

    // Verify NominatimProvider class also exports cleanly
    const nom = new NominatimProvider({
      baseUrl: 'https://nominatim.openstreetmap.org',
      userAgent: 'paintel-test/0.1.4',
    });
    expect(nom.name).toBe('nominatim');
    expect(nom.minIntervalMs).toBe(2000);
  });

  it('tightens location_address extraction schema description and self-heals POINT(0 0) feeds + NULL item coordinates', async () => {
    // 1. Tightened extraction schema description for location_address
    const schema = buildExtractionJsonSchema([]);
    const locAddrProp = (schema.properties as any).items.items.properties.location_address;
    expect(typeof locAddrProp.description).toBe('string');
    expect(locAddrProp.description.toLowerCase()).toContain('street');
    expect(locAddrProp.description.toLowerCase()).toContain('suite');

    // 2. Startup self-heal of feeds with POINT(0 0) + backfill of items with NULL location_coords
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const q = u.searchParams.get('q') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (q.includes('410 4th Ave N')) {
        res.end(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [-122.3751, 47.8132] },
                properties: {
                  housenumber: '410',
                  street: '4th Ave N',
                  city: 'Edmonds',
                  state: 'WA',
                  postcode: '98020',
                },
              },
            ],
          })
        );
        return;
      }
      if (q.includes('Edmonds')) {
        res.end(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [-122.3774, 47.8107] },
                properties: { city: 'Edmonds', state: 'Washington', country: 'United States' },
              },
            ],
          })
        );
        return;
      }
      res.end(JSON.stringify({ type: 'FeatureCollection', features: [] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    const feedCoordinateUpdates: Array<{ id: number; wkt: string | null }> = [];
    const itemCoordinateUpdates: Array<{ id: number; wkt: string }> = [];

    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);
        if (text.includes('FROM feeds') && text.includes('ST_X(center_coords::geometry)')) {
          return {
            rows: [
              {
                id: 7,
                slug: 'local-events',
                center_name: 'Edmonds, Washington, USA',
                is_zero_coords: true,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('UPDATE feeds') && text.includes('SET center_coords')) {
          feedCoordinateUpdates.push({
            id: Number(values[0]),
            wkt: (values[1] as string | null) ?? null,
          });
          return { rows: [], rowCount: 1 } as any;
        }
        if (
          text.includes('FROM items i') &&
          text.includes('i.location_coords IS NULL') &&
          text.includes("i.entity_type IN ('event', 'place', 'listing')")
        ) {
          return {
            rows: [
              {
                id: 301,
                entity_type: 'event',
                location_name: 'Edmonds Center for the Arts',
                location_address: '410 4th Ave N, Edmonds, WA 98020',
                region_hint: 'Edmonds, WA',
                default_lat: null,
                default_lng: null,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('UPDATE items') && text.includes('SET location_coords')) {
          itemCoordinateUpdates.push({
            id: Number(values[0]),
            wkt: String(values[1]),
          });
          return { rows: [], rowCount: 1 } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    try {
      const cfg = loadApiConfig({
        GEOCODER_PROVIDER: 'photon',
        GEOCODER_URL: `http://127.0.0.1:${port}/api/`,
      });
      const customProvider = new PhotonProvider({
        baseUrl: cfg.geocoderUrl,
        minIntervalMs: 0,
      });
      const pipeline = new PipelineEngine(pool, cfg, customProvider);

      const healedFeeds = await pipeline.selfHealFeedCenterCoords();
      expect(healedFeeds).toBe(1);
      expect(feedCoordinateUpdates).toEqual([
        { id: 7, wkt: 'POINT(-122.3774 47.8107)' },
      ]);

      const backfilledItems = await pipeline.backfillMissingItemGeocodes();
      expect(backfilledItems).toBe(1);
      expect(itemCoordinateUpdates).toEqual([
        { id: 301, wkt: 'POINT(-122.3751 47.8132)' },
      ]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
