import pLimit from 'p-limit';
import type { DbPoolLike } from '../../db/pool.js';
import {
  abortableSleep,
  isAbortError,
  throwIfAborted,
} from '../../workers/job-manager.js';
import {
  buildGeocodeQueryAddress,
  normalizeAddressKey,
  normalizeCoordinates,
  type GeocodeResult,
  type GeocoderProvider,
} from './types.js';

/**
 * Provider-agnostic GeocoderService wrapping any GeocoderProvider adapter with:
 * - PostgreSQL `geocache` lookup & persistence (caching authoritative HTTP 200 outcomes only)
 * - Null-Island `(0, 0)` rejection on inputs, cached rows, and provider outputs
 * - Per-provider `p-limit(1)` + `provider.minIntervalMs` rate limiting with AbortSignal support
 */
export class GeocoderService {
  private readonly mutex = pLimit(1);
  private lastRequestMs = 0;

  constructor(
    private readonly pool: DbPoolLike,
    public readonly provider: GeocoderProvider
  ) {}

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
    const addrStr =
      typeof params.locationAddress === 'string' ? params.locationAddress.trim() : '';
    const nameStr =
      typeof params.locationName === 'string' ? params.locationName.trim() : '';
    const rawCandidate = addrStr || nameStr || '';
    const fallbackCoords = normalizeCoordinates(params.defaultLat, params.defaultLng);

    if (!rawCandidate) {
      if (fallbackCoords) {
        return {
          lat: fallbackCoords.lat,
          lng: fallbackCoords.lng,
          formattedAddress: null,
          approxLocation: true,
        };
      }
      return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
    }

    const queryText = buildGeocodeQueryAddress(rawCandidate, params.regionHint);
    const addressKey = normalizeAddressKey(queryText);

    // 1. Check PostgreSQL geocache first (ignoring any legacy poisoned (0, 0) rows)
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
      const cachedCoords = normalizeCoordinates(row.lat, row.lng);
      if (cachedCoords) {
        return {
          lat: cachedCoords.lat,
          lng: cachedCoords.lng,
          formattedAddress: row.formatted_address,
          approxLocation: false,
        };
      }
      // Only honor negative-cache retry_after when row was a genuine empty lookup (not poisoned (0, 0))
      const wasPoisonedZero =
        row.lat !== null &&
        row.lng !== null &&
        Number(row.lat) === 0 &&
        Number(row.lng) === 0;
      if (!wasPoisonedZero && row.retry_after && Date.parse(row.retry_after) > Date.now()) {
        if (fallbackCoords) {
          return {
            lat: fallbackCoords.lat,
            lng: fallbackCoords.lng,
            formattedAddress: null,
            approxLocation: true,
          };
        }
        return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
      }
    }

    // 2. Rate-limited provider lookup (caches authoritative HTTP 200 outcomes ONLY)
    let resolved:
      | { status: 'hit'; lat: number; lng: number; formattedAddress: string | null; isApproximate: boolean }
      | { status: 'empty_200' }
      | { status: 'transient_error' };

    try {
      resolved = await this.mutex(async () => {
        throwIfAborted(signal);
        const minDelay = this.provider.minIntervalMs;
        if (minDelay > 0 && this.lastRequestMs > 0) {
          const elapsed = Date.now() - this.lastRequestMs;
          if (elapsed < minDelay) {
            await abortableSleep(minDelay - elapsed, signal);
          }
        }

        let hit;
        try {
          hit = await this.provider.resolve(
            queryText,
            {
              biasCoords: fallbackCoords,
              regionHint: params.regionHint ?? null,
              limit: 1,
            },
            signal
          );
        } finally {
          this.lastRequestMs = Date.now();
        }

        const validCoords = hit ? normalizeCoordinates(hit.lat, hit.lng) : null;
        if (!hit || !validCoords) {
          await this.pool.query(
            `INSERT INTO geocache (address_key, formatted_address, coords, retry_after)
             VALUES ($1::text, NULL, NULL, NOW() + INTERVAL '30 days')
             ON CONFLICT (address_key) DO UPDATE
               SET coords = NULL, retry_after = NOW() + INTERVAL '30 days'`,
            [addressKey]
          );
          return { status: 'empty_200' as const };
        }

        const wkt = `POINT(${validCoords.lng} ${validCoords.lat})`;
        await this.pool.query(
          `INSERT INTO geocache (address_key, formatted_address, coords, retry_after)
           VALUES ($1::text, $2::text, ST_GeogFromText($3::text)::geography, NULL)
           ON CONFLICT (address_key) DO UPDATE
             SET formatted_address = EXCLUDED.formatted_address,
                 coords = EXCLUDED.coords,
                 retry_after = NULL`,
          [addressKey, hit.formattedAddress, wkt]
        );

        return {
          status: 'hit' as const,
          lat: validCoords.lat,
          lng: validCoords.lng,
          formattedAddress: hit.formattedAddress,
          isApproximate: hit.isApproximate,
        };
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      // Non-200 HTTP status or network error: NEVER cache in geocache!
      resolved = { status: 'transient_error' };
    }

    if (resolved.status === 'hit') {
      return {
        lat: resolved.lat,
        lng: resolved.lng,
        formattedAddress: resolved.formattedAddress,
        approxLocation: resolved.isApproximate,
      };
    }

    if (fallbackCoords) {
      return {
        lat: fallbackCoords.lat,
        lng: fallbackCoords.lng,
        formattedAddress: null,
        approxLocation: true,
      };
    }
    return { lat: null, lng: null, formattedAddress: null, approxLocation: false };
  }
}
