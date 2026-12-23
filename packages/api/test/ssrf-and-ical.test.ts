import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import {
  isBlockedIpAddress,
  createSsrfLookupHook,
  ssrfSafeFetch,
  ssrfSafeFetchImage,
} from '../src/security/ssrf-guard.js';
import { parseIcsCalendarText } from '../src/services/ical-parser.js';

describe('Outbound SSRF Guard (IP Blocklist, DNS options.all Hook, Redirects, Size & MIME)', () => {
  it('blocks every mandated IPv4 and IPv6 private/transition subnet while allowing public unicast IPs', () => {
    const blocked = [
      '0.0.0.0',
      '0.12.34.56',
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '10.0.0.42',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.1.100',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '::',
      '::1',
      '[::1]',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:8.8.8.8', // entire ::ffff:0:0/96 blocked!
      '64:ff9b::10.0.0.1',
      '64:ff9b::8.8.8.8', // entire 64:ff9b::/96 NAT64 blocked!
      '2002:7f00:0001::1',
      '2002:0808:0808::1', // entire 2002::/16 6to4 blocked!
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
    ];
    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('rejects raw decimal, hex, octal, and bracketed IPv6 literals BEFORE socket lookup', async () => {
    // 2130706433 == 127.0.0.1, 0x7f000001 == 127.0.0.1, 0x0a000001 == 10.0.0.1
    await expect(ssrfSafeFetch('http://2130706433/secret.ics')).rejects.toThrow(/SSRF/i);
    await expect(ssrfSafeFetch('http://0x7f000001/secret.ics')).rejects.toThrow(/SSRF/i);
    await expect(ssrfSafeFetch('http://0177.0.0.1/secret.ics')).rejects.toThrow(/SSRF/i);
    await expect(ssrfSafeFetch('http://[::1]:8080/secret.ics')).rejects.toThrow(/SSRF/i);
    await expect(ssrfSafeFetch('http://[::ffff:169.254.169.254]/latest')).rejects.toThrow(/SSRF/i);
  });

  it('validates both single-string and Node 20/22+ options.all === true address arrays inside Agent lookup hook', async () => {
    // 1. options.all === true with mixed public + private records MUST fail
    const mixedLookup = createSsrfLookupHook((_host, _opts, cb) => {
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.42', family: 4 },
      ]);
    });

    await new Promise<void>((resolve, reject) => {
      mixedLookup('dual.evil.example', { all: true }, (err) => {
        if (err && /SSRF/i.test(err.message)) resolve();
        else reject(new Error('Expected SSRF error on mixed options.all array'));
      });
    });

    // 2. Single-string lookup returning private IPv6 NAT64 MUST fail
    const singleBlockedLookup = createSsrfLookupHook((_host, _opts, cb) => {
      cb(null, '64:ff9b::192.168.1.1', 6);
    });

    await new Promise<void>((resolve, reject) => {
      singleBlockedLookup('nat64.evil.example', {}, (err) => {
        if (err && /SSRF/i.test(err.message)) resolve();
        else reject(new Error('Expected SSRF error on single NAT64 address'));
      });
    });

    // 3. Public-only options.all === true succeeds
    const publicLookup = createSsrfLookupHook((_host, _opts, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    });

    await new Promise<void>((resolve, reject) => {
      publicLookup('ok.example.com', { all: true }, (err, addrs) => {
        if (err) reject(err);
        else {
          expect(Array.isArray(addrs)).toBe(true);
          resolve();
        }
      });
    });
  });

  it('blocks 30x redirects to private IPs, enforces maxRedirects = 3, caps payload at 8 MB, and enforces raster image MIME whitelist', async () => {
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );

    const server = http.createServer((req, res) => {
      if (req.url === '/redirect-to-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/loop/')) {
        const step = Number(req.url.split('/').pop() || '0');
        res.writeHead(302, { Location: `/loop/${step + 1}` });
        res.end();
        return;
      }
      if (req.url === '/svg-trick') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        return;
      }
      if (req.url === '/valid.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(png1x1);
        return;
      }
      if (req.url === '/huge.bin') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        // Write two 600 KB chunks; test will set maxBytes = 1024 * 1024 (1 MB) or 8 MB
        res.write(Buffer.alloc(600 * 1024, 0xaa));
        res.end(Buffer.alloc(600 * 1024, 0xbb));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      // Without test loopback override, 127.0.0.1 is blocked immediately
      await expect(ssrfSafeFetch(`http://127.0.0.1:${port}/valid.png`)).rejects.toThrow(/SSRF/i);

      // With controlled test-only custom check that permits ONLY this ephemeral test server port on 127.0.0.1
      // while blocking all other private IPs (like 169.254.169.254):
      const testOpts = {
        allowTestLoopbackHost: '127.0.0.1',
      };

      // 302 redirect from allowed host -> 169.254.169.254 MUST still be blocked by SSRF guard!
      await expect(
        ssrfSafeFetch(`http://127.0.0.1:${port}/redirect-to-metadata`, testOpts)
      ).rejects.toThrow(/SSRF/i);

      // > 3 redirects MUST fail
      await expect(
        ssrfSafeFetch(`http://127.0.0.1:${port}/loop/0`, testOpts)
      ).rejects.toThrow(/redirect/i);

      // SVG MIME rejected by raster image whitelist
      await expect(
        ssrfSafeFetchImage(`http://127.0.0.1:${port}/svg-trick`, testOpts)
      ).rejects.toThrow(/MIME/i);

      // Valid PNG passes
      const img = await ssrfSafeFetchImage(`http://127.0.0.1:${port}/valid.png`, testOpts);
      expect(img.contentType).toBe('image/png');
      expect(img.body.equals(png1x1)).toBe(true);

      // Exceeding maxBytes aborts stream mid-flight
      await expect(
        ssrfSafeFetchImage(`http://127.0.0.1:${port}/huge.bin`, {
          ...testOpts,
          maxBytes: 1024 * 1024,
        })
      ).rejects.toThrow(/exceeded/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('node-ical Raw ICS Parsing -> UID / Windows TZID / RECURRENCE-ID Pipeline', () => {
  it('parses real RFC 5545 .ics text with Windows TZID, EXDATE, and CANCELLED + rescheduled RECURRENCE-ID overrides', () => {
    const icsText = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Paintel Test//EN',
      'BEGIN:VEVENT',
      'UID:synth-jam@events.example',
      'DTSTAMP:20260601T000000Z',
      'DTSTART;TZID="Pacific Standard Time":20260602T190000',
      'DTEND;TZID="Pacific Standard Time":20260602T220000',
      'RRULE:FREQ=WEEKLY;BYDAY=TU',
      'EXDATE;TZID="Pacific Standard Time":20260609T190000',
      'SUMMARY:Modular Synth Jam',
      'LOCATION:Sound Lab, Austin, TX',
      'URL:https://events.example/',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:synth-jam@events.example',
      'DTSTAMP:20260601T000000Z',
      'RECURRENCE-ID;TZID="Pacific Standard Time":20260616T190000',
      'DTSTART;TZID="Pacific Standard Time":20260616T190000',
      'SUMMARY:Modular Synth Jam',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:synth-jam@events.example',
      'DTSTAMP:20260601T000000Z',
      'RECURRENCE-ID;TZID="Pacific Standard Time":20260623T190000',
      'DTSTART;TZID="Pacific Standard Time":20260625T200000',
      'DTEND;TZID="Pacific Standard Time":20260625T230000',
      'SUMMARY:Modular Synth Jam (Thursday Special)',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const res = parseIcsCalendarText(icsText, {
      sourceUrl: 'https://events.example/calendar.ics',
      timezoneHint: 'America/Los_Angeles',
      nowIso: '2026-06-01T00:00:00.000Z',
    });

    expect(res.items).toHaveLength(2);
    const master = res.items.find((i) => i.rrule !== null)!;
    expect(master.url).toBe('https://events.example/calendar.ics#uid-synth-jam%40events.example');
    expect(master.timezone).toBe('America/Los_Angeles');
    expect(master.cancelledAt).toBeNull();
    expect(master.attributes.exdates).toHaveLength(3);

    const rescheduled = res.items.find((i) => i.rrule === null)!;
    expect(rescheduled.title).toContain('Thursday Special');
    expect(rescheduled.starts_at).toBe('2026-06-26T03:00:00.000Z');
    expect(res.expireUrls).toHaveLength(1);
  });
});
