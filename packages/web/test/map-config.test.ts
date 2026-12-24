import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { DEFAULT_MAP_TILE_CONFIG } from '../src/lib/map-config.js';

describe('Hotspots Map CARTO Dark Matter Tile Config & Scoped Referrer Policy', () => {
  it('configures CARTO Dark Matter basemap with abcd subdomains and strict-origin-when-cross-origin referrerPolicy', () => {
    expect(DEFAULT_MAP_TILE_CONFIG.url).toBe(
      'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
    );
    expect(DEFAULT_MAP_TILE_CONFIG.options.subdomains).toBe('abcd');
    expect(DEFAULT_MAP_TILE_CONFIG.options.attribution).toBe(
      '&copy; OpenStreetMap contributors &copy; CARTO'
    );
    expect(DEFAULT_MAP_TILE_CONFIG.options.referrerPolicy).toBe(
      'strict-origin-when-cross-origin'
    );
  });

  it('wires DEFAULT_MAP_TILE_CONFIG into MapView.svelte without tile.openstreetmap.org or CSS tile inversion, and scopes no-referrer strictly to item images', () => {
    const webRoot = resolve(import.meta.dirname, '..');
    const appHtml = readFileSync(resolve(webRoot, 'src/app.html'), 'utf8');
    const appCss = readFileSync(resolve(webRoot, 'src/app.css'), 'utf8');
    const mapView = readFileSync(
      resolve(webRoot, 'src/lib/components/MapView.svelte'),
      'utf8'
    );
    const itemCard = readFileSync(
      resolve(webRoot, 'src/lib/components/ItemCard.svelte'),
      'utf8'
    );
    const bookmarksView = readFileSync(
      resolve(webRoot, 'src/lib/components/BookmarksView.svelte'),
      'utf8'
    );

    expect(appHtml).not.toMatch(/name=["']referrer["']\s+content=["']no-referrer["']/i);
    expect(mapView).toContain('DEFAULT_MAP_TILE_CONFIG');
    expect(mapView).not.toContain('tile.openstreetmap.org');
    expect(appCss).not.toContain('invert(100%)');

    // External item <img> tags remain explicitly scoped with referrerpolicy="no-referrer"
    expect(mapView).toContain('referrerpolicy="no-referrer"');
    expect(itemCard).toContain('referrerpolicy="no-referrer"');
    expect(bookmarksView).toContain('referrerpolicy="no-referrer"');
  });
});
