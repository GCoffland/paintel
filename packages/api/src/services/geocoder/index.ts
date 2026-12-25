import type { ApiConfig } from '../../config.js';
import type { DbPoolLike } from '../../db/pool.js';
import { GeocoderService } from './geocoder-service.js';
import { NominatimProvider, buildViewboxParam } from './nominatim-provider.js';
import { PhotonProvider, formatPhotonAddress } from './photon-provider.js';
import {
  GeocoderHttpError,
  buildGeocodeQueryAddress,
  normalizeAddressKey,
  normalizeCoordinates,
  type GeoCoords,
  type GeocodeResult,
  type GeocoderProvider,
  type GeocoderProviderResult,
  type GeocoderResolveOptions,
} from './types.js';

export function createGeocoderProvider(config: ApiConfig): GeocoderProvider {
  if (config.geocoderProvider === 'nominatim') {
    return new NominatimProvider({
      baseUrl: config.geocoderUrl || config.nominatimUrl,
      userAgent: config.geocoderUserAgent || config.nominatimUserAgent,
      apiKey: config.geocoderApiKey,
    });
  }
  return new PhotonProvider({
    baseUrl: config.geocoderUrl,
    userAgent: config.geocoderUserAgent,
    apiKey: config.geocoderApiKey,
  });
}

export function createGeocoderService(
  pool: DbPoolLike,
  config: ApiConfig,
  providerOverride?: GeocoderProvider
): GeocoderService {
  return new GeocoderService(pool, providerOverride ?? createGeocoderProvider(config));
}

export {
  GeocoderHttpError,
  GeocoderService,
  NominatimProvider,
  PhotonProvider,
  buildGeocodeQueryAddress,
  buildViewboxParam,
  formatPhotonAddress,
  normalizeAddressKey,
  normalizeCoordinates,
  type GeoCoords,
  type GeocodeResult,
  type GeocoderProvider,
  type GeocoderProviderResult,
  type GeocoderResolveOptions,
};
