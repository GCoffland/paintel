import { DateTime } from 'luxon';
import { RRule, RRuleSet, rrulestr } from './rrule-interop.js';
import {
  normalizeIanaTimezone,
  validateAndNormalizeRRule,
} from './canonicalize.js';
import type { EntityType } from './types.js';

export interface ClampScheduleInput {
  entityType: EntityType;
  startsAtRaw?: string | null;
  endsAtRaw?: string | null;
  isAllDay?: boolean;
  timezone?: string | null;
  timezoneHint?: string;
  rruleRaw?: string | null;
  rruleUntilRaw?: string | null;
}

export interface NormalizedSchedule {
  starts_at: string | null;
  ends_at: string | null;
  is_all_day: boolean;
  timezone: string;
  rrule: string | null;
  rrule_until: string | null;
}

const BARE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseWallOrUtc(
  raw: string | null | undefined,
  tz: string,
  options: { isEndOfAllDay?: boolean } = {}
): DateTime | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (BARE_DATE_RE.test(trimmed)) {
    const dt = DateTime.fromFormat(trimmed, 'yyyy-MM-dd', { zone: tz }).startOf('day');
    if (!dt.isValid) return null;
    return options.isEndOfAllDay ? dt.plus({ days: 1 }) : dt;
  }

  const dt = HAS_OFFSET_RE.test(trimmed)
    ? DateTime.fromISO(trimmed, { setZone: true }).setZone(tz)
    : DateTime.fromISO(trimmed, { zone: tz });

  return dt.isValid ? dt : null;
}

export function clampAndNormalizeSchedule(input: ClampScheduleInput): NormalizedSchedule {
  const tz = normalizeIanaTimezone(
    input.timezone ?? input.timezoneHint,
    input.timezoneHint ?? 'America/Los_Angeles'
  );

  if (input.entityType !== 'event') {
    return {
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      timezone: tz,
      rrule: null,
      rrule_until: null,
    };
  }

  const startsBare = Boolean(input.startsAtRaw && BARE_DATE_RE.test(input.startsAtRaw.trim()));
  const isAllDay = Boolean(input.isAllDay || startsBare);

  const startDt = parseWallOrUtc(input.startsAtRaw, tz);
  if (!startDt) {
    return {
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      timezone: tz,
      rrule: null,
      rrule_until: null,
    };
  }

  let endDt = parseWallOrUtc(input.endsAtRaw, tz, {
    isEndOfAllDay: isAllDay && Boolean(input.endsAtRaw && BARE_DATE_RE.test(input.endsAtRaw.trim())),
  });

  if (endDt && endDt < startDt) {
    const diffMs = startDt.toMillis() - endDt.toMillis();
    if (diffMs < 24 * 3600 * 1000) {
      endDt = endDt.plus({ days: 1 });
    } else {
      endDt = null;
    }
  }

  const validRrule = validateAndNormalizeRRule(input.rruleRaw);
  let rruleUntilDt = parseWallOrUtc(input.rruleUntilRaw, tz, {
    isEndOfAllDay: Boolean(input.rruleUntilRaw && BARE_DATE_RE.test(input.rruleUntilRaw.trim())),
  });

  // Multi-week ends_at clamp on recurring events: if ends_at - starts_at > 24h, move into rrule_until
  if (validRrule && endDt) {
    const spanMs = endDt.toMillis() - startDt.toMillis();
    if (spanMs > 24 * 3600 * 1000) {
      if (!rruleUntilDt) {
        rruleUntilDt = endDt;
      }
      endDt = null;
    }
  }

  return {
    starts_at: startDt.toUTC().toISO()!,
    ends_at: endDt && endDt >= startDt ? endDt.toUTC().toISO()! : null,
    is_all_day: isAllDay,
    timezone: tz,
    rrule: validRrule,
    rrule_until: validRrule && rruleUntilDt ? rruleUntilDt.toUTC().toISO()! : null,
  };
}

export interface ComputeExpiresAtInput {
  entity_type: EntityType;
  published_at: string;
  starts_at: string | null;
  ends_at: string | null;
  is_all_day: boolean;
  rrule: string | null;
  rrule_until: string | null;
  is_cancelled?: boolean;
  nowIso?: string;
}

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function computeExpiresAt(input: ComputeExpiresAtInput): string | null {
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  const pubMs = Date.parse(input.published_at) || nowMs;

  if (input.is_cancelled) {
    return new Date(nowMs).toISOString();
  }

  switch (input.entity_type) {
    case 'place':
      return null;
    case 'personal':
    case 'listing':
      return new Date(pubMs + 14 * DAY_MS).toISOString();
    case 'media':
    case 'discussion':
      return new Date(pubMs + 21 * DAY_MS).toISOString();
    case 'article':
      return new Date(pubMs + 30 * DAY_MS).toISOString();
    case 'event': {
      if (input.rrule) {
        if (input.rrule_until) {
          const untilMs = Date.parse(input.rrule_until);
          if (!Number.isNaN(untilMs)) {
            return new Date(untilMs + DAY_MS).toISOString();
          }
        }
        return new Date(nowMs + 35 * DAY_MS).toISOString();
      }
      if (!input.starts_at) {
        return new Date(pubMs + 21 * DAY_MS).toISOString();
      }
      const startMs = Date.parse(input.starts_at);
      const endMs = input.ends_at
        ? Date.parse(input.ends_at)
        : startMs + (input.is_all_day ? 24 * HOUR_MS : 3 * HOUR_MS);
      return new Date(endMs + DAY_MS).toISOString();
    }
  }
}

export interface ExpandableEventItem {
  id: number | string;
  starts_at: string;
  ends_at: string | null;
  is_all_day: boolean;
  timezone: string;
  rrule: string | null;
  rrule_until: string | null;
  exdates?: string[];
}

export interface ExpandedEventOccurrence {
  item_id: number | string;
  occurrence_start: string;
  occurrence_end: string;
  is_all_day: boolean;
  is_recurring: boolean;
}

function toFloatingUtcDate(isoUtc: string, tz: string): Date {
  const dt = DateTime.fromISO(isoUtc, { setZone: true }).setZone(tz);
  return new Date(
    Date.UTC(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second, 0)
  );
}

function fromFloatingUtcDate(floating: Date, tz: string): DateTime {
  return DateTime.fromObject(
    {
      year: floating.getUTCFullYear(),
      month: floating.getUTCMonth() + 1,
      day: floating.getUTCDate(),
      hour: floating.getUTCHours(),
      minute: floating.getUTCMinutes(),
      second: floating.getUTCSeconds(),
      millisecond: 0,
    },
    { zone: tz }
  );
}

/**
 * Server-side RRULE expansion projecting starts_at and all attributes.exdates
 * through item.timezone into floating Date.UTC wall-clock coordinates without tzid,
 * avoiding rrule.js DST drift and exdate mismatches across PST/PDT transitions.
 */
export function expandEventOccurrences(
  item: ExpandableEventItem,
  viewStartIso: string,
  viewEndIso: string,
  maxInstances = 500
): ExpandedEventOccurrence[] {
  const tz = normalizeIanaTimezone(item.timezone, 'America/Los_Angeles');
  const viewStartMs = Date.parse(viewStartIso);
  const viewEndMs = Date.parse(viewEndIso);
  if (Number.isNaN(viewStartMs) || Number.isNaN(viewEndMs) || viewEndMs < viewStartMs) {
    return [];
  }

  const startMs = Date.parse(item.starts_at);
  if (Number.isNaN(startMs)) return [];

  const defaultDurMs = item.is_all_day ? 24 * HOUR_MS : 3 * HOUR_MS;
  const durationMs = item.ends_at
    ? Math.max(0, Date.parse(item.ends_at) - startMs)
    : defaultDurMs;

  if (!item.rrule) {
    const endMs = startMs + durationMs;
    if (startMs <= viewEndMs && endMs >= viewStartMs) {
      return [
        {
          item_id: item.id,
          occurrence_start: new Date(startMs).toISOString(),
          occurrence_end: new Date(endMs).toISOString(),
          is_all_day: item.is_all_day,
          is_recurring: false,
        },
      ];
    }
    return [];
  }

  const normalizedRule = validateAndNormalizeRRule(item.rrule);
  if (!normalizedRule) return [];

  const floatingStart = toFloatingUtcDate(item.starts_at, tz);
  let parsedRule;
  try {
    parsedRule = rrulestr(`RRULE:${normalizedRule}`, { dtstart: floatingStart });
  } catch {
    return [];
  }

  const origOpts = { ...parsedRule.origOptions };
  origOpts.dtstart = floatingStart;
  delete origOpts.tzid;
  if (item.rrule_until && !origOpts.until) {
    origOpts.until = toFloatingUtcDate(item.rrule_until, tz);
  }

  const rruleSet = new RRuleSet();
  rruleSet.rrule(new RRule(origOpts));

  if (Array.isArray(item.exdates)) {
    for (const exIso of item.exdates) {
      if (!exIso) continue;
      const exMs = Date.parse(exIso);
      if (Number.isNaN(exMs)) continue;
      rruleSet.exdate(toFloatingUtcDate(new Date(exMs).toISOString(), tz));
    }
  }

  // Pad window start backward by duration + 2h DST margin so ongoing events at viewStart are captured
  const searchFromIso = new Date(viewStartMs - durationMs - 2 * HOUR_MS).toISOString();
  const searchToIso = new Date(viewEndMs + 2 * HOUR_MS).toISOString();

  const floatingDates = rruleSet.between(
    toFloatingUtcDate(searchFromIso, tz),
    toFloatingUtcDate(searchToIso, tz),
    true
  );

  const out: ExpandedEventOccurrence[] = [];
  for (const fDate of floatingDates) {
    if (out.length >= maxInstances) break;
    const occStartLocal = fromFloatingUtcDate(fDate, tz);
    if (!occStartLocal.isValid) continue;

    const occStartUtcMs = occStartLocal.toUTC().toMillis();
    const occEndUtcMs = item.is_all_day
      ? occStartLocal
          .plus({ days: Math.max(1, Math.round(durationMs / DAY_MS)) })
          .toUTC()
          .toMillis()
      : occStartUtcMs + durationMs;

    if (occStartUtcMs <= viewEndMs && occEndUtcMs >= viewStartMs) {
      out.push({
        item_id: item.id,
        occurrence_start: new Date(occStartUtcMs).toISOString(),
        occurrence_end: new Date(occEndUtcMs).toISOString(),
        is_all_day: item.is_all_day,
        is_recurring: true,
      });
    }
  }

  return out;
}
