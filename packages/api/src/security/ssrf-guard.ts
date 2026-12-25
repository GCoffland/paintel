import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';

export const RASTER_IMAGE_MIME_WHITELIST = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    acc = (acc << 8n) | BigInt(n);
  }
  return acc;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  let ip = rawIp.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  // Strip IPv6 zone identifier (e.g. fe80::1%eth0)
  const pctIdx = ip.indexOf('%');
  if (pctIdx >= 0) {
    ip = ip.slice(0, pctIdx);
  }
  if (net.isIPv6(ip) === false) return null;

  // Expand embedded IPv4 tail if present (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    const v4Int = parseIpv4ToBigInt(v4Part);
    if (v4Int === null) return null;
    const hi = Number((v4Int >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Int & 0xffffn).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = ip.split('::');
  if (dblParts.length > 2) return null;

  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  const missing = dblParts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return null;

  const groups = [
    ...left,
    ...new Array<string>(missing).fill('0'),
    ...right,
  ];
  if (groups.length !== 8) return null;

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

function inCidr(val: bigint, widthBits: bigint, network: bigint, prefixLen: bigint): boolean {
  if (prefixLen === 0n) return true;
  const shift = widthBits - prefixLen;
  return (val >> shift) === (network >> shift);
}

const IPV4_BLOCKED_CIDRS: ReadonlyArray<[bigint, bigint]> = [
  [parseIpv4ToBigInt('0.0.0.0')!, 8n],
  [parseIpv4ToBigInt('10.0.0.0')!, 8n],
  [parseIpv4ToBigInt('100.64.0.0')!, 10n],
  [parseIpv4ToBigInt('127.0.0.0')!, 8n],
  [parseIpv4ToBigInt('169.254.0.0')!, 16n],
  [parseIpv4ToBigInt('172.16.0.0')!, 12n],
  [parseIpv4ToBigInt('192.168.0.0')!, 16n],
  [parseIpv4ToBigInt('224.0.0.0')!, 4n],
  [parseIpv4ToBigInt('240.0.0.0')!, 4n],
];

const IPV6_BLOCKED_CIDRS: ReadonlyArray<[bigint, bigint]> = [
  [parseIpv6ToBigInt('::')!, 128n],
  [parseIpv6ToBigInt('::1')!, 128n],
  [parseIpv6ToBigInt('fc00::')!, 7n],
  [parseIpv6ToBigInt('fe80::')!, 10n],
  [parseIpv6ToBigInt('::ffff:0:0')!, 96n],
  [parseIpv6ToBigInt('64:ff9b::')!, 96n],
  [parseIpv6ToBigInt('2002::')!, 16n],
  [parseIpv6ToBigInt('ff00::')!, 8n],
];

export function stripIpBrackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = stripIpBrackets(rawIp);
  const noZone = cleaned.includes('%') ? cleaned.slice(0, cleaned.indexOf('%')) : cleaned;

  const ipVer = net.isIP(noZone);
  if (ipVer === 4) {
    const v4 = parseIpv4ToBigInt(noZone);
    if (v4 === null) return true;
    return IPV4_BLOCKED_CIDRS.some(([netAddr, plen]) => inCidr(v4, 32n, netAddr, plen));
  }
  if (ipVer === 6) {
    const v6 = parseIpv6ToBigInt(cleaned);
    if (v6 === null) return true;
    return IPV6_BLOCKED_CIDRS.some(([netAddr, plen]) => inCidr(v6, 128n, netAddr, plen));
  }
  return false;
}

export type UnderlyingDnsLookup = (
  hostname: string,
  options: dns.LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number
  ) => void
) => void;

/**
 * Custom Agent lookup hook handling BOTH single-string callbacks and
 * Node 20/22+ `options.all === true` address arrays `[{address, family}]`.
 */
export function createSsrfLookupHook(
  underlyingLookup: UnderlyingDnsLookup = dns.lookup as unknown as UnderlyingDnsLookup,
  allowTestLoopbackHost?: string
): net.LookupFunction {
  return ((
    hostname: string,
    options: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ) => {
    const cleanHost = stripIpBrackets(hostname);
    if (cleanHost !== allowTestLoopbackHost && isBlockedIpAddress(cleanHost)) {
      callback(
        new Error(`SSRF Guard blocked direct IP literal: ${cleanHost}`),
        options?.all ? [] : ''
      );
      return;
    }

    underlyingLookup(hostname, options, (err, addressOrList, family) => {
      if (err) {
        callback(err, addressOrList, family);
        return;
      }

      if (Array.isArray(addressOrList)) {
        if (addressOrList.length === 0) {
          callback(new Error(`SSRF Guard DNS returned empty address list for ${hostname}`), []);
          return;
        }
        for (const entry of addressOrList) {
          if (
            cleanHost !== allowTestLoopbackHost &&
            isBlockedIpAddress(entry.address)
          ) {
            callback(
              new Error(
                `SSRF Guard blocked private/reserved DNS target ${entry.address} for ${hostname}`
              ),
              []
            );
            return;
          }
        }
        callback(null, addressOrList);
        return;
      }

      if (
        typeof addressOrList === 'string' &&
        cleanHost !== allowTestLoopbackHost &&
        isBlockedIpAddress(addressOrList)
      ) {
        callback(
          new Error(
            `SSRF Guard blocked private/reserved DNS target ${addressOrList} for ${hostname}`
          ),
          '',
          family
        );
        return;
      }

      callback(null, addressOrList, family);
    });
  }) as unknown as net.LookupFunction;
}

export interface SsrfFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  underlyingLookup?: UnderlyingDnsLookup;
  signal?: AbortSignal;
  /** Strictly for isolated localhost unit tests; never set in production. */
  allowTestLoopbackHost?: string;
}

export interface SsrfFetchResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  contentType: string;
  finalUrl: string;
  body: Buffer;
}

function assertSafeUrlPreConnect(targetUrl: string, allowTestLoopbackHost?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid URL: ${targetUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF Guard rejected non-HTTP(S) protocol: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('SSRF Guard rejected URL credentials');
  }

  const host = stripIpBrackets(parsed.hostname);
  if (!host || host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.localhost')) {
    throw new Error(`SSRF Guard blocked localhost hostname: ${host}`);
  }

  // CRITICAL: net.isIP(host) causes Node net.connect to skip options.lookup!
  // WHATWG new URL() already normalizes decimal/hex/octal IPv4 (e.g. 2130706433 -> 127.0.0.1).
  if (host !== allowTestLoopbackHost && (net.isIP(host) !== 0 || isBlockedIpAddress(host))) {
    if (isBlockedIpAddress(host)) {
      throw new Error(`SSRF Guard blocked disallowed IP literal: ${host}`);
    }
  }

  return parsed;
}

/**
 * Outbound SSRF-guarded HTTP/HTTPS GET using native node:http / node:https
 * (never global fetch / undici), validating pre-connect IP literals, DNS lookup
 * results (both single & options.all arrays), and every manual 30x redirect.
 */
function makeAbortErr(): Error {
  const err = new Error('SSRF-guarded request aborted');
  err.name = 'AbortError';
  return err;
}

export async function ssrfSafeFetch(
  initialUrl: string,
  options: SsrfFetchOptions = {}
): Promise<SsrfFetchResponse> {
  if (options.signal?.aborted) {
    throw makeAbortErr();
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const lookup = createSsrfLookupHook(options.underlyingLookup, options.allowTestLoopbackHost);

  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    if (options.signal?.aborted) {
      throw makeAbortErr();
    }
    const parsed = assertSafeUrlPreConnect(currentUrl, options.allowTestLoopbackHost);
    const isHttps = parsed.protocol === 'https:';
    const agent = isHttps
      ? new https.Agent({ keepAlive: false, lookup })
      : new http.Agent({ keepAlive: false, lookup });

    const singleHop = await new Promise<
      | { redirectTo: string }
      | { response: SsrfFetchResponse }
    >((resolve, reject) => {
      const reqMod = isHttps ? https : http;
      let settled = false;
      const cleanupAbort = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        req.destroy();
        reject(err);
      };
      const onAbort = () => {
        fail(makeAbortErr());
      };

      const req = reqMod.request(
        parsed,
        {
          method: 'GET',
          agent,
          timeout: timeoutMs,
          headers: {
            'User-Agent': 'paintel/0.1.3',
            Accept: '*/*',
            ...(options.headers ?? {}),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(status)) {
            res.resume();
            const loc = res.headers.location;
            if (!loc) {
              fail(new Error(`HTTP ${status} redirect missing Location header`));
              return;
            }
            let resolvedNext: string;
            try {
              resolvedNext = new URL(loc, parsed).toString();
            } catch {
              fail(new Error(`Invalid redirect Location: ${loc}`));
              return;
            }
            settled = true;
            cleanupAbort();
            resolve({ redirectTo: resolvedNext });
            return;
          }

          const contentLenHeader = res.headers['content-length'];
          if (contentLenHeader) {
            const declared = Number(contentLenHeader);
            if (Number.isFinite(declared) && declared > maxBytes) {
              res.destroy();
              fail(new Error(`Response Content-Length (${declared}) exceeded ${maxBytes} bytes`));
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              res.destroy();
              fail(new Error(`Response stream exceeded maximum ${maxBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            const rawCt = String(res.headers['content-type'] ?? '');
            const contentType = rawCt.split(';')[0].trim().toLowerCase();
            resolve({
              response: {
                statusCode: status,
                headers: res.headers,
                contentType,
                finalUrl: parsed.toString(),
                body: Buffer.concat(chunks),
              },
            });
          });

          res.on('error', (err) => fail(err));
        }
      );

      if (options.signal) {
        if (options.signal.aborted) {
          req.destroy();
          reject(makeAbortErr());
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('timeout', () => {
        fail(new Error(`SSRF-guarded request timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => fail(err));
      req.end();
    });

    if ('response' in singleHop) {
      return singleHop.response;
    }

    if (redirectCount === maxRedirects) {
      throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
    }
    currentUrl = singleHop.redirectTo;
  }

  throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
}

/**
 * Fetches flyer/meme image bytes capped at 8 MB, 10s timeout, enforcing the
 * strict raster MIME whitelist (`image/jpeg|png|webp|gif|avif`).
 */
export async function ssrfSafeFetchImage(
  imageUrl: string,
  options: SsrfFetchOptions = {}
): Promise<SsrfFetchResponse> {
  const res = await ssrfSafeFetch(imageUrl, {
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 8 * 1024 * 1024,
    maxRedirects: options.maxRedirects ?? 3,
    headers: {
      Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9',
      ...(options.headers ?? {}),
    },
    underlyingLookup: options.underlyingLookup,
    signal: options.signal,
    allowTestLoopbackHost: options.allowTestLoopbackHost,
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`Image fetch returned HTTP ${res.statusCode}`);
  }

  if (!RASTER_IMAGE_MIME_WHITELIST.has(res.contentType)) {
    throw new Error(
      `Disallowed image MIME type "${res.contentType}" (only raster image/jpeg|png|webp|gif|avif allowed)`
    );
  }

  return res;
}
