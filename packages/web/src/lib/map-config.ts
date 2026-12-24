import type { TileLayerOptions } from 'leaflet';

export interface PaintelTileLayerConfig {
  url: string;
  options: TileLayerOptions & {
    referrerPolicy: ReferrerPolicy;
  };
}

export const DEFAULT_MAP_TILE_CONFIG: PaintelTileLayerConfig = {
  url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
  options: {
    subdomains: 'abcd',
    maxZoom: 20,
    attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    referrerPolicy: 'strict-origin-when-cross-origin',
  },
};
