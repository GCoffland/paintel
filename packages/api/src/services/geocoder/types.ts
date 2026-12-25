export interface GeoCoords {
  lat: number;
  lng: number;
}

export interface GeocoderResolveOptions {
  biasCoords?: GeoCoords | null;
  regionHint?: string | null;
  limit?: number;
}

export interface GeocoderProviderResult {
  lat: number;
  lng: number;
  formattedAddress: string | null;
  isApproximate: boolean;
}

export interface GeocoderProvider {
  readonly name: string;
  readonly minIntervalMs: number;
  resolve(
    query: string,
    options?: GeocoderResolveOptions,
    signal?: AbortSignal
  ): Promise<GeocoderProviderResult | null>;
}

export interface GeocodeResult {
  lat: number | null;
  lng: number | null;
  formattedAddress: string | null;
  approxLocation: boolean;
}

export class GeocoderHttpError extends Error {
  constructor(
    public readonly providerName: string,
    public readonly statusCode: number,
    detail = ''
  ) {
    super(
      `Geocoder provider "${providerName}" failed with HTTP ${statusCode}${detail ? `: ${detail}` : ''}`
    );
    this.name = 'GeocoderHttpError';
  }
}

const ZIP_RE = /\b\d{5}(?:-\d{4})?\b/;
const CITY_STATE_RE = /,\s*[A-Za-z .'-]{2,},\s*[A-Z]{2}\b/;
const TRAILING_STATE_RE = /\b(?:OR|WA|CA|NY|TX|IL|CO|AZ|NV|ID|MA|PA|FL|GA|NC|VA|OH|MI|MN|BC|ON)\s*$/;

function parseCoordinateScalar(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * Validates a (lat, lng) coordinate pair, treating empty inputs, partial pairs,
 * out-of-range values, and (0, 0) ("Null Island") as null.
 */
export function normalizeCoordinates(lat: unknown, lng: unknown): GeoCoords | null {
  const parsedLat = parseCoordinateScalar(lat);
  const parsedLng = parseCoordinateScalar(lng);
  if (parsedLat === null || parsedLng === null) return null;
  if (parsedLat < -90 || parsedLat > 90) return null;
  if (parsedLng < -180 || parsedLng > 180) return null;
  if (Math.abs(parsedLat) < 1e-6 && Math.abs(parsedLng) < 1e-6) return null;
  return { lat: parsedLat, lng: parsedLng };
}

export function normalizeAddressKey(address: string): string {
  return String(address ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Appends regionHint only when the query does not already contain a city/state or postal code.
 */
export function buildGeocodeQueryAddress(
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
