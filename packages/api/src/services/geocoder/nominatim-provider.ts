import { composeAbortSignal, throwIfAborted } from '../../workers/job-manager.js';
import {
  GeocoderHttpError,
  normalizeCoordinates,
  type GeocoderProvider,
  type GeocoderProviderResult,
  type GeocoderResolveOptions,
} from './types.js';

export interface NominatimProviderConfig {
  baseUrl?: string;
  userAgent?: string;
  apiKey?: string;
  minIntervalMs?: number;
}

/**
 * Formats Nominatim viewbox=left,top,right,bottom (±0.5 deg lon/lat around bias coordinates).
 */
export function buildViewboxParam(lat: number, lng: number, delta = 0.5): string {
  const left = (lng - delta).toFixed(4);
  const top = (lat + delta).toFixed(4);
  const right = (lng + delta).toFixed(4);
  const bottom = (lat - delta).toFixed(4);
  return `${left},${top},${right},${bottom}`;
}

/**
 * Isolated Nominatim OSM geocoder adapter (1 req / 2s polite rate limit).
 */
export class NominatimProvider implements GeocoderProvider {
  public readonly name = 'nominatim';
  public readonly minIntervalMs: number;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly apiKey: string;

  constructor(cfg: NominatimProviderConfig = {}) {
    this.baseUrl = (cfg.baseUrl || 'https://nominatim.openstreetmap.org').replace(
      /\/+$/,
      ''
    );
    this.userAgent = cfg.userAgent || 'paintel/0.1.4';
    this.apiKey = cfg.apiKey || '';
    this.minIntervalMs = cfg.minIntervalMs ?? 2000;
  }

  async resolve(
    query: string,
    options?: GeocoderResolveOptions,
    signal?: AbortSignal
  ): Promise<GeocoderProviderResult | null> {
    throwIfAborted(signal);
    const q = query.trim();
    if (!q) return null;

    const url = new URL(`${this.baseUrl}/search`);
    url.searchParams.set('q', q);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', String(options?.limit ?? 1));

    const bias = options?.biasCoords
      ? normalizeCoordinates(options.biasCoords.lat, options.biasCoords.lng)
      : null;
    if (bias) {
      url.searchParams.set('viewbox', buildViewboxParam(bias.lat, bias.lng));
      url.searchParams.set('bounded', '0');
    }

    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await fetch(url.toString(), {
      method: 'GET',
      headers,
      signal: composeAbortSignal(10_000, signal),
    });

    if (res.status !== 200) {
      const errText = await res.text().catch(() => '');
      throw new GeocoderHttpError(this.name, res.status, errText.slice(0, 200));
    }

    const results = (await res.json()) as Array<{
      lat?: string | number;
      lon?: string | number;
      display_name?: string;
    }>;

    if (!Array.isArray(results) || results.length === 0) {
      return null;
    }

    const hit = results[0];
    const coords = normalizeCoordinates(hit.lat, hit.lon);
    if (!coords) {
      return null;
    }

    return {
      lat: coords.lat,
      lng: coords.lng,
      formattedAddress: hit.display_name ?? null,
      isApproximate: false,
    };
  }
}
