import { DateTime } from 'luxon';
import {
  canonicalizeUrl,
  normalizeIanaTimezone,
  validateAndNormalizeRRule,
} from './canonicalize.js';
import type { ItemAttributes } from './types.js';

export interface RawIcalVEvent {
  uid: string;
  recurrenceId?: string | null;
  summary: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
  startsAt: string;
  endsAt?: string | null;
  isAllDay: boolean;
  tzid?: string | null;
  rrule?: string | null;
  rruleUntil?: string | null;
  exdates?: string[];
  status?: string | null;
}

export interface GroupedIcalEventItem {
  uid: string;
  url: string;
  entity_type: 'event';
  title: string;
  summary: string | null;
  starts_at: string;
  ends_at: string | null;
  is_all_day: boolean;
  timezone: string;
  rrule: string | null;
  rrule_until: string | null;
  location_name: string | null;
  location_address: string | null;
  attributes: ItemAttributes;
  cancelledAt: string | null;
}

export interface GroupedIcalResult {
  items: GroupedIcalEventItem[];
  expireUrls: string[];
}

export interface GroupIcalOptions {
  sourceUrl: string;
  timezoneHint?: string;
  nowIso?: string;
}

function parseToUtcIso(raw: string, tz: string): string {
  const trimmed = raw.trim();
  // Check if string already carries an explicit offset or Z
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const dt = hasOffset
    ? DateTime.fromISO(trimmed, { setZone: true })
    : DateTime.fromISO(trimmed, { zone: tz });
  if (!dt.isValid) {
    const jsDate = new Date(trimmed);
    if (!Number.isNaN(jsDate.getTime())) {
      return jsDate.toISOString();
    }
    throw new Error(`Invalid iCal timestamp: ${raw}`);
  }
  return dt.toUTC().toISO()!;
}

/**
 * Pre-write UID grouping for .ics VEVENTs:
 * - Maps Windows non-IANA TZIDs to IANA with fallback to source.timezone_hint
 * - Attaches <source_url>#uid-<encodeURIComponent(UID)> when URL is missing, invalid,
 *   matches source.url, points to root '/', or is shared by >1 distinct UID
 * - Never expires master when RECURRENCE-ID exception is STATUS:CANCELLED; instead adds
 *   exception timestamp to master attributes.exdates and expires #uid-<UID>-rec-<RECURRENCE-ID>
 * - Emits rescheduled RECURRENCE-ID exceptions as standalone one-off events (rrule = null)
 *   while adding the original RECURRENCE-ID to master attributes.exdates.
 */
export function groupIcalVEvents(
  rawEvents: RawIcalVEvent[],
  options: GroupIcalOptions
): GroupedIcalResult {
  const tzHint = options.timezoneHint ?? 'America/Los_Angeles';
  const nowIso = options.nowIso ?? new Date().toISOString();
  const canonicalSource = canonicalizeUrl(options.sourceUrl);
  if (!canonicalSource) {
    throw new Error(`Invalid iCal sourceUrl: ${options.sourceUrl}`);
  }
  const sourceBase = canonicalSource.split('#')[0];

  // Pass 1: count distinct UIDs per canonicalized VEVENT URL
  const urlToUids = new Map<string, Set<string>>();
  for (const ev of rawEvents) {
    if (!ev.uid || !ev.url) continue;
    const canon = canonicalizeUrl(ev.url, sourceBase);
    if (!canon) continue;
    let set = urlToUids.get(canon);
    if (!set) {
      set = new Set<string>();
      urlToUids.set(canon, set);
    }
    set.add(ev.uid);
  }

  const resolveMasterUrl = (uid: string, rawUrl?: string | null): string => {
    const synthetic = `${sourceBase}#uid-${encodeURIComponent(uid)}`;
    if (!rawUrl) return synthetic;
    const canon = canonicalizeUrl(rawUrl, sourceBase);
    if (!canon) return synthetic;
    if (canon === sourceBase) return synthetic;
    try {
      const parsed = new URL(canon);
      if (parsed.pathname === '/') return synthetic;
    } catch {
      return synthetic;
    }
    const uidCount = urlToUids.get(canon)?.size ?? 0;
    if (uidCount > 1) return synthetic;
    return canon;
  };

  // Pass 2: group VEVENTs by UID into master + exceptions
  const groups = new Map<
    string,
    { master?: RawIcalVEvent; exceptions: RawIcalVEvent[] }
  >();
  for (const ev of rawEvents) {
    if (!ev.uid || !ev.startsAt) continue;
    let group = groups.get(ev.uid);
    if (!group) {
      group = { exceptions: [] };
      groups.set(ev.uid, group);
    }
    if (ev.recurrenceId) {
      group.exceptions.push(ev);
    } else {
      group.master = ev;
    }
  }

  const items: GroupedIcalEventItem[] = [];
  const expireUrlsSet = new Set<string>();

  for (const [uid, group] of Array.from(groups.entries())) {
    const masterTz = normalizeIanaTimezone(
      group.master?.tzid ?? group.exceptions[0]?.tzid,
      tzHint
    );
    const exdateSet = new Set<string>();

    if (group.master?.exdates) {
      for (const rawEx of group.master.exdates) {
        try {
          exdateSet.add(parseToUtcIso(rawEx, masterTz));
        } catch {
          // ignore malformed exdate entry
        }
      }
    }

    // Process RECURRENCE-ID exceptions first so their timestamps populate master exdateSet
    for (const exc of group.exceptions) {
      if (!exc.recurrenceId) continue;
      const excTz = normalizeIanaTimezone(exc.tzid, masterTz);
      let recIso: string;
      try {
        recIso = parseToUtcIso(exc.recurrenceId, excTz);
      } catch {
        continue;
      }

      // Both CANCELLED and rescheduled exceptions exclude the original slot from the master RRULE
      exdateSet.add(recIso);
      const recUrl = `${sourceBase}#uid-${encodeURIComponent(uid)}-rec-${encodeURIComponent(recIso)}`;

      if (exc.status?.toUpperCase() === 'CANCELLED') {
        expireUrlsSet.add(recUrl);
      } else {
        const startsAtIso = parseToUtcIso(exc.startsAt, excTz);
        const endsAtIso = exc.endsAt ? parseToUtcIso(exc.endsAt, excTz) : null;
        items.push({
          uid,
          url: recUrl,
          entity_type: 'event',
          title: (exc.summary || group.master?.summary || 'Untitled Event').trim(),
          summary: (exc.description ?? group.master?.description ?? null)?.trim() || null,
          starts_at: startsAtIso,
          ends_at:
            endsAtIso && endsAtIso >= startsAtIso ? endsAtIso : null,
          is_all_day: Boolean(exc.isAllDay),
          timezone: excTz,
          rrule: null,
          rrule_until: null,
          location_name: (exc.location ?? group.master?.location ?? null)?.trim() || null,
          location_address: (exc.location ?? group.master?.location ?? null)?.trim() || null,
          attributes: {},
          cancelledAt: null,
        });
      }
    }

    if (group.master) {
      const m = group.master;
      const startsAtIso = parseToUtcIso(m.startsAt, masterTz);
      let endsAtIso = m.endsAt ? parseToUtcIso(m.endsAt, masterTz) : null;
      if (endsAtIso && endsAtIso < startsAtIso) {
        endsAtIso = null;
      }
      const validRrule = validateAndNormalizeRRule(m.rrule);
      let rruleUntilIso = m.rruleUntil ? parseToUtcIso(m.rruleUntil, masterTz) : null;
      if (validRrule && !rruleUntilIso) {
        const untilMatch = validRrule.match(/(?:^|;)UNTIL=([0-9]{8}(?:T[0-9]{6}Z?)?)/i);
        if (untilMatch) {
          const rawUntil = untilMatch[1];
          const dtUntil = rawUntil.endsWith('Z')
            ? DateTime.fromFormat(rawUntil, "yyyyMMdd'T'HHmmss'Z'", { zone: 'UTC' })
            : rawUntil.includes('T')
              ? DateTime.fromFormat(rawUntil, "yyyyMMdd'T'HHmmss", { zone: masterTz })
              : DateTime.fromFormat(rawUntil, 'yyyyMMdd', { zone: masterTz }).endOf('day');
          if (dtUntil.isValid) {
            rruleUntilIso = dtUntil.toUTC().toISO();
          }
        }
      }

      const isCancelled = m.status?.toUpperCase() === 'CANCELLED';
      const attrs: ItemAttributes = {};
      if (exdateSet.size > 0) {
        attrs.exdates = Array.from(exdateSet).sort();
      }
      if (isCancelled) {
        attrs.status = 'cancelled';
      }

      items.push({
        uid,
        url: resolveMasterUrl(uid, m.url),
        entity_type: 'event',
        title: (m.summary || 'Untitled Event').trim(),
        summary: m.description?.trim() || null,
        starts_at: startsAtIso,
        ends_at: endsAtIso,
        is_all_day: Boolean(m.isAllDay),
        timezone: masterTz,
        rrule: validRrule,
        rrule_until: validRrule ? rruleUntilIso : null,
        location_name: m.location?.trim() || null,
        location_address: m.location?.trim() || null,
        attributes: attrs,
        cancelledAt: isCancelled ? nowIso : null,
      });
    }
  }

  return {
    items,
    expireUrls: Array.from(expireUrlsSet).sort(),
  };
}
