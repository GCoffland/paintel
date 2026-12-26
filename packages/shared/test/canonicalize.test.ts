import { describe, it, expect } from 'vitest';
import {
  canonicalizeUrl,
  canonicalizeImapSourceUrl,
  extractImapMailboxPath,
  hashUrl,
  isRedditHost,
  validateAndNormalizeRRule,
  mintHubItemUrl,
  normalizeIanaTimezone,
  groupIcalVEvents,
  type RawIcalVEvent,
} from '../src/index.js';

describe('URL Canonicalization & Reddit Dedup', () => {
  it('resolves relative links against source.url and strips tracking query params & fragments', () => {
    const res = canonicalizeUrl(
      '/events/synth-night/?utm_source=ig&fbclid=abc&gclid=1&mc_eid=2&igshid=3&si=4&ref=home&ticket=vip#section2',
      'https://Venue.Example.com:443/calendar/'
    );
    expect(res).toBe('https://venue.example.com/events/synth-night?ticket=vip');
  });

  it('preserves root slash while stripping non-root trailing slashes and default ports', () => {
    expect(canonicalizeUrl('http://EXAMPLE.com:80/')).toBe('http://example.com/');
    expect(canonicalizeUrl('https://EXAMPLE.com:443/shows/')).toBe('https://example.com/shows');
  });

  it('preserves synthetic #item-, #uid-, and Gmail #all/<hash> fragments while stripping external fragments', () => {
    expect(canonicalizeUrl('https://venue.com/cal#item-event-jazz-2026-07-04')).toBe(
      'https://venue.com/cal#item-event-jazz-2026-07-04'
    );
    expect(canonicalizeUrl('https://venue.com/cal.ics#uid-abc%40venue')).toBe(
      'https://venue.com/cal.ics#uid-abc%40venue'
    );
    expect(canonicalizeUrl('https://mail.google.com/mail/u/0/#all/9f8e7d6c5b4a')).toBe(
      'https://mail.google.com/mail/u/0/#all/9f8e7d6c5b4a'
    );
    expect(canonicalizeUrl('https://venue.com/cal#top')).toBe('https://venue.com/cal');
  });

  it('canonicalizes IMAP mailbox label paths as imap://<mailbox-path> while preserving label case', () => {
    expect(canonicalizeImapSourceUrl('paintel-nsfw')).toBe('imap://paintel-nsfw');
    expect(canonicalizeImapSourceUrl('  imap://Notifications/FetLife/  ')).toBe(
      'imap://Notifications/FetLife'
    );
    expect(canonicalizeImapSourceUrl('[Gmail]/All Mail')).toBe('imap://[Gmail]/All Mail');
    expect(canonicalizeImapSourceUrl('')).toBeNull();
    expect(canonicalizeImapSourceUrl('imap://   ')).toBeNull();
    expect(canonicalizeImapSourceUrl('bad\nlabel')).toBeNull();
    expect(extractImapMailboxPath('imap://Notifications/FetLife')).toBe('Notifications/FetLife');
    expect(extractImapMailboxPath('paintel-nsfw')).toBe('paintel-nsfw');
  });

  it('rejects non-http/https schemes', () => {
    expect(canonicalizeUrl('javascript:alert(1)', 'https://example.com')).toBeNull();
    expect(canonicalizeUrl('mailto:info@example.com', 'https://example.com')).toBeNull();
    expect(canonicalizeUrl('ftp://files.example.com/a.ics')).toBeNull();
  });

  it('unwraps Google Alerts wrappers and collapses Reddit comment URLs to canonical post ID', () => {
    const googleAlertUrl =
      'https://www.google.com/url?rct=j&sa=t&url=https%3A%2F%2Fold.reddit.com%2Fr%2FLocalEvents%2Fcomments%2F1K9xYz%2Funderground_board_game_meetup%2Fcomment_abc%2F%3Fcontext%3D3%26utm_source%3Dshare&ct=ga&cd=CAIyAA';
    expect(canonicalizeUrl(googleAlertUrl)).toBe(
      'https://www.reddit.com/r/localevents/comments/1k9xyz'
    );

    const secondCommentSameThread =
      'https://www.google.co.uk/url?q=https%3A%2F%2Fnp.reddit.com%2Fr%2Flocalevents%2Fcomments%2F1K9XYZ%2Funderground_board_game_meetup%2Fanother_comment%3Fsort%3Dnew';
    expect(canonicalizeUrl(secondCommentSameThread)).toBe(
      'https://www.reddit.com/r/localevents/comments/1k9xyz'
    );
    expect(hashUrl(canonicalizeUrl(googleAlertUrl)!)).toBe(
      hashUrl(canonicalizeUrl(secondCommentSameThread)!)
    );
  });

  it('detects reddit.com and redd.it hosts for 1-hop exclusion', () => {
    expect(isRedditHost('www.reddit.com')).toBe(true);
    expect(isRedditHost('old.reddit.com')).toBe(true);
    expect(isRedditHost('redd.it')).toBe(true);
    expect(isRedditHost('notreddit.com')).toBe(false);
  });
});

describe('Single-Page HTML Hub Fragments & Wall-Clock Timezone Anchoring', () => {
  it('fails open to null on invalid RRULE strings and validates valid RRULEs', () => {
    expect(validateAndNormalizeRRule('NOT_AN_RRULE_AT_ALL')).toBeNull();
    expect(validateAndNormalizeRRule('RRULE:FREQ=WEEKLY;BYDAY=TU')).toBe('FREQ=WEEKLY;BYDAY=TU');
  });

  it('strips volatile prefixes/suffixes and formats one-off event dates in source.timezone_hint local wall-clock time (never UTC)', () => {
    // 2026-07-05T02:30:00Z is 2026-07-04 19:30:00 PDT in America/Los_Angeles!
    const res = mintHubItemUrl({
      itemUrl: 'https://metrohall.example.org/calendar/',
      sourceUrl: 'https://metrohall.example.org/calendar',
      entityType: 'event',
      title: '[SOLD OUT] Synthwave Night - TONIGHT!',
      startsAt: '2026-07-05T02:30:00.000Z',
      rrule: null,
      timezoneHint: 'America/Los_Angeles',
    });
    expect(res.url).toBe('https://metrohall.example.org/calendar#item-event-synthwave-night-2026-07-04');

    // Re-scraped after status changed from NEW to CANCELLED produces the exact same synthetic URL
    const resCancelled = mintHubItemUrl({
      itemUrl: 'https://metrohall.example.org/calendar',
      sourceUrl: 'https://metrohall.example.org/calendar',
      entityType: 'event',
      title: 'NEW: Synthwave Night (CANCELLED)',
      startsAt: '2026-07-05T02:30:00.000Z',
      rrule: null,
      timezoneHint: 'America/Los_Angeles',
    });
    expect(resCancelled.url).toBe(res.url);
  });

  it('omits date suffix for recurring events, unscheduled events, and non-event entities, and zeroes schedule on non-events', () => {
    const recurring = mintHubItemUrl({
      itemUrl: 'https://pub.example.com/events',
      sourceUrl: 'https://pub.example.com/events',
      entityType: 'event',
      title: 'RESCHEDULED: Tuesday Trivia',
      startsAt: '2026-07-08T02:00:00.000Z',
      rrule: 'FREQ=WEEKLY;BYDAY=TU',
      timezoneHint: 'America/Los_Angeles',
    });
    expect(recurring.url).toBe('https://pub.example.com/events#item-event-tuesday-trivia');
    expect(recurring.rrule).toBe('FREQ=WEEKLY;BYDAY=TU');

    const nonEvent = mintHubItemUrl({
      itemUrl: 'https://shop.example.com/gear',
      sourceUrl: 'https://shop.example.com/gear',
      entityType: 'listing',
      title: 'NEW ThinkPad X1 Carbon',
      startsAt: '2026-07-08T02:00:00.000Z',
      endsAt: '2026-07-08T04:00:00.000Z',
      rrule: 'FREQ=WEEKLY',
      rruleUntil: '2026-09-01T00:00:00.000Z',
      timezoneHint: 'America/Los_Angeles',
    });
    expect(nonEvent.url).toBe('https://shop.example.com/gear#item-listing-thinkpad-x1-carbon');
    expect(nonEvent.startsAt).toBeNull();
    expect(nonEvent.endsAt).toBeNull();
    expect(nonEvent.rrule).toBeNull();
    expect(nonEvent.rruleUntil).toBeNull();
  });
});

describe('.ics Windows TZID Mapping & UID / RECURRENCE-ID Grouping', () => {
  it('maps Windows non-IANA TZIDs and falls back to timezoneHint on unknown zones', () => {
    expect(normalizeIanaTimezone('Pacific Standard Time', 'UTC')).toBe('America/Los_Angeles');
    expect(normalizeIanaTimezone('Eastern Standard Time', 'America/Los_Angeles')).toBe('America/New_York');
    expect(normalizeIanaTimezone('Central Standard Time', 'UTC')).toBe('America/Chicago');
    expect(normalizeIanaTimezone('Invalid/Mars_Zone', 'America/Los_Angeles')).toBe('America/Los_Angeles');
  });

  it('groups VEVENTs by UID, mints #uid- when URL is shared/root/missing, and handles CANCELLED vs rescheduled RECURRENCE-ID exceptions without expiring master', () => {
    const sourceUrl = 'https://community.example.org/events.ics';
    const nowIso = '2026-06-01T12:00:00.000Z';

    const rawEvents: RawIcalVEvent[] = [
      // UID 1: Recurring master + 1 cancelled instance + 1 rescheduled instance, sharing root URL
      {
        uid: 'boardgames@example.org',
        summary: 'Weekly Board Games',
        description: 'Bring games',
        url: 'https://community.example.org/',
        startsAt: '2026-06-02T19:00:00-07:00',
        endsAt: '2026-06-02T22:00:00-07:00',
        isAllDay: false,
        tzid: 'Pacific Standard Time',
        rrule: 'FREQ=WEEKLY;BYDAY=TU',
        exdates: ['2026-06-09T19:00:00-07:00'],
        status: 'CONFIRMED',
      },
      {
        uid: 'boardgames@example.org',
        recurrenceId: '2026-06-16T19:00:00-07:00',
        summary: 'Weekly Board Games',
        startsAt: '2026-06-16T19:00:00-07:00',
        isAllDay: false,
        tzid: 'Pacific Standard Time',
        status: 'CANCELLED',
      },
      {
        uid: 'boardgames@example.org',
        recurrenceId: '2026-06-23T19:00:00-07:00',
        summary: 'Weekly Board Games (Moved to Wednesday)',
        startsAt: '2026-06-24T19:30:00-07:00',
        endsAt: '2026-06-24T22:30:00-07:00',
        isAllDay: false,
        tzid: 'Pacific Standard Time',
        status: 'CONFIRMED',
      },
      // UID 2: Entire master cancelled, shares a URL with UID 3
      {
        uid: 'cancelled-show@example.org',
        summary: 'Outdoor Acoustic Show',
        url: 'https://community.example.org/calendar-hub',
        startsAt: '2026-06-20T18:00:00-07:00',
        isAllDay: false,
        status: 'CANCELLED',
      },
      // UID 3: Shares same URL as UID 2 -> both must receive #uid-<UID>
      {
        uid: 'active-show@example.org',
        summary: 'Indoor Jazz Quartet',
        url: 'https://community.example.org/calendar-hub',
        startsAt: '2026-06-21T20:00:00-07:00',
        isAllDay: false,
        status: 'CONFIRMED',
      },
    ];

    const grouped = groupIcalVEvents(rawEvents, {
      sourceUrl,
      timezoneHint: 'America/Los_Angeles',
      nowIso,
    });

    // Master for boardgames@example.org is NOT expired, has timezone America/Los_Angeles,
    // and has all 3 dates in attributes.exdates (original EXDATE + cancelled RECURRENCE-ID + rescheduled RECURRENCE-ID)
    const master = grouped.items.find((i) => i.url === `${sourceUrl}#uid-boardgames%40example.org`);
    expect(master).toBeDefined();
    expect(master!.timezone).toBe('America/Los_Angeles');
    expect(master!.attributes.status).not.toBe('cancelled');
    expect(master!.cancelledAt).toBeNull();
    expect(master!.attributes.exdates).toEqual([
      '2026-06-10T02:00:00.000Z',
      '2026-06-17T02:00:00.000Z',
      '2026-06-24T02:00:00.000Z',
    ]);

    // Cancelled exception emits an expireUrl for any existing #uid-...-rec-... row
    expect(grouped.expireUrls).toContain(
      `${sourceUrl}#uid-boardgames%40example.org-rec-2026-06-17T02%3A00%3A00.000Z`
    );

    // Rescheduled exception is emitted as a standalone one-off event (rrule = null)
    const rescheduled = grouped.items.find((i) =>
      i.url.startsWith(`${sourceUrl}#uid-boardgames%40example.org-rec-2026-06-24`)
    );
    expect(rescheduled).toBeDefined();
    expect(rescheduled!.rrule).toBeNull();
    expect(rescheduled!.starts_at).toBe('2026-06-25T02:30:00.000Z');

    // Cancelled master has status = 'cancelled' and cancelledAt = nowIso
    const cancelledMaster = grouped.items.find(
      (i) => i.url === `${sourceUrl}#uid-cancelled-show%40example.org`
    );
    expect(cancelledMaster).toBeDefined();
    expect(cancelledMaster!.attributes.status).toBe('cancelled');
    expect(cancelledMaster!.cancelledAt).toBe(nowIso);

    // Shared URL UID 3 also got #uid-
    const activeShow = grouped.items.find(
      (i) => i.url === `${sourceUrl}#uid-active-show%40example.org`
    );
    expect(activeShow).toBeDefined();
  });
});
