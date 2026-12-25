import { composeAbortSignal, throwIfAborted } from '../../workers/job-manager.js';
import {
  GeocoderHttpError,
  normalizeCoordinates,
  type GeocoderProvider,
  type GeocoderProviderResult,
  type GeocoderResolveOptions,
} from './types.js';

interface PhotonFeatureProperties {
  name?: string;
  housenumber?: string;
  street?: string;
  city?: string;
  locality?: string;
  district?: string;
  county?: string;
  state?: string;
  postcode?: string;
  country?: string;
  type?: string;
}

interface PhotonFeatureCollection {
  type?: string;
  features?: Array<{
    geometry?: {
      type?: string;
      coordinates?: [number, number] | number[];
    };
    properties?: PhotonFeatureProperties;
  }>;
}

export interface PhotonProviderConfig {
  baseUrl?: string;
  userAgent?: string;
  apiKey?: string;
  minIntervalMs?: number;
}

const BROAD_ADMIN_TYPES = new Set(['city', 'district', 'county', 'state', 'country']);
const STARTS_WITH_HOUSE_NUMBER_RE = /^\d+\s+[A-Za-z0-9]/;

export function formatPhotonAddress(props?: PhotonFeatureProperties): string | null {
  if (!props) return null;
  const parts: string[] = [];
  const streetLine = [props.housenumber, props.street].filter(Boolean).join(' ').trim();
  const city = props.city || props.locality || props.district || '';

  if (
    props.name &&
    props.name !== streetLine &&
    props.name !== props.street &&
    props.name !== city
  ) {
    parts.push(props.name);
  }
  if (streetLine) parts.push(streetLine);
  if (city) parts.push(city);
  if (props.state) parts.push(props.state);
  if (props.postcode) parts.push(props.postcode);
  if (props.country) parts.push(props.country);

  const joined = parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(', ');
  return joined || null;
}

function normalizePhotonEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (/\/api$/i.test(trimmed)) {
    return `${trimmed}/`;
  }
  return `${trimmed}/api/`;
}

/**
 * Elasticsearch-backed Photon OSM geocoder adapter (default: https://photon.komoot.io/api/).
 * Natively handles fuzzy addresses, venue prefixes, and suite/unit numbers with location bias.
 */
export class PhotonProvider implements GeocoderProvider {
  public readonly name = 'photon';
  public readonly minIntervalMs: number;
  private readonly endpointUrl: string;
  private readonly userAgent: string;
  private readonly apiKey: string;

  constructor(cfg: PhotonProviderConfig = {}) {
    this.endpointUrl = normalizePhotonEndpoint(
      cfg.baseUrl || 'https://photon.komoot.io/api/'
    );
    this.userAgent = cfg.userAgent || 'paintel/0.1.4';
    this.apiKey = cfg.apiKey || '';
    this.minIntervalMs = cfg.minIntervalMs ?? 1000;
  }

  async resolve(
    query: string,
    options?: GeocoderResolveOptions,
    signal?: AbortSignal
  ): Promise<GeocoderProviderResult | null> {
    throwIfAborted(signal);
    const q = query.trim();
    if (!q) return null;

    const url = new URL(this.endpointUrl);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(options?.limit ?? 1));

    const bias = options?.biasCoords
      ? normalizeCoordinates(options.biasCoords.lat, options.biasCoords.lng)
      : null;
    if (bias) {
      url.searchParams.set('lat', bias.lat.toFixed(5));
      url.searchParams.set('lon', bias.lng.toFixed(5));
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

    const payload = (await res.json()) as PhotonFeatureCollection;
    const features = Array.isArray(payload?.features) ? payload.features : [];
    if (features.length === 0) {
      return null;
    }

    const first = features[0];
    const coordsArr = first.geometry?.coordinates;
    if (!Array.isArray(coordsArr) || coordsArr.length < 2) {
      return null;
    }

    // GeoJSON Point coordinates are [longitude, latitude]
    const coords = normalizeCoordinates(coordsArr[1], coordsArr[0]);
    if (!coords) {
      return null;
    }

    const featureType = (first.properties?.type ?? '').toLowerCase();
    const isApproximate =
      STARTS_WITH_HOUSE_NUMBER_RE.test(q) &&
      BROAD_ADMIN_TYPES.has(featureType) &&
      !first.properties?.street;

    return {
      lat: coords.lat,
      lng: coords.lng,
      formattedAddress: formatPhotonAddress(first.properties),
      isApproximate,
    };
  }
}
