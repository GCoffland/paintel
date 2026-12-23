import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyBearerToken(
  authHeader: string | undefined,
  expectedApiKey: string
): boolean {
  if (!expectedApiKey || !authHeader) return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  if (!provided) return false;

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedApiKey, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verifies Miniflux X-Miniflux-Signature HMAC-SHA256 against the exact raw Buffer body.
 */
export function verifyMinifluxHmac(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string
): boolean {
  if (!webhookSecret || !signatureHeader || !Buffer.isBuffer(rawBody)) {
    return false;
  }
  const normalizedSig = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  const expectedHex = createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();

  const sigBuf = Buffer.from(normalizedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
}
