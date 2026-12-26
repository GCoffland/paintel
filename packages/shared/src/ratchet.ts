import { createHash } from 'node:crypto';
import { canonicalizeUrl, isRedditHost } from './canonicalize.js';
import {
  GUIDED_ATTRIBUTE_KEYS,
  SYSTEM_ATTRIBUTE_KEYS,
  type EntityType,
  type ItemAttributes,
  type ItemRecordShape,
} from './types.js';

export interface OneHopCheckInput {
  isStub: boolean;
  existingIsLeafEnriched?: boolean;
  itemUrl: string;
  sourceUrl: string;
}

function isAuthWalledHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host === 'mail.google.com' ||
      host === 'fetlife.com' ||
      host.endsWith('.fetlife.com')
    );
  } catch {
    return false;
  }
}

export function canOneHopEnrich(input: OneHopCheckInput): boolean {
  if (!input.isStub) return false;
  if (input.existingIsLeafEnriched) return false;
  const canonicalSource = canonicalizeUrl(input.sourceUrl);
  const sourceBase = (canonicalSource ?? input.sourceUrl).split('#')[0];
  if (input.itemUrl.startsWith(`${sourceBase}#item-`) || input.itemUrl.includes('#item-')) {
    return false;
  }
  if (isRedditHost(input.itemUrl) || isAuthWalledHost(input.itemUrl)) {
    return false;
  }
  return true;
}

function normalizeIsoOrNull(val: string | null | undefined): string | null {
  if (!val) return null;
  const ms = Date.parse(val);
  return Number.isNaN(ms) ? val : new Date(ms).toISOString();
}

function normalizePrice(val: number | null | undefined): string | null {
  if (val === null || val === undefined || Number.isNaN(val)) return null;
  return Number(val).toFixed(2);
}

function canonicalizeAttributesForHash(attrs: ItemAttributes): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(attrs).sort();
  for (const k of keys) {
    const v = attrs[k];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      sorted[k] = [...v].map(String).sort();
    } else {
      sorted[k] = v;
    }
  }
  return sorted;
}

/**
 * Computes deterministic SHA-256 content_hash over canonicalized item fields
 * EXCLUDING `tags` per Section 4.B.3.
 */
export function computeItemContentHash(item: Omit<ItemRecordShape, 'content_hash'>): string {
  const summary = item.entity_type === 'media' ? null : item.summary ?? null;
  const isEvent = item.entity_type === 'event';
  const payload = [
    item.entity_type,
    item.title.trim(),
    summary,
    item.image_url ?? null,
    isEvent ? normalizeIsoOrNull(item.starts_at) : null,
    isEvent ? normalizeIsoOrNull(item.ends_at) : null,
    isEvent ? Boolean(item.is_all_day) : false,
    item.timezone || 'America/Los_Angeles',
    isEvent ? item.rrule ?? null : null,
    isEvent ? normalizeIsoOrNull(item.rrule_until) : null,
    item.location_name ?? null,
    item.location_address ?? null,
    Boolean(item.is_remote),
    normalizePrice(item.price),
    Boolean(item.is_free),
    canonicalizeAttributesForHash(item.attributes ?? {}),
    item.raw_text ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function enforceAttributeKeyCap(
  entityType: EntityType,
  attrs: ItemAttributes,
  maxOpenKeys = 8
): ItemAttributes {
  const out: ItemAttributes = {};
  const guided = new Set(GUIDED_ATTRIBUTE_KEYS[entityType] ?? []);

  // 1. Copy valid system keys first (exempt from <= 8 cap)
  for (const key of Object.keys(attrs)) {
    if (!SYSTEM_ATTRIBUTE_KEYS.has(key)) continue;
    const val = attrs[key];
    if (val === undefined || val === null || val === '') continue;
    if (key === 'exdates' || key === 'alternate_urls') {
      if (Array.isArray(val) && val.length > 0) {
        out[key] = Array.from(new Set(val.map(String).filter(Boolean))).sort();
      }
    } else {
      out[key] = val;
    }
  }

  // 2. Collect non-system scalar keys, prioritizing guided keys for entityType first
  const nonSystemKeys = Object.keys(attrs).filter((k) => {
    if (SYSTEM_ATTRIBUTE_KEYS.has(k)) return false;
    const v = attrs[k];
    return (
      v !== undefined &&
      v !== null &&
      v !== '' &&
      (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    );
  });

  nonSystemKeys.sort((a, b) => {
    const aGuided = guided.has(a) ? 0 : 1;
    const bGuided = guided.has(b) ? 0 : 1;
    if (aGuided !== bGuided) return aGuided - bGuided;
    return 0;
  });

  for (const key of nonSystemKeys.slice(0, maxOpenKeys)) {
    out[key] = attrs[key];
  }

  return out;
}

/**
 * Atomic Ratchet Merge (runs before Geocoding & /api/embed):
 * - Pairs (starts_at, ends_at, is_all_day) atomically; overwrites old when
 *   (new.is_leaf_enriched && !old.is_leaf_enriched) or (!new.is_all_day && old.is_all_day)
 * - Keeps longer raw_text; set-unions tags and array attributes (exdates, alternate_urls)
 * - Overwrites existing non-system scalar attribute keys only when (new.is_leaf_enriched && !old.is_leaf_enriched)
 * - Caps non-system open keys at <= 8
 * - Tracks price drops in attributes.previous_price and removes previous_price on price increases
 * - Forces starts_at = ends_at = rrule = rrule_until = null when merged.entity_type !== 'event'
 *   and summary = null when merged.entity_type === 'media'.
 */
export function atomicRatchetMerge(
  oldItem: ItemRecordShape,
  newItem: ItemRecordShape
): ItemRecordShape {
  const leafUpgrade = Boolean(newItem.is_leaf_enriched && !oldItem.is_leaf_enriched);
  const entity_type: EntityType = leafUpgrade ? newItem.entity_type : oldItem.entity_type;

  const scheduleUpgrade =
    (oldItem.starts_at === null && newItem.starts_at !== null) ||
    (leafUpgrade && newItem.starts_at !== null) ||
    (!newItem.is_all_day && oldItem.is_all_day && newItem.starts_at !== null);

  let starts_at = scheduleUpgrade ? newItem.starts_at : oldItem.starts_at;
  let ends_at = scheduleUpgrade ? newItem.ends_at : oldItem.ends_at;
  let is_all_day = scheduleUpgrade ? newItem.is_all_day : oldItem.is_all_day;
  const timezone = scheduleUpgrade
    ? newItem.timezone || oldItem.timezone
    : oldItem.timezone || newItem.timezone;
  let rrule =
    leafUpgrade && newItem.rrule !== null
      ? newItem.rrule
      : oldItem.rrule ?? newItem.rrule;
  let rrule_until =
    leafUpgrade && newItem.rrule_until !== null
      ? newItem.rrule_until
      : oldItem.rrule_until ?? newItem.rrule_until;

  const pickScalarText = (
    oldVal: string | null,
    newVal: string | null
  ): string | null => {
    const o = oldVal?.trim() || null;
    const n = newVal?.trim() || null;
    if (leafUpgrade && n) return n;
    return o ?? n;
  };

  const title =
    (leafUpgrade && newItem.title.trim()) || oldItem.title.trim() || newItem.title.trim();
  let summary = pickScalarText(oldItem.summary, newItem.summary);
  const image_url = pickScalarText(oldItem.image_url, newItem.image_url);
  const location_name = pickScalarText(oldItem.location_name, newItem.location_name);
  const location_address = pickScalarText(oldItem.location_address, newItem.location_address);

  const oldRawLen = oldItem.raw_text?.length ?? 0;
  const newRawLen = newItem.raw_text?.length ?? 0;
  const raw_text = newRawLen > oldRawLen ? newItem.raw_text : oldItem.raw_text;

  const tags = Array.from(
    new Set([...(oldItem.tags ?? []), ...(newItem.tags ?? [])].filter(Boolean))
  ).sort();

  // Merge attributes
  const mergedAttrs: ItemAttributes = {};
  const oldAttrs = oldItem.attributes ?? {};
  const newAttrs = newItem.attributes ?? {};

  // Set-union array attributes (exdates, alternate_urls)
  const exdates = Array.from(
    new Set([...(oldAttrs.exdates ?? []), ...(newAttrs.exdates ?? [])].filter(Boolean))
  ).sort();
  if (exdates.length > 0) mergedAttrs.exdates = exdates;

  const altUrls = Array.from(
    new Set(
      [...(oldAttrs.alternate_urls ?? []), ...(newAttrs.alternate_urls ?? [])].filter(Boolean)
    )
  ).sort();
  if (altUrls.length > 0) mergedAttrs.alternate_urls = altUrls;

  // Preserve/update system scalar attributes
  if (oldAttrs.approx_location !== undefined || newAttrs.approx_location !== undefined) {
    // If either has exact location (approx_location === false), keep exact; else true
    if (oldAttrs.approx_location === false || newAttrs.approx_location === false) {
      mergedAttrs.approx_location = false;
    } else if (oldAttrs.approx_location === true || newAttrs.approx_location === true) {
      mergedAttrs.approx_location = true;
    }
  }
  if (newAttrs.status || oldAttrs.status) {
    mergedAttrs.status = newAttrs.status ?? oldAttrs.status;
  }
  if (leafUpgrade && newAttrs.vibe) {
    mergedAttrs.vibe = newAttrs.vibe;
  } else if (oldAttrs.vibe || newAttrs.vibe) {
    mergedAttrs.vibe = oldAttrs.vibe ?? newAttrs.vibe;
  }

  // Merge non-system scalar keys: keep old keys, overwrite existing only on leafUpgrade
  for (const [k, v] of Object.entries(oldAttrs)) {
    if (SYSTEM_ATTRIBUTE_KEYS.has(k)) continue;
    if (v !== undefined && v !== null && v !== '') {
      mergedAttrs[k] = v;
    }
  }
  for (const [k, v] of Object.entries(newAttrs)) {
    if (SYSTEM_ATTRIBUTE_KEYS.has(k)) continue;
    if (v === undefined || v === null || v === '') continue;
    if (!(k in mergedAttrs) || leafUpgrade) {
      mergedAttrs[k] = v;
    }
  }

  // Price tracking
  let price: number | null = oldItem.price;
  if (oldAttrs.previous_price !== undefined) {
    mergedAttrs.previous_price = oldAttrs.previous_price;
  }
  if (oldItem.price !== null && newItem.price !== null) {
    if (newItem.price < oldItem.price) {
      price = newItem.price;
      mergedAttrs.previous_price = oldItem.price;
    } else if (newItem.price > oldItem.price) {
      price = newItem.price;
      delete mergedAttrs.previous_price;
    }
  } else if (oldItem.price === null && newItem.price !== null) {
    price = newItem.price;
  }

  const is_free =
    price === 0
      ? true
      : price !== null && price > 0
        ? false
        : leafUpgrade
          ? newItem.is_free
          : Boolean(oldItem.is_free || newItem.is_free);

  const is_remote = leafUpgrade ? newItem.is_remote : Boolean(oldItem.is_remote || newItem.is_remote);
  const is_leaf_enriched = Boolean(oldItem.is_leaf_enriched || newItem.is_leaf_enriched);

  // Post-merge entity invariants
  if (entity_type !== 'event') {
    starts_at = null;
    ends_at = null;
    is_all_day = false;
    rrule = null;
    rrule_until = null;
  }
  if (entity_type === 'media') {
    summary = null;
  }

  const cappedAttrs = enforceAttributeKeyCap(entity_type, mergedAttrs, 8);

  const mergedBase: Omit<ItemRecordShape, 'content_hash'> = {
    url: oldItem.url,
    entity_type,
    title,
    summary,
    image_url,
    published_at: oldItem.published_at || newItem.published_at,
    starts_at,
    ends_at,
    is_all_day,
    timezone,
    rrule,
    rrule_until,
    location_name,
    location_address,
    is_remote,
    price,
    is_free,
    tags,
    attributes: cappedAttrs,
    raw_text,
    is_leaf_enriched,
  };

  return {
    ...mergedBase,
    content_hash: computeItemContentHash(mergedBase),
  };
}
