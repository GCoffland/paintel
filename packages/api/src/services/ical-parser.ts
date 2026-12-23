import ical, { type VEvent } from 'node-ical';
import {
  groupIcalVEvents,
  type GroupIcalOptions,
  type GroupedIcalResult,
  type RawIcalVEvent,
} from '@paintel/shared';

function extractParamText(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && val !== null && 'val' in val) {
    return String((val as { val: unknown }).val ?? '');
  }
  return String(val);
}

function extractDateTz(val: unknown): { iso: string | null; tz?: string } {
  if (!val || !(val instanceof Date) || Number.isNaN(val.getTime())) {
    return { iso: null };
  }
  const tz = (val as Date & { tz?: string }).tz;
  return { iso: val.toISOString(), tz };
}

function vEventToRaw(ev: VEvent, overrideRecurrenceId?: Date): RawIcalVEvent | null {
  if (!ev.uid) return null;
  const startInfo = extractDateTz(ev.start);
  if (!startInfo.iso) return null;
  const endInfo = ev.end ? extractDateTz(ev.end) : { iso: null };
  const recDate = overrideRecurrenceId ?? ev.recurrenceid;
  const recInfo = recDate ? extractDateTz(recDate) : { iso: null };

  const exdates: string[] = [];
  if (ev.exdate && typeof ev.exdate === 'object') {
    const seenDates = new Set<number>();
    for (const exVal of Object.values(ev.exdate)) {
      if (exVal instanceof Date && !Number.isNaN(exVal.getTime())) {
        const ms = exVal.getTime();
        if (!seenDates.has(ms)) {
          seenDates.add(ms);
          exdates.push(exVal.toISOString());
        }
      }
    }
  }

  let rruleStr: string | null = null;
  if (ev.rrule && typeof ev.rrule.toString === 'function') {
    rruleStr = ev.rrule.toString();
  }

  return {
    uid: String(ev.uid).trim(),
    recurrenceId: recInfo.iso,
    summary: extractParamText(ev.summary) || 'Untitled Event',
    description: extractParamText(ev.description) || null,
    location: extractParamText(ev.location) || null,
    url: ev.url ? extractParamText(ev.url) : null,
    startsAt: startInfo.iso,
    endsAt: endInfo.iso,
    isAllDay: ev.datetype === 'date',
    tzid: startInfo.tz ?? recInfo.tz ?? null,
    rrule: rruleStr,
    exdates,
    status: ev.status ? String(ev.status) : null,
  };
}

/**
 * Parses an RFC 5545 .ics calendar body via node-ical and runs pre-write UID grouping,
 * Windows TZID normalization, and RECURRENCE-ID exception splitting.
 */
export function parseIcsCalendarText(
  icsBody: string,
  options: GroupIcalOptions
): GroupedIcalResult {
  const parsed = ical.sync.parseICS(icsBody);
  const rawEvents: RawIcalVEvent[] = [];

  for (const comp of Object.values(parsed)) {
    if (!comp || comp.type !== 'VEVENT') continue;
    const ev = comp as VEvent;

    const rawMaster = vEventToRaw(ev);
    if (rawMaster) {
      rawEvents.push(rawMaster);
    }

    // node-ical stores RECURRENCE-ID overrides in ev.recurrences using dual keys
    // (YYYY-MM-DD and full ISO) pointing to the SAME object -> deduplicate via Set!
    if (ev.recurrences && typeof ev.recurrences === 'object') {
      const uniqueOverrides = new Set(Object.values(ev.recurrences));
      for (const recEv of Array.from(uniqueOverrides)) {
        const rawExc = vEventToRaw(recEv as VEvent);
        if (rawExc) {
          rawEvents.push(rawExc);
        }
      }
    }
  }

  return groupIcalVEvents(rawEvents, options);
}
