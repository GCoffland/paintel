import type {
  CalendarOccurrence,
  Feed,
  FeedItemCard,
  PatchSourceBody,
  SourceItem,
  TagItem,
  UpsertFeedBody,
} from './api/client.js';

export const ALL_FEED_ENTITY_TYPES: Feed['allowed_types'] = [
  'event',
  'personal',
  'listing',
  'media',
  'discussion',
  'article',
  'place',
];

export const ENTITY_TYPE_METADATA: Record<
  Feed['allowed_types'][number],
  { label: string; friendlyName: string; description: string }
> = {
  event: {
    label: 'event',
    friendlyName: 'Events',
    description: 'Concerts, meetups, workshops, classes, and scheduled local happenings',
  },
  personal: {
    label: 'personal',
    friendlyName: 'Personals',
    description: 'People looking for friends, activity partners, or dates',
  },
  listing: {
    label: 'listing',
    friendlyName: 'Listings',
    description: 'Items for sale, deals, gear, vehicles, and marketplace listings',
  },
  media: {
    label: 'media',
    friendlyName: 'Media & Memes',
    description: 'Memes, flyers, photos, and visual image-only posts',
  },
  discussion: {
    label: 'discussion',
    friendlyName: 'Discussions',
    description: 'Community forum threads, local Q&A, and group conversations',
  },
  article: {
    label: 'article',
    friendlyName: 'Articles',
    description: 'News stories, blog posts, project releases, and long-form reads',
  },
  place: {
    label: 'place',
    friendlyName: 'Places',
    description: 'Venues, parks, shops, cafes, and neighborhood spots',
  },
};

export const DEFAULT_CENTER_RADIUS_MILES = 20;

export function probabilityToPercent(prob: unknown): number {
  const n = parseOptionalNumber(prob);
  if (n === null || n <= 0 || n >= 1) return 70;
  return Math.min(99, Math.max(5, Math.round(n * 100)));
}

export function percentToProbability(pct: unknown): number {
  const n = parseOptionalNumber(pct);
  if (n === null) return 0.7;
  const clampedPct = Math.min(99, Math.max(5, Math.round(n)));
  return Number((clampedPct / 100).toFixed(2));
}

/**
 * Safely trims unknown runtime values (including Svelte `<input type="number">` numbers,
 * null, undefined, arrays, objects, or Promises) without ever throwing `.trim is not a function`.
 */
export function safeTrim(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val).trim();
  return '';
}

export function parseOptionalNumber(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function parseOptionalInt(val: unknown): number | null {
  const n = parseOptionalNumber(val);
  return n !== null ? Math.trunc(n) : null;
}

export function splitCsvSafe(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((x) => safeTrim(x)).filter(Boolean);
  }
  const s = safeTrim(val);
  if (!s) return [];
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

export interface FeedBuilderFormInput {
  name: unknown;
  slug?: unknown;
  allowedTypes?: Feed['allowed_types'] | null;
  includeSourceIds?: readonly number[] | null;
  excludeSourceIds?: readonly number[] | null;
  seedTopicsText?: unknown;
  requireAllTags?: readonly string[] | null;
  requireAnyTags?: readonly string[] | null;
  excludeTags?: readonly string[] | null;
  requireAnyKwText?: unknown;
  requireAllKwText?: unknown;
  excludeKwText?: unknown;
  centerName?: unknown;
  centerLat?: unknown;
  centerLng?: unknown;
  radiusMiles?: unknown;
  includeRemote?: boolean;
  onlyFree?: boolean;
  maxPrice?: unknown;
  allowUnpriced?: boolean;
  maxAgeDays?: unknown;
  customRules?: ReadonlyArray<{ prompt: unknown; mode?: 'strict' | 'permissive' }> | null;
  autoScout?: boolean;
  pushNotify?: boolean;
  pushMinProb?: unknown;
  pushMinMatchPct?: unknown;
}

export interface AdvancedFiltersCheckInput {
  isCreateMode?: boolean;
  slug?: unknown;
  includeSourceIds?: readonly number[] | null;
  excludeSourceIds?: readonly number[] | null;
  requireAnyTags?: readonly string[] | null;
  requireAllTags?: readonly string[] | null;
  requireAnyKwText?: unknown;
  requireAllKwText?: unknown;
  excludeKwText?: unknown;
  maxPrice?: unknown;
  onlyFree?: boolean;
  allowUnpriced?: boolean;
  maxAgeDays?: unknown;
  autoScout?: boolean;
  pushNotify?: boolean;
  customRules?: ReadonlyArray<{ prompt: unknown; mode?: 'strict' | 'permissive' }> | null;
}

function cleanSourceIdList(arr: readonly number[] | null | undefined): number[] {
  if (!Array.isArray(arr)) return [];
  return Array.from(
    new Set(arr.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
  );
}

export function countActiveAdvancedFilters(input: AdvancedFiltersCheckInput): {
  count: number;
  summaries: string[];
} {
  const summaries: string[] = [];

  if (input.isCreateMode && safeTrim(input.slug)) {
    summaries.push('Custom URL slug');
  }
  const incSources = cleanSourceIdList(input.includeSourceIds);
  if (incSources.length > 0) {
    summaries.push(
      `Only ${incSources.length} ${incSources.length === 1 ? 'source' : 'sources'}`
    );
  }
  const excSources = cleanSourceIdList(input.excludeSourceIds);
  if (excSources.length > 0) {
    summaries.push(
      `Hide ${excSources.length} ${excSources.length === 1 ? 'source' : 'sources'}`
    );
  }
  const anyTagsLen = Array.isArray(input.requireAnyTags)
    ? input.requireAnyTags.filter((t) => safeTrim(t).length > 0).length
    : 0;
  if (anyTagsLen > 0) {
    summaries.push(`Must include ANY (${anyTagsLen})`);
  }
  const allTagsLen = Array.isArray(input.requireAllTags)
    ? input.requireAllTags.filter((t) => safeTrim(t).length > 0).length
    : 0;
  if (allTagsLen > 0) {
    summaries.push(`Must include ALL (${allTagsLen})`);
  }
  if (splitCsvSafe(input.requireAnyKwText).length > 0) {
    summaries.push('Match ANY word');
  }
  if (splitCsvSafe(input.requireAllKwText).length > 0) {
    summaries.push('Match ALL words');
  }
  if (splitCsvSafe(input.excludeKwText).length > 0) {
    summaries.push('Block words');
  }
  const maxPrice = parseOptionalNumber(input.maxPrice);
  if (maxPrice !== null) {
    summaries.push(`Max $${maxPrice}`);
  }
  if (input.onlyFree === true) {
    summaries.push('Free only');
  }
  if (input.allowUnpriced === false) {
    summaries.push('Hide unpriced');
  }
  const age = parseOptionalInt(input.maxAgeDays);
  if (age !== 21) {
    summaries.push(age === null ? 'No age limit' : `Max ${age}d old`);
  }
  if (input.autoScout === false) {
    summaries.push('Auto-discovery off');
  }
  if (input.pushNotify === true) {
    summaries.push('Push alerts');
  }
  const activeRules = Array.isArray(input.customRules)
    ? input.customRules.filter((r) => safeTrim(r?.prompt).length > 0).length
    : 0;
  if (activeRules > 0) {
    summaries.push(`${activeRules} AI ${activeRules === 1 ? 'rule' : 'rules'}`);
  }

  return {
    count: summaries.length,
    summaries,
  };
}

export function normalizeCoordinatePair(
  lat: unknown,
  lng: unknown
): { lat: number | null; lng: number | null } {
  const parsedLat = parseOptionalNumber(lat);
  const parsedLng = parseOptionalNumber(lng);
  if (parsedLat === null || parsedLng === null) {
    return { lat: null, lng: null };
  }
  if (parsedLat < -90 || parsedLat > 90 || parsedLng < -180 || parsedLng > 180) {
    return { lat: null, lng: null };
  }
  if (Math.abs(parsedLat) < 1e-6 && Math.abs(parsedLng) < 1e-6) {
    return { lat: null, lng: null };
  }
  return { lat: parsedLat, lng: parsedLng };
}

export function buildUpsertFeedPayload(input: FeedBuilderFormInput): UpsertFeedBody {
  const trimmedSlug = safeTrim(input.slug);
  const centerName = safeTrim(input.centerName) || null;
  const coords = normalizeCoordinatePair(input.centerLat, input.centerLng);
  const centerLat = coords.lat;
  const centerLng = coords.lng;
  const parsedRadius = parseOptionalNumber(input.radiusMiles);
  const hasGeoCenter = centerName !== null || (centerLat !== null && centerLng !== null);
  const effectiveRadius =
    parsedRadius !== null ? parsedRadius : hasGeoCenter ? DEFAULT_CENTER_RADIUS_MILES : null;

  const rawProb =
    input.pushMinMatchPct !== undefined
      ? percentToProbability(input.pushMinMatchPct)
      : parseOptionalNumber(input.pushMinProb);
  const pushMinProb = rawProb !== null && rawProb > 0 && rawProb < 1 ? rawProb : 0.7;

  const normalizedRules = Array.isArray(input.customRules)
    ? input.customRules
        .map((r) => ({
          prompt: safeTrim(r?.prompt),
          mode: (r?.mode === 'permissive' ? 'permissive' : 'strict') as 'strict' | 'permissive',
        }))
        .filter((r) => r.prompt.length > 0)
    : [];

  const cleanTagList = (arr: readonly string[] | null | undefined): string[] =>
    Array.isArray(arr) ? arr.map((t) => safeTrim(t)).filter(Boolean) : [];

  const allowedTypes =
    Array.isArray(input.allowedTypes) && input.allowedTypes.length > 0
      ? [...input.allowedTypes]
      : [...ALL_FEED_ENTITY_TYPES];

  return {
    ...(trimmedSlug ? { slug: trimmedSlug } : {}),
    name: safeTrim(input.name),
    allowed_types: allowedTypes,
    include_source_ids: cleanSourceIdList(input.includeSourceIds),
    exclude_source_ids: cleanSourceIdList(input.excludeSourceIds),
    seed_topics: splitCsvSafe(input.seedTopicsText),
    require_all_tags: cleanTagList(input.requireAllTags),
    require_any_tags: cleanTagList(input.requireAnyTags),
    exclude_tags: cleanTagList(input.excludeTags),
    require_any_keywords: splitCsvSafe(input.requireAnyKwText),
    require_all_keywords: splitCsvSafe(input.requireAllKwText),
    exclude_keywords: splitCsvSafe(input.excludeKwText),
    center_name: centerName,
    center_lat: centerLat,
    center_lng: centerLng,
    radius_miles: effectiveRadius,
    include_remote: Boolean(input.includeRemote ?? true),
    only_free: Boolean(input.onlyFree ?? false),
    max_price: parseOptionalNumber(input.maxPrice),
    allow_unpriced: Boolean(input.allowUnpriced ?? true),
    max_age_days: parseOptionalInt(input.maxAgeDays),
    custom_rules: normalizedRules,
    auto_scout: Boolean(input.autoScout ?? true),
    push_notify: Boolean(input.pushNotify ?? false),
    push_min_prob: pushMinProb,
  };
}

export function filterAvailableSources<
  T extends Pick<SourceItem, 'id' | 'name' | 'url' | 'status'>,
>(sources: readonly T[], selectedIds: readonly number[], rawQuery: unknown): T[] {
  const selectedSet = new Set(selectedIds);
  const eligible = sources.filter((s) => s.status !== 'rejected' && !selectedSet.has(s.id));
  const q = safeTrim(rawQuery).toLowerCase();
  if (!q) return eligible;

  const scored: Array<{ src: T; rank: number }> = [];
  for (const src of eligible) {
    const name = safeTrim(src.name).toLowerCase();
    const url = safeTrim(src.url).toLowerCase();
    if (name.startsWith(q)) {
      scored.push({ src, rank: 0 });
    } else if (name.includes(q)) {
      scored.push({ src, rank: 1 });
    } else if (url.includes(q)) {
      scored.push({ src, rank: 2 });
    }
  }
  scored.sort((a, b) => a.rank - b.rank || a.src.name.localeCompare(b.src.name));
  return scored.map((s) => s.src);
}

export function filterAvailableTags<T extends Pick<TagItem, 'slug' | 'name' | 'definition'>>(
  tags: readonly T[],
  selectedSlugs: readonly string[],
  rawQuery: unknown
): T[] {
  const selectedSet = new Set(selectedSlugs);
  const unselected = tags.filter((t) => !selectedSet.has(t.slug));
  const q = safeTrim(rawQuery).replace(/^#+/, '').toLowerCase();
  if (!q) return unselected;

  const scored: Array<{ tag: T; rank: number }> = [];
  for (const tag of unselected) {
    const slug = safeTrim(tag.slug).toLowerCase();
    const name = safeTrim(tag.name).toLowerCase();
    const def = safeTrim(tag.definition).toLowerCase();
    if (slug.startsWith(q) || name.startsWith(q)) {
      scored.push({ tag, rank: 0 });
    } else if (slug.includes(q) || name.includes(q)) {
      scored.push({ tag, rank: 1 });
    } else if (def.includes(q)) {
      scored.push({ tag, rank: 2 });
    }
  }
  scored.sort((a, b) => a.rank - b.rank || a.tag.slug.localeCompare(b.tag.slug));
  return scored.map((s) => s.tag);
}

const HIDDEN_ATTR_KEYS = new Set([
  'exdates',
  'alternate_urls',
  'previous_price',
  'approx_location',
]);

export interface AttributePill {
  key: string;
  label: string;
  value: string;
}

export function partitionDisplayAttributes(
  attributes: Record<string, unknown> | null | undefined,
  visibleCap = 3
): { visible: AttributePill[]; overflow: AttributePill[] } {
  if (!attributes || typeof attributes !== 'object') {
    return { visible: [], overflow: [] };
  }

  const pills: AttributePill[] = [];
  for (const [key, val] of Object.entries(attributes)) {
    if (HIDDEN_ATTR_KEYS.has(key)) continue;
    if (val === null || val === undefined || val === '' || Array.isArray(val)) continue;
    if (typeof val === 'boolean') {
      if (!val) continue;
      pills.push({ key, label: key.replace(/_/g, ' '), value: 'yes' });
    } else {
      pills.push({
        key,
        label: key.replace(/_/g, ' '),
        value: String(val),
      });
    }
  }

  return {
    visible: pills.slice(0, visibleCap),
    overflow: pills.slice(visibleCap),
  };
}

function formatUsd(val: number): string {
  return Number.isInteger(val) ? `$${val}` : `$${val.toFixed(2)}`;
}

export function computePriceDropDisplay(
  price: number | null | undefined,
  isFree: boolean,
  attributes: Record<string, unknown> | null | undefined
): {
  currentText: string | null;
  previousText: string | null;
  dropPercent: number | null;
} {
  if (isFree || price === 0) {
    return { currentText: 'Free', previousText: null, dropPercent: null };
  }
  if (price === null || price === undefined || Number.isNaN(price)) {
    return { currentText: null, previousText: null, dropPercent: null };
  }

  const prevRaw = attributes?.previous_price;
  const prev = typeof prevRaw === 'number' ? prevRaw : Number(prevRaw);
  if (Number.isFinite(prev) && prev > price) {
    const pct = Math.round(((prev - price) / prev) * 100);
    return {
      currentText: formatUsd(price),
      previousText: formatUsd(prev),
      dropPercent: pct > 0 ? pct : null,
    };
  }

  return { currentText: formatUsd(price), previousText: null, dropPercent: null };
}

export function shouldRenderItemSummary(
  entityType: FeedItemCard['entity_type'],
  summary: string | null | undefined
): boolean {
  if (entityType === 'media') return false;
  return safeTrim(summary).length > 0;
}

export function toLocalDateKey(iso: string, timeZone = 'America/Los_Angeles'): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${day}`;
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function bucketOccurrencesByDateKey(
  occurrences: readonly CalendarOccurrence[]
): Map<string, CalendarOccurrence[]> {
  const map = new Map<string, CalendarOccurrence[]>();
  for (const occ of occurrences) {
    const key = toLocalDateKey(occ.occurrence_start, occ.timezone || 'America/Los_Angeles');
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(occ);
  }
  return map;
}

export function formatShortTime(iso: string, timeZone = 'America/Los_Angeles'): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
    }).format(d);
  } catch {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
}

export function formatEventDateBadge(
  iso: string | null,
  isAllDay: boolean,
  timeZone = 'America/Los_Angeles'
): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const dayStr = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }).format(d);
    if (isAllDay) return `${dayStr} · All day`;
    return `${dayStr} · ${formatShortTime(iso, timeZone)}`;
  } catch {
    return d.toDateString();
  }
}

export interface CalendarCellDay {
  dateKey: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  label: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function dateToYmd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function buildMonthGrid(anchorDate: Date): {
  days: CalendarCellDay[];
  viewStartIso: string;
  viewEndIso: string;
  headerTitle: string;
} {
  const year = anchorDate.getFullYear();
  const month = anchorDate.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  const startOffset = firstOfMonth.getDay(); // Sunday = 0
  const gridStart = new Date(year, month, 1 - startOffset);
  const todayKey = dateToYmd(new Date());

  const days: CalendarCellDay[] = [];
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(
      gridStart.getFullYear(),
      gridStart.getMonth(),
      gridStart.getDate() + i
    );
    const dateKey = dateToYmd(cellDate);
    days.push({
      dateKey,
      dayNumber: cellDate.getDate(),
      inCurrentMonth: cellDate.getMonth() === month,
      isToday: dateKey === todayKey,
      label: cellDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
    });
  }

  const gridEnd = new Date(
    gridStart.getFullYear(),
    gridStart.getMonth(),
    gridStart.getDate() + 41,
    23,
    59,
    59
  );

  return {
    days,
    viewStartIso: gridStart.toISOString(),
    viewEndIso: gridEnd.toISOString(),
    headerTitle: firstOfMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
  };
}

export function buildWeekGrid(anchorDate: Date): {
  days: CalendarCellDay[];
  viewStartIso: string;
  viewEndIso: string;
  headerTitle: string;
} {
  const dayOfWeek = anchorDate.getDay();
  const weekStart = new Date(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    anchorDate.getDate() - dayOfWeek
  );
  const todayKey = dateToYmd(new Date());

  const days: CalendarCellDay[] = [];
  for (let i = 0; i < 7; i++) {
    const cellDate = new Date(
      weekStart.getFullYear(),
      weekStart.getMonth(),
      weekStart.getDate() + i
    );
    const dateKey = dateToYmd(cellDate);
    days.push({
      dateKey,
      dayNumber: cellDate.getDate(),
      inCurrentMonth: true,
      isToday: dateKey === todayKey,
      label: cellDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
    });
  }

  const weekEnd = new Date(
    weekStart.getFullYear(),
    weekStart.getMonth(),
    weekStart.getDate() + 6,
    23,
    59,
    59
  );

  return {
    days,
    viewStartIso: weekStart.toISOString(),
    viewEndIso: weekEnd.toISOString(),
    headerTitle: `${days[0].label} – ${days[6].label}`,
  };
}

export const POLL_INTERVAL_PRESETS: ReadonlyArray<{ mins: number; label: string }> = [
  { mins: 1, label: '1m' },
  { mins: 5, label: '5m' },
  { mins: 15, label: '15m' },
  { mins: 30, label: '30m' },
  { mins: 60, label: '1h' },
  { mins: 180, label: '3h' },
  { mins: 720, label: '12h' },
  { mins: 1440, label: '24h' },
];

export function formatMinutesCompact(mins: number): string {
  const safe = Math.max(1, Math.round(mins));
  if (safe % 60 === 0) {
    return `${safe / 60}h`;
  }
  return `${safe}m`;
}

export function formatPollIntervalShort(
  pollIntervalMins: number | null | undefined,
  globalDefaultMins = 180
): string {
  if (pollIntervalMins === null || pollIntervalMins === undefined) {
    return `Global (${formatMinutesCompact(globalDefaultMins)})`;
  }
  return formatMinutesCompact(pollIntervalMins);
}

export function isLikedReaction(reaction: string | null | undefined): boolean {
  return reaction === 'love' || reaction === 'like' || reaction === 'nudge';
}

export function shouldRemoveCardFromFilterOnReaction(
  filter: 'unseen' | 'liked' | 'all',
  nextReaction: string | null | undefined,
  nextDismissed: boolean
): boolean {
  if (filter === 'unseen') {
    return Boolean(nextDismissed || (nextReaction !== null && nextReaction !== undefined));
  }
  if (filter === 'liked') {
    return Boolean(nextDismissed || !isLikedReaction(nextReaction));
  }
  return Boolean(
    nextDismissed || nextReaction === 'dislike' || nextReaction === 'veto'
  );
}

export function formatPauseUntilLabel(
  pauseUntilIso: string | null | undefined,
  nowMs = Date.now()
): string {
  if (!pauseUntilIso) return 'Until manually resumed';
  const untilMs = Date.parse(pauseUntilIso);
  if (!Number.isFinite(untilMs)) return 'Until manually resumed';
  const diffMins = Math.max(1, Math.round((untilMs - nowMs) / 60_000));
  if (diffMins >= 60) {
    const hrs = Math.floor(diffMins / 60);
    const rem = diffMins % 60;
    return rem > 0 ? `Resumes in ${hrs}h ${rem}m` : `Resumes in ${hrs}h`;
  }
  return `Resumes in ${diffMins}m`;
}

export function normalizeSourceUrlInput(
  rawUrlOrLabel: unknown,
  sourceType: string
): string {
  const trimmed = safeTrim(rawUrlOrLabel);
  if (!trimmed) return '';
  if (sourceType === 'imap' || /^imaps?:\/\//i.test(trimmed)) {
    const stripped = trimmed
      .replace(/^imaps?:\/\//i, '')
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .trim();
    return stripped ? `imap://${stripped}` : '';
  }
  return trimmed;
}

export interface EditSourceFormInput {
  sourceType: SourceItem['source_type'];
  name: unknown;
  imapMailbox?: unknown;
  autoTags?: readonly string[] | null;
  regionHint?: unknown;
  intervalSelect: string;
  intervalCustom?: unknown;
  extractionMode?: SourceItem['extraction_mode'];
  defaultEntityType?: SourceItem['default_entity_type'];
}

export function buildPatchSourcePayload(input: EditSourceFormInput): PatchSourceBody {
  const cleanName = safeTrim(input.name);
  if (!cleanName) {
    throw new Error('Source name is required.');
  }

  let pollIntervalMins: number | null = null;
  if (input.intervalSelect === 'custom') {
    const parsed = parseOptionalInt(input.intervalCustom);
    if (!parsed || parsed < 1 || parsed > 10080) {
      throw new Error('Custom source polling interval must be between 1 and 10080 minutes.');
    }
    pollIntervalMins = parsed;
  } else if (input.intervalSelect !== 'global') {
    const preset = parseOptionalInt(input.intervalSelect);
    if (!preset || preset < 1) {
      throw new Error('Invalid polling interval preset.');
    }
    pollIntervalMins = preset;
  }

  const dedupTags = Array.isArray(input.autoTags)
    ? Array.from(new Set(input.autoTags.map((t) => safeTrim(t)).filter(Boolean)))
    : [];

  const cleanRegion = safeTrim(input.regionHint) || null;

  const payload: PatchSourceBody = {
    name: cleanName,
    auto_tags: dedupTags,
    region_hint: cleanRegion,
    poll_interval_mins: pollIntervalMins,
  };

  if (input.sourceType === 'imap' && input.imapMailbox !== undefined) {
    const normalizedImap = normalizeSourceUrlInput(input.imapMailbox, 'imap');
    if (!normalizedImap) {
      throw new Error('IMAP mailbox / Gmail label is required.');
    }
    payload.url = normalizedImap;
  }

  if (input.sourceType === 'rss') {
    if (input.extractionMode) {
      payload.extraction_mode = input.extractionMode;
    }
    if (input.defaultEntityType) {
      payload.default_entity_type = input.defaultEntityType;
    }
  }

  return payload;
}
