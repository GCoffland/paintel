import { createHash } from 'node:crypto';
import { canonicalizeUrl, type EntityType } from '@paintel/shared';

export interface SeenUrlJoinLookupShape {
  su_hash: string;
  item_id: number | string | null;
  item_url_hash: string | null;
  expires_at: string | null;
  rrule: string | null;
  rrule_until: string | null;
  status: string | null;
}

export type SeenUrlGateVerdict = 'zombie' | 'alias' | 'primary';

/**
 * Implements Section 4.B.2 Single-Join 3-State Anti-Zombie Gate:
 * - State 3 (Zombie): su exists AND (i.id IS NULL OR (i.expires_at < NOW() AND
 *   (i.rrule IS NULL OR i.rrule_until IS NOT NULL OR status = 'cancelled')))
 * - State 2 (Alias Hit): su_hash !== i.url_hash
 * - State 1 (Primary Hit): su_hash === i.url_hash (including revivable unbounded non-cancelled rrule)
 */
export function classifySeenUrlState(
  row: SeenUrlJoinLookupShape,
  nowMs = Date.now()
): SeenUrlGateVerdict {
  if (row.item_id === null || row.item_id === undefined) {
    return 'zombie';
  }
  const isExpired =
    row.expires_at !== null &&
    !Number.isNaN(Date.parse(row.expires_at)) &&
    Date.parse(row.expires_at) < nowMs;

  if (
    isExpired &&
    (row.rrule === null ||
      row.rrule_until !== null ||
      (row.status ?? '').toLowerCase() === 'cancelled')
  ) {
    return 'zombie';
  }

  if (row.item_url_hash && row.su_hash !== row.item_url_hash) {
    return 'alias';
  }

  return 'primary';
}

export function computeRssFingerprint(
  title: string,
  content: string,
  enclosures: unknown = []
): string {
  return createHash('sha256')
    .update(`${title ?? ''}\0${content ?? ''}\0${JSON.stringify(enclosures ?? [])}`)
    .digest('hex');
}

function stripDorksToWords(raw: string): string[] {
  return raw
    .replace(/\b(?:site|inurl|intitle|filetype):[^\s]+/gi, ' ')
    .replace(/\b(?:AND|OR|NOT)\b/g, ' ')
    .replace(/["'()[\]{}*~+|:-]+/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * Compiles plain 3-5 word natural search phrases from auto_scout = TRUE feed facets,
 * strictly stripped of `site:`, `OR`, quotes, and search dorks.
 */
export function compileNaturalScoutPhrases(feed: {
  seed_topics: readonly string[];
  center_name?: string | null;
  allowed_types?: readonly EntityType[];
}): string[] {
  const regionWords = feed.center_name ? stripDorksToWords(feed.center_name).slice(0, 2) : [];
  const noun =
    feed.allowed_types?.includes('event')
      ? 'events'
      : feed.allowed_types?.includes('listing')
        ? 'classifieds'
        : 'community';

  const phrases = new Set<string>();
  const topics = feed.seed_topics.length > 0 ? feed.seed_topics : ['local community'];

  for (const rawTopic of topics.slice(0, 5)) {
    const topicWords = stripDorksToWords(rawTopic).slice(0, 2);
    if (topicWords.length === 0) continue;

    const combined = [...regionWords, ...topicWords, noun];
    while (combined.length < 3) {
      combined.push('calendar');
    }
    const finalPhrase = combined.slice(0, 5).join(' ');
    phrases.add(finalPhrase);
  }

  return Array.from(phrases);
}

/**
 * Extracts RSS or Atom <link rel="alternate" type="application/rss+xml|application/atom+xml" href="...">
 * from an HTML document's <head>.
 */
export function discoverAlternateFeedUrl(html: string, baseUrl: string): string | null {
  const headMatch = html.match(/<head[\s>][\s\S]*?<\/head>/i);
  const scope = headMatch ? headMatch[0] : html.slice(0, 32_768);
  const linkTags = scope.match(/<link\b[^>]*>/gi) ?? [];

  for (const tag of linkTags) {
    if (!/\brel\s*=\s*["'][^"']*alternate[^"']*["']/i.test(tag)) continue;
    if (
      !/\btype\s*=\s*["']application\/(?:rss\+xml|atom\+xml|feed\+json)["']/i.test(tag)
    ) {
      continue;
    }
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const resolved = canonicalizeUrl(hrefMatch[1], baseUrl);
    if (resolved) return resolved;
  }

  return null;
}

function escapeIcsText(val: string): string {
  return val
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function toIcsUtcStamp(iso: string): string {
  const d = new Date(iso);
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function generateIcsForEvent(item: {
  id: number;
  title: string;
  summary: string | null;
  url: string;
  starts_at: string;
  ends_at: string | null;
  is_all_day: boolean;
  rrule: string | null;
  location_name: string | null;
  location_address: string | null;
  exdates?: string[];
}): string {
  const dtStamp = toIcsUtcStamp(new Date().toISOString());
  const startMs = Date.parse(item.starts_at);
  const endMs = item.ends_at
    ? Date.parse(item.ends_at)
    : startMs + (item.is_all_day ? 24 * 3600_000 : 3 * 3600_000);

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Paintel//Standing Query Engine//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:paintel-item-${item.id}@paintel.local`,
    `DTSTAMP:${dtStamp}`,
  ];

  if (item.is_all_day) {
    const startDay = new Date(startMs).toISOString().slice(0, 10).replace(/-/g, '');
    const endDay = new Date(endMs).toISOString().slice(0, 10).replace(/-/g, '');
    lines.push(`DTSTART;VALUE=DATE:${startDay}`);
    lines.push(`DTEND;VALUE=DATE:${endDay}`);
  } else {
    lines.push(`DTSTART:${toIcsUtcStamp(new Date(startMs).toISOString())}`);
    lines.push(`DTEND:${toIcsUtcStamp(new Date(endMs).toISOString())}`);
  }

  lines.push(`SUMMARY:${escapeIcsText(item.title)}`);
  if (item.summary) {
    lines.push(`DESCRIPTION:${escapeIcsText(item.summary)}\\n\\n${escapeIcsText(item.url)}`);
  } else {
    lines.push(`DESCRIPTION:${escapeIcsText(item.url)}`);
  }

  const loc = [item.location_name, item.location_address].filter(Boolean).join(', ');
  if (loc) {
    lines.push(`LOCATION:${escapeIcsText(loc)}`);
  }
  lines.push(`URL:${item.url}`);

  if (item.rrule) {
    lines.push(`RRULE:${item.rrule.replace(/^RRULE:/i, '')}`);
  }
  if (Array.isArray(item.exdates) && item.exdates.length > 0) {
    for (const ex of item.exdates) {
      if (!Number.isNaN(Date.parse(ex))) {
        lines.push(`EXDATE:${toIcsUtcStamp(ex)}`);
      }
    }
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
