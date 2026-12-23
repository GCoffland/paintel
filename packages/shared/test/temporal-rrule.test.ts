import { describe, it, expect } from 'vitest';
import {
  clampAndNormalizeSchedule,
  computeExpiresAt,
  expandEventOccurrences,
} from '../src/index.js';

describe('Temporal Clamping & Inclusive All-Day Normalization', () => {
  it('anchors bare YYYY-MM-DD all-day ends_at to next-day 00:00:00 local time (exclusive end)', () => {
    const res = clampAndNormalizeSchedule({
      entityType: 'event',
      startsAtRaw: '2026-07-04',
      endsAtRaw: '2026-07-05',
      isAllDay: true,
      timezoneHint: 'America/Los_Angeles',
      rruleRaw: null,
      rruleUntilRaw: null,
    });
    // 2026-07-04 00:00:00 PDT (-07:00) -> 07:00:00Z
    expect(res.starts_at).toBe('2026-07-04T07:00:00.000Z');
    // Inclusive July 5 all-day end -> exclusive 2026-07-06 00:00:00 PDT -> 07:00:00Z
    expect(res.ends_at).toBe('2026-07-06T07:00:00.000Z');
    expect(res.is_all_day).toBe(true);
  });

  it('rolls over overnight ends_at (+1 day) when ends_at < starts_at by < 24h', () => {
    // Concert 9:00 PM to 1:30 AM where LLM emitted same calendar date on ends_at
    const res = clampAndNormalizeSchedule({
      entityType: 'event',
      startsAtRaw: '2026-08-15T21:00:00',
      endsAtRaw: '2026-08-15T01:30:00',
      isAllDay: false,
      timezoneHint: 'America/Los_Angeles',
      rruleRaw: null,
      rruleUntilRaw: null,
    });
    expect(res.starts_at).toBe('2026-08-16T04:00:00.000Z');
    expect(res.ends_at).toBe('2026-08-16T08:30:00.000Z');
  });

  it('moves multi-week ends_at (> 24h) into rrule_until when rrule is present and sets ends_at = null', () => {
    const res = clampAndNormalizeSchedule({
      entityType: 'event',
      startsAtRaw: '2026-06-02T19:00:00-07:00',
      endsAtRaw: '2026-08-25T22:00:00-07:00',
      isAllDay: false,
      timezoneHint: 'America/Los_Angeles',
      rruleRaw: 'FREQ=WEEKLY;BYDAY=TU',
      rruleUntilRaw: null,
    });
    expect(res.rrule).toBe('FREQ=WEEKLY;BYDAY=TU');
    expect(res.ends_at).toBeNull();
    expect(res.rrule_until).toBe('2026-08-26T05:00:00.000Z');
  });

  it('zeroes all schedule fields when entityType !== event', () => {
    const res = clampAndNormalizeSchedule({
      entityType: 'article',
      startsAtRaw: '2026-06-02T19:00:00-07:00',
      endsAtRaw: '2026-06-02T21:00:00-07:00',
      isAllDay: false,
      timezoneHint: 'America/Los_Angeles',
      rruleRaw: 'FREQ=WEEKLY',
      rruleUntilRaw: null,
    });
    expect(res.starts_at).toBeNull();
    expect(res.ends_at).toBeNull();
    expect(res.rrule).toBeNull();
    expect(res.rrule_until).toBeNull();
  });
});

describe('expires_at Calculation Across All Entity Types & Recurrence Modes', () => {
  const nowIso = '2026-06-01T00:00:00.000Z';
  const pubIso = '2026-06-01T10:00:00.000Z';

  it('computes one-off timed event, all-day event, unscheduled event, bounded rrule, and unbounded rrule expirations', () => {
    // One-off timed without ends_at: starts_at + 3h + 1d = +27h
    expect(
      computeExpiresAt({
        entity_type: 'event',
        published_at: pubIso,
        starts_at: '2026-06-10T02:00:00.000Z',
        ends_at: null,
        is_all_day: false,
        rrule: null,
        rrule_until: null,
        nowIso,
      })
    ).toBe('2026-06-11T05:00:00.000Z');

    // One-off all-day without ends_at: starts_at + 24h + 1d = +48h
    expect(
      computeExpiresAt({
        entity_type: 'event',
        published_at: pubIso,
        starts_at: '2026-06-10T07:00:00.000Z',
        ends_at: null,
        is_all_day: true,
        rrule: null,
        rrule_until: null,
        nowIso,
      })
    ).toBe('2026-06-12T07:00:00.000Z');

    // Unscheduled event: published_at + 21d
    expect(
      computeExpiresAt({
        entity_type: 'event',
        published_at: pubIso,
        starts_at: null,
        ends_at: null,
        is_all_day: false,
        rrule: null,
        rrule_until: null,
        nowIso,
      })
    ).toBe('2026-06-22T10:00:00.000Z');

    // Bounded rrule: rrule_until + 1d
    expect(
      computeExpiresAt({
        entity_type: 'event',
        published_at: pubIso,
        starts_at: '2026-06-02T02:00:00.000Z',
        ends_at: null,
        is_all_day: false,
        rrule: 'FREQ=WEEKLY;BYDAY=TU',
        rrule_until: '2026-08-01T00:00:00.000Z',
        nowIso,
      })
    ).toBe('2026-08-02T00:00:00.000Z');

    // Unbounded rrule: now + 35d
    expect(
      computeExpiresAt({
        entity_type: 'event',
        published_at: pubIso,
        starts_at: '2026-06-02T02:00:00.000Z',
        ends_at: null,
        is_all_day: false,
        rrule: 'FREQ=WEEKLY;BYDAY=TU',
        rrule_until: null,
        nowIso,
      })
    ).toBe('2026-07-06T00:00:00.000Z');
  });

  it('computes non-event entity TTLs (personal/listing 14d, media/discussion 21d, article 30d, place null)', () => {
    const base = {
      published_at: pubIso,
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      rrule: null,
      rrule_until: null,
      nowIso,
    };
    expect(computeExpiresAt({ ...base, entity_type: 'personal' })).toBe('2026-06-15T10:00:00.000Z');
    expect(computeExpiresAt({ ...base, entity_type: 'listing' })).toBe('2026-06-15T10:00:00.000Z');
    expect(computeExpiresAt({ ...base, entity_type: 'media' })).toBe('2026-06-22T10:00:00.000Z');
    expect(computeExpiresAt({ ...base, entity_type: 'discussion' })).toBe('2026-06-22T10:00:00.000Z');
    expect(computeExpiresAt({ ...base, entity_type: 'article' })).toBe('2026-07-01T10:00:00.000Z');
    expect(computeExpiresAt({ ...base, entity_type: 'place' })).toBeNull();
  });
});

describe('Floating rrule.js Server-Side Occurrence Expansion Across DST + exdates', () => {
  it('preserves 19:00 local wall-clock time across US March DST spring-forward and suppresses exact exdate occurrence', () => {
    // Starts Tue Mar 3, 2026 at 19:00 PST (UTC-8 -> 2026-03-04T03:00:00.000Z)
    // US DST springs forward Sun Mar 8, 2026!
    // Tue Mar 10, 2026 at 19:00 PDT (UTC-7 -> 2026-03-11T02:00:00.000Z) <- EXDATE!
    // Tue Mar 17, 2026 at 19:00 PDT (UTC-7 -> 2026-03-18T02:00:00.000Z)
    const occs = expandEventOccurrences(
      {
        id: 42,
        starts_at: '2026-03-04T03:00:00.000Z',
        ends_at: '2026-03-04T05:00:00.000Z',
        is_all_day: false,
        timezone: 'America/Los_Angeles',
        rrule: 'FREQ=WEEKLY;BYDAY=TU',
        rrule_until: null,
        exdates: ['2026-03-11T02:00:00.000Z'],
      },
      '2026-03-01T00:00:00.000Z',
      '2026-03-22T00:00:00.000Z'
    );

    expect(occs).toHaveLength(2);
    // Mar 3 19:00 PST = Mar 4 03:00Z
    expect(occs[0].occurrence_start).toBe('2026-03-04T03:00:00.000Z');
    expect(occs[0].occurrence_end).toBe('2026-03-04T05:00:00.000Z');
    // Mar 10 was suppressed by exdate!
    // Mar 17 19:00 PDT = Mar 18 02:00Z (wall-clock 19:00 preserved across DST!)
    expect(occs[1].occurrence_start).toBe('2026-03-18T02:00:00.000Z');
    expect(occs[1].occurrence_end).toBe('2026-03-18T04:00:00.000Z');
  });
});
