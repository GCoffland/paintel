import pLimit from 'p-limit';
import type { ApiConfig } from '../config.js';
import type { DbPoolLike } from '../db/pool.js';
import {
  abortableSleep,
  composeAbortSignal,
  throwIfAborted,
} from '../workers/job-manager.js';

const ZIP_RE = /\b\d{5}(?:-\d{4})?\b/;
const CITY_STATE_RE = /,\s*[A-Za-z .'-]{2,},\s*[A-Z]{2}\b/;
const TRAILING_STATE_RE = /\b(?:OR|WA|CA|NY|TX|IL|CO|AZ|NV|ID|MA|PA|FL|GA|NC|VA|OH|MI|MN|BC|ON)\s*$/;

export function normalizeAddressKey(address: string): string {
  return String(address ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Never appends region_hint if the address already includes a city/state or ZIP code.
 */
export function buildNominatimQueryAddress(
  rawAddress: string,
  regionHint?: string | null
): string {
  const addr = String(rawAddress ?? '').trim().replace(/\s+/g, ' ');
  const hint = typeof regionHint === 'string' ? regionHint.trim() : '';
  if (!hint) return addr;
  if (addr.toLowerCase().includes(hint.toLowerCase())) return addr;
  if (ZIP_RE.test(addr) || CITY_STATE_RE.test(addr) || TRAILING_STATE_RE.test(addr)) {
    return addr;
  }
  return `${addr}, ${hint}`;
}

/**
 * Formats Nominatim viewbox=left,top,right,bottom (±0.5 deg lon/lat around default_coords).
 */
export function buildViewboxParam(lat: number, lng: number, delta = 0.5): string {
  const left = (lng - delta).toFixed(4);
  const top = (lat + delta).toFixed(4);
  const right = (lng + delta).toFixed(4);
  const bottom = (lat - delta).toFixed(4);
  return `${left},${top},${right},${bottom}`;
}

export interface GeocodeResult {
  lat: number | null;
  lng: number | null;
  formattedAddress: string | null;
  approxLocation: boolean;
}

/**
 * Single p-limit(1) + 2000ms delay queue Nominatim geocoder backed by PostgreSQL `geocache`.
 * Caches HTTP 200 responses only; falls back to source.default_coords (approx_location = true)
 * when address is missing or Nominatim returns 200 OK [].
 */
export class NominatimGeocoder {
  private readonly mutex = pLimit(1);
  private lastRequestMs = 0;
  private readonly minDelayMs: number;

  constructor(
    private readonly pool: DbPoolLike,
    private readonly config: ApiConfig,
    minDelayMs = 2000
  ) {
    this.minDelayMs = minDelayMs;
  }

  async geocode(
    params: {
      locationAddress: string | null;
      locationName: string | null;
      regionHint?: string | null;
      defaultLat?: number | null;
      defaultLng?: number | null;
    },
    signal?: AbortSignal
  ): Promise<GeocodeResult> {
    throwIfAborted(signal);
    const addrStr = typeof params.locationAddress === 'string' ? params.locationAddress.trim() : '';
    const nameStr = typeof params.locationName === 'string' ? params.locationName.trim() : '';
    const rawCandidate = addrStr || nameStr || '';
    const hasFallback =
      params.defaultLat !== null &&
      params.defaultLat !== undefined &&
      params.defaultLng !== null &&
      params.defaultLng !== undefined;

    if (!rawCandidate) {
      if (hasFallback) {
        return {
          lat: Number(params.defaultLat),
          lng: Number(params.defaultLng),
          formattedAddress: null,
          approxLocation: true,
        };
      }
      return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
    }

    const queryText = buildNominatimQueryAddress(rawCandidate, params.regionHint);
    const addressKey = normalizeAddressKey(queryText);

    // 1. Check PostgreSQL geocache first
    const cached = await this.pool.query<{
      formatted_address: string | null;
      lat: number | null;
      lng: number | null;
      retry_after: string | null;
    }>(
      `SELECT
         formatted_address,
         CASE WHEN coords IS NOT NULL THEN ST_Y(coords::geometry) ELSE NULL END AS lat,
         CASE WHEN coords IS NOT NULL THEN ST_X(coords::geometry) ELSE NULL END AS lng,
         retry_after
       FROM geocache
       WHERE address_key = $1::text`,
      [addressKey]
    );

    if (cached.rows.length > 0) {
      const row = cached.rows[0];
      if (row.lat !== null && row.lng !== null) {
        return {
          lat: Number(row.lat),
          lng: Number(row.lng),
          formattedAddress: row.formatted_address,
          approxLocation: false,
        };
      }
      if (row.retry_after && Date.parse(row.retry_after) > Date.now()) {
        if (hasFallback) {
          return {
            lat: Number(params.defaultLat),
            lng: Number(params.defaultLng),
            formattedAddress: null,
            approxLocation: true,
          };
        }
        return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
      }
    }

    // 2. Rate-limited Nominatim HTTP lookup (1 req / 2s global mutex)
    const fetched = await this.mutex(async () => {
      throwIfAborted(signal);
      const elapsed = Date.now() - this.lastRequestMs;
      if (elapsed < this.minDelayMs) {
        await abortableSleep(this.minDelayMs - elapsed, signal);
      }

      const url = new URL(`${this.config.nominatimUrl}/search`);
      url.searchParams.set('q', queryText);
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('limit', '1');
      if (hasFallback) {
        url.searchParams.set(
          'viewbox',
          buildViewboxParam(Number(params.defaultLat), Number(params.defaultLng))
        );
        url.searchParams.set('bounded', '0');
      }

      const res = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'User-Agent': this.config.nominatimUserAgent,
          Accept: 'application/json',
        },
        signal: composeAbortSignal(10_000, signal),
      });
      this.lastRequestMs = Date.now();

      // Cache HTTP 200 ONLY!
      if (res.status !== 200) {
        return null;
      }

      const results = (await res.json()) as Array<{
        lat?: string;
        lon?: string;
        display_name?: string;
      }>;

      if (!Array.isArray(results) || results.length === 0) {
        await this.pool.query(
          `INSERT INTO geocache (address_key, formatted_address, coords, retry_after)
           VALUES ($1::text, NULL, NULL, NOW() + INTERVAL '30 days')
           ON CONFLICT (address_key) DO UPDATE
             SET coords = NULL, retry_after = NOW() + INTERVAL '30 days'`,
          [addressKey]
        );
        return { empty200: true as const };
      }

      const hit = results[0];
      const lat = Number(hit.lat);
      const lng = Number(hit.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return { empty200: true as const };
      }

      const wkt = `POINT(${lng} ${lat})`;
      await this.pool.query(
        `INSERT INTO geocache (address_key, formatted_address, coords, retry_after)
         VALUES ($1::text, $2::text, ST_GeogFromText($3::text)::geography, NULL)
         ON CONFLICT (address_key) DO UPDATE
           SET formatted_address = EXCLUDED.formatted_address,
               coords = EXCLUDED.coords,
               retry_after = NULL`,
        [addressKey, hit.display_name ?? null, wkt]
      );

      return {
        empty200: false as const,
        lat,
        lng,
        formattedAddress: hit.display_name ?? null,
      };
    });

    if (fetched && !fetched.empty200) {
      return {
        lat: fetched.lat,
        lng: fetched.lng,
        formattedAddress: fetched.formattedAddress,
        approxLocation: false,
      };
    }

    if (hasFallback) {
      return {
        lat: Number(params.defaultLat),
        lng: Number(params.defaultLng),
        formattedAddress: null,
        approxLocation: true,
      };
    }
    return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
  }
}
