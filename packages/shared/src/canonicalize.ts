import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import { rrulestr } from './rrule-interop.js';
import type { EntityType } from './types.js';

const TRACKING_EXACT_PARAMS = new Set([
  'fbclid',
  'gclid',
  'igshid',
  'si',
  'ref',
]);

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  if (TRACKING_EXACT_PARAMS.has(lower)) return true;
  if (lower.startsWith('utm_')) return true;
  if (lower.startsWith('mc_')) return true;
  return false;
}

function isGoogleUrlWrapper(u: URL): boolean {
  return /(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === '/url';
}

function isGmailMessagePermalink(u: URL): boolean {
  return (
    u.hostname.toLowerCase() === 'mail.google.com' &&
    /^#(?:all|inbox|label)\/[A-Za-z0-9_%-]+$/.test(u.hash)
  );
}

/**
 * Canonicalizes a Gmail label or IMAP mailbox path as `imap://<mailbox-path>`,
 * preserving exact mailbox case while rejecting empty or control-character inputs.
 */
export function canonicalizeImapSourceUrl(rawInput: string | null | undefined): string | null {
  if (!rawInput || typeof rawInput !== 'string') return null;
  let cleaned = rawInput.trim();
  if (!cleaned || /[\x00-\x1f\x7f]/.test(cleaned)) return null;
  cleaned = cleaned.replace(/^imaps?:\/\//i, '').trim();
  cleaned = cleaned.replace(/^\/+|\/+$/g, '').trim();
  if (!cleaned) return null;
  return `imap://${cleaned}`;
}

/**
 * Extracts the IMAP mailbox/label path from `imap://<mailbox-path>` or a raw label string.
 */
export function extractImapMailboxPath(imapUrlOrLabel: string | null | undefined): string | null {
  const canon = canonicalizeImapSourceUrl(imapUrlOrLabel);
  if (!canon) return null;
  return canon.slice('imap://'.length);
}

export function isRedditHost(hostnameOrUrl: string): boolean {
  let host = hostnameOrUrl.trim().toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  return /(^|\.)(reddit\.com|redd\.it)$/i.test(host);
}

/**
 * Canonicalizes external URLs before minting synthetic #item- or #uid- fragments.
 * Returns null if the URL is invalid or not http/https.
 */
export function canonicalizeUrl(extracted: string, baseUrl?: string): string | null {
  if (!extracted || typeof extracted !== 'string') return null;
  const trimmed = extracted.trim();
  if (!trimmed) return null;

  let u: URL;
  try {
    u = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }

  // Unwrap nested Google Alerts wrapper links (up to 3 hops)
  for (let hop = 0; hop < 3; hop++) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return null;
    }
    if (!isGoogleUrlWrapper(u)) break;
    const inner = u.searchParams.get('url') || u.searchParams.get('q');
    if (!inner) break;
    try {
      const parsedInner = new URL(inner);
      if (parsedInner.protocol === 'http:' || parsedInner.protocol === 'https:') {
        u = parsedInner;
      } else {
        return null;
      }
    } catch {
      break;
    }
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return null;
  }

  const preserveGmailHash = isGmailMessagePermalink(u);

  // Strip external #fragment unless synthetic #item-, #uid-, or Gmail #all/<hash> permalink
  if (
    u.hash &&
    !u.hash.startsWith('#item-') &&
    !u.hash.startsWith('#uid-') &&
    !preserveGmailHash
  ) {
    u.hash = '';
  }

  // Strip default ports (new URL usually handles 80/443, ensure clean)
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
    u.port = '';
  }

  // Reddit Thread Normalizer
  if (/(^|\.)reddit\.com$/i.test(u.hostname)) {
    u.hostname = 'www.reddit.com';
    const threadMatch = u.pathname.match(/^\/r\/([^/]+)\/comments\/([^/]+)(?:\/.*)?$/i);
    if (threadMatch) {
      u.pathname = `/r/${threadMatch[1].toLowerCase()}/comments/${threadMatch[2].toLowerCase()}`;
      u.search = '';
      return u.toString();
    }
  }

  // Strip tracking query parameters on all hosts
  const keysToDelete: string[] = [];
  u.searchParams.forEach((_val, key) => {
    if (isTrackingParam(key)) {
      keysToDelete.push(key);
    }
  });
  for (const key of keysToDelete) {
    u.searchParams.delete(key);
  }

  // Strip trailing slash (except root '/' and Gmail /mail/u/0/#all/<hash> permalinks)
  if (u.pathname.length > 1 && !preserveGmailHash) {
    u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  }

  return u.toString();
}

export function hashUrl(canonicalUrl: string): string {
  return createHash('sha256').update(canonicalUrl).digest('hex');
}

const WINDOWS_TO_IANA_TZ: Record<string, string> = {
  'pacific standard time': 'America/Los_Angeles',
  'pacific daylight time': 'America/Los_Angeles',
  'mountain standard time': 'America/Denver',
  'mountain daylight time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix',
  'central standard time': 'America/Chicago',
  'central daylight time': 'America/Chicago',
  'eastern standard time': 'America/New_York',
  'eastern daylight time': 'America/New_York',
  'us eastern standard time': 'America/Indiana/Indianapolis',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu',
  'atlantic standard time': 'America/Halifax',
  'newfoundland standard time': 'America/St_Johns',
  'gmt standard time': 'Europe/London',
  'utc': 'UTC',
  'coordinated universal time': 'UTC',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Budapest',
  'central european standard time': 'Europe/Warsaw',
  'romance standard time': 'Europe/Paris',
  'tokyo standard time': 'Asia/Tokyo',
  'china standard time': 'Asia/Shanghai',
  'india standard time': 'Asia/Kolkata',
  'aus eastern standard time': 'Australia/Sydney',
  'new zealand standard time': 'Pacific/Auckland',
};

function isValidIanaZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeIanaTimezone(
  tzid: string | null | undefined,
  fallbackHint = 'America/Los_Angeles'
): string {
  const safeFallback = isValidIanaZone(fallbackHint) ? fallbackHint : 'America/Los_Angeles';
  if (!tzid || typeof tzid !== 'string') return safeFallback;

  let cleaned = tzid.trim().replace(/^["']+|["']+$/g, '');
  // Handle Mozilla/Exchange style prefixes e.g. /mozilla.org/20050126_1/America/Los_Angeles
  const mozMatch = cleaned.match(/\/([A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)$/);
  if (mozMatch && isValidIanaZone(mozMatch[1])) {
    return mozMatch[1];
  }

  const mapped = WINDOWS_TO_IANA_TZ[cleaned.toLowerCase()];
  if (mapped && isValidIanaZone(mapped)) {
    return mapped;
  }

  if (isValidIanaZone(cleaned)) {
    return cleaned;
  }

  return safeFallback;
}

/**
 * Validates an RRULE string via rrule.js; fails open to null if invalid.
 * Returns normalized FREQ=... body without leading RRULE: or embedded DTSTART.
 */
export function validateAndNormalizeRRule(rruleRaw: string | null | undefined): string | null {
  if (!rruleRaw || typeof rruleRaw !== 'string') return null;
  let cleaned = rruleRaw.trim();
  if (!cleaned) return null;

  // Extract RRULE line if multi-line string was passed
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rruleLine = lines.find((l) => /^RRULE:/i.test(l) || /^FREQ=/i.test(l));
  if (!rruleLine) return null;

  cleaned = rruleLine.replace(/^RRULE:/i, '').trim();
  // Remove any non-standard TZID=... parameter embedded inside RRULE parts
  const parts = cleaned
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !/^TZID=/i.test(p));
  if (!parts.some((p) => /^FREQ=/i.test(p))) {
    return null;
  }
  const normalized = parts.join(';');

  try {
    rrulestr(`RRULE:${normalized}`);
    return normalized;
  } catch {
    return null;
  }
}

const VOLATILE_PREFIX_RE =
  /^\s*(?:[\[(]?\s*(?:SOLD\s+OUT|CANCELLED|CANCELED|TONIGHT|NEW|RESCHEDULED)\s*[\])]?\s*[:\-–—|!]*\s*)+/i;
const VOLATILE_SUFFIX_RE =
  /(?:\s*[:\-–—|!]*\s*[\[(]?\s*(?:SOLD\s+OUT|CANCELLED|CANCELED|TONIGHT|NEW|RESCHEDULED)\s*[\])]?\s*[!.]*\s*)+$/i;

export function stripVolatileTitleAffixes(title: string): string {
  let out = title.trim();
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(VOLATILE_PREFIX_RE, '').replace(VOLATILE_SUFFIX_RE, '').trim();
  }
  return out || title.trim();
}

export function slugifyTitle(title: string): string {
  const cleaned = stripVolatileTitleAffixes(title)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'untitled';
  return cleaned.slice(0, 64).replace(/-+$/g, '') || 'untitled';
}

export interface MintHubItemUrlInput {
  itemUrl: string;
  sourceUrl: string;
  entityType: EntityType;
  title: string;
  startsAt?: string | null;
  endsAt?: string | null;
  rrule?: string | null;
  rruleUntil?: string | null;
  timezone?: string | null;
  timezoneHint?: string;
}

export interface MintHubItemUrlResult {
  url: string;
  startsAt: string | null;
  endsAt: string | null;
  rrule: string | null;
  rruleUntil: string | null;
}

/**
 * Validates RRULE, zeroes schedule fields on non-events, and mints synthetic #item-
 * fragments when canonical item.url === canonical source.url using source.timezone_hint
 * local wall-clock YYYY-MM-DD for non-recurring scheduled events.
 */
export function mintHubItemUrl(input: MintHubItemUrlInput): MintHubItemUrlResult {
  const canonicalSource = canonicalizeUrl(input.sourceUrl);
  if (!canonicalSource) {
    throw new Error(`Invalid sourceUrl: ${input.sourceUrl}`);
  }
  const sourceNoHash = canonicalSource.split('#')[0];
  const canonicalItem = canonicalizeUrl(input.itemUrl, sourceNoHash) ?? sourceNoHash;

  let validRrule = validateAndNormalizeRRule(input.rrule);
  let startsAt = input.startsAt ?? null;
  let endsAt = input.endsAt ?? null;
  let rruleUntil = input.rruleUntil ?? null;

  if (input.entityType !== 'event') {
    startsAt = null;
    endsAt = null;
    validRrule = null;
    rruleUntil = null;
  } else if (!startsAt) {
    // chk_rrule_requires_start: rrule requires starts_at
    validRrule = null;
    rruleUntil = null;
  }

  let finalUrl = canonicalItem;
  if (canonicalItem === sourceNoHash) {
    const slug = slugifyTitle(input.title);
    const tz = normalizeIanaTimezone(
      input.timezone ?? input.timezoneHint,
      input.timezoneHint ?? 'America/Los_Angeles'
    );

    if (input.entityType === 'event' && validRrule === null && startsAt !== null) {
      const dt = DateTime.fromISO(startsAt, { setZone: true }).setZone(tz);
      if (dt.isValid) {
        const localDate = dt.toFormat('yyyy-MM-dd');
        finalUrl = `${sourceNoHash}#item-event-${slug}-${localDate}`;
      } else {
        finalUrl = `${sourceNoHash}#item-event-${slug}`;
      }
    } else {
      finalUrl = `${sourceNoHash}#item-${input.entityType}-${slug}`;
    }
  }

  return {
    url: finalUrl,
    startsAt,
    endsAt,
    rrule: validRrule,
    rruleUntil,
  };
}
