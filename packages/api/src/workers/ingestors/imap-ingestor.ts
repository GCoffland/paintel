import { createHash } from 'node:crypto';
import * as imapflowNs from 'imapflow';
import type { ImapFlow } from 'imapflow';
import * as mailparserNs from 'mailparser';
import type { ParsedMail } from 'mailparser';
import {
  canonicalizeUrl,
  extractImapMailboxPath,
  hashUrl,
} from '@paintel/shared';
import type { ApiConfig } from '../../config.js';
import { buildCandidateFromExtracted, processCandidateItems } from '../item-persister.js';
import { isAbortError, throwIfAborted, type JobExecutionContext } from '../job-manager.js';
import { evaluateSourceFailureBackoff } from '../source-backoff.js';
import type { CandidatePrePersist, SourceRow, WorkerDeps } from '../types.js';

const ImapFlowCtor: typeof ImapFlow =
  (imapflowNs as { ImapFlow?: typeof ImapFlow; default?: { ImapFlow?: typeof ImapFlow } })
    .ImapFlow ??
  (imapflowNs as { default?: { ImapFlow?: typeof ImapFlow } }).default?.ImapFlow!;

const simpleParserFn: (source: Buffer | string) => Promise<ParsedMail> =
  (
    mailparserNs as {
      simpleParser?: (source: Buffer | string) => Promise<ParsedMail>;
      default?: { simpleParser?: (source: Buffer | string) => Promise<ParsedMail> };
    }
  ).simpleParser ??
  (
    mailparserNs as {
      default?: { simpleParser?: (source: Buffer | string) => Promise<ParsedMail> };
    }
  ).default?.simpleParser!;

export interface RawImapUnseenMessage {
  uid: number;
  rawSource: Buffer;
  internalDate?: Date | string | null;
}

export interface ImapMailboxAdapter {
  fetchUnseenMessages(params: {
    mailbox: string;
    maxMessages: number;
    signal?: AbortSignal;
  }): Promise<RawImapUnseenMessage[]>;
  markMessagesSeen(params: {
    mailbox: string;
    uids: readonly number[];
    signal?: AbortSignal;
  }): Promise<void>;
}

export interface ParsedNotificationEmail {
  subject: string;
  fromText: string;
  publishedAtIso: string;
  messageId: string | null;
  primaryUrl: string;
  cleanedBody: string;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : '';
    });
}

function htmlToReadableLines(html: string): string {
  const withoutScripts = html
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withBreaks = withoutScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n---\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n');
  const stripped = withBreaks.replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(stripped)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n');
}

const BOILERPLATE_LINE_PATTERNS: readonly RegExp[] = [
  /^you are receiving this email because\b/i,
  /^you received this (?:email|notification|message) because\b/i,
  /^to unsubscribe\b/i,
  /^unsubscribe(?:\s+from\b|\s*[|·•-]|\s*$)/i,
  /^update your notification settings\b/i,
  /^manage (?:your )?(?:alerts|notifications|email preferences|subscription)\b/i,
  /^view this email in your browser\b/i,
  /^sent by f5bot\b/i,
  /^bitlove inc\.?\b/i,
];

export function cleanNotificationEmailBody(rawText: string): string {
  if (!rawText) return '';
  const normalized = rawText.replace(/\r\n/g, '\n');

  // Check for RFC 3676 signature separator `\n-- \n` or `--\n` near the tail
  let working = normalized;
  const sigMatch = /\n--\s*\n([\s\S]*)$/.exec(working);
  if (sigMatch) {
    const tail = sigMatch[1];
    if (
      tail.length < 700 ||
      /unsubscribe|notification settings|preferences|receiving this email|received this notification/i.test(
        tail
      )
    ) {
      working = working.slice(0, sigMatch.index);
    }
  }

  const keptLines: string[] = [];
  for (const rawLine of working.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (keptLines.length > 0 && keptLines[keptLines.length - 1] !== '') {
        keptLines.push('');
      }
      continue;
    }

    // Inline `-- You received this notification...` collapsed inside a single <p>
    const inlineSigIdx = trimmed.search(
      /(?:^|\s)--\s+(?:You (?:received|are receiving) this|To unsubscribe|Update your notification)/i
    );
    if (inlineSigIdx >= 0) {
      const prefix = trimmed.slice(0, inlineSigIdx).trim();
      if (prefix) keptLines.push(prefix);
      break;
    }

    if (BOILERPLATE_LINE_PATTERNS.some((re) => re.test(trimmed))) {
      continue;
    }
    if (
      /\bunsubscribe\b/i.test(trimmed) &&
      /\b(?:manage|preferences|notification settings|alerts)\b/i.test(trimmed) &&
      trimmed.length < 240
    ) {
      continue;
    }

    keptLines.push(trimmed);
  }

  // Trim trailing horizontal rules or blank lines
  while (
    keptLines.length > 0 &&
    (keptLines[keptLines.length - 1] === '' || /^[-_—*]{3,}$/.test(keptLines[keptLines.length - 1]))
  ) {
    keptLines.pop();
  }

  return keptLines.join('\n').trim();
}

function unwrapRedirectTarget(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const param of ['url', 'target', 'dest', 'u', 'q']) {
      const inner = u.searchParams.get(param);
      if (inner && /^https?:\/\//i.test(inner)) {
        return inner;
      }
    }
  } catch {
    // ignore invalid URL
  }
  return rawUrl;
}

function isStaticAssetOrBoilerplateUrl(canonUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(canonUrl);
  } catch {
    return true;
  }

  const host = u.hostname.toLowerCase();
  const pathLower = u.pathname.toLowerCase();
  const fullLower = canonUrl.toLowerCase();

  // F5Bot service chrome / account / unsubscribe links
  if (host === 'f5bot.com' || host.endsWith('.f5bot.com')) {
    return true;
  }

  // Static assets / tracking pixels
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|css|woff2?)$/i.test(pathLower)) {
    return true;
  }
  if (
    host.includes('list-manage.com') ||
    host.includes('sendgrid.net') ||
    host.includes('mailchimp.com') ||
    host.includes('mandrillapp.com')
  ) {
    return true;
  }

  // Generic unsubscribe / notification settings endpoints
  if (
    /(?:^|\/)(?:unsubscribe|optout|opt-out|email-preferences|notification-settings)(?:\/|$)/i.test(
      pathLower
    ) ||
    fullLower.includes('unsubscribe')
  ) {
    return true;
  }

  // FetLife non-content chrome links
  if (host === 'fetlife.com' || host.endsWith('.fetlife.com')) {
    if (
      pathLower === '/' ||
      pathLower.startsWith('/settings') ||
      pathLower.startsWith('/notifications') ||
      pathLower.startsWith('/privacy') ||
      pathLower.startsWith('/terms') ||
      pathLower.startsWith('/guidelines') ||
      pathLower.startsWith('/help') ||
      pathLower.startsWith('/support') ||
      pathLower.startsWith('/login') ||
      pathLower.startsWith('/users/sign_in')
    ) {
      return true;
    }
  }

  return false;
}

function scoreCandidateContentUrl(canonUrl: string): number {
  let u: URL;
  try {
    u = new URL(canonUrl);
  } catch {
    return -1;
  }

  const host = u.hostname.toLowerCase();
  const path = u.pathname;

  // 1. Direct Reddit thread / comment links (F5Bot primary target)
  if (host === 'www.reddit.com' || host.endsWith('.reddit.com')) {
    if (/^\/r\/[^/]+\/comments\/[^/]+/i.test(path)) return 100;
    if (/^\/r\/[^/]+\/.+/i.test(path)) return 90;
    if (/^\/r\/[^/]+\/?$/i.test(path)) return 45;
  }
  if (host === 'redd.it' && path.length > 2) {
    return 98;
  }

  // 2. Direct FetLife event & group post links
  if (host === 'fetlife.com' || host.endsWith('.fetlife.com')) {
    if (/^\/events\/\d+/i.test(path)) return 96;
    if (/^\/groups\/\d+\/(?:posts|group_posts)\/\d+/i.test(path)) return 94;
    if (/^\/groups\/\d+/i.test(path)) return 85;
    if (/^\/(?:users\/\d+\/(?:posts|statuses|activities)\/\d+|p\/\d+)/i.test(path)) return 82;
    if (/^\/places\/\d+/i.test(path)) return 75;
    if (/^\/users\/\d+\/?$/i.test(path)) return 25;
  }

  // 3. Any other non-boilerplate external content link
  return 60;
}

function extractRawUrlsFromHtmlAndText(html: string, text: string): string[] {
  const found: string[] = [];

  if (html) {
    const hrefRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
    let m: RegExpExecArray | null;
    while ((m = hrefRe.exec(html)) !== null) {
      const rawHref = decodeHtmlEntities((m[1] || m[2] || m[3] || '').trim());
      if (/^https?:\/\//i.test(rawHref)) {
        found.push(rawHref);
      }
    }
  }

  const combinedText = `${text || ''}\n${html ? decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')) : ''}`;
  const urlRe = /https?:\/\/[^\s<>"'`)\]]+/gi;
  let tm: RegExpExecArray | null;
  while ((tm = urlRe.exec(combinedText)) !== null) {
    const cleaned = tm[0].replace(/[.,;:!?]+$/, '');
    found.push(cleaned);
  }

  return found;
}

export function buildGmailMessageFallbackUrl(seed: string): string {
  const normalizedSeed = seed.trim().replace(/^<|>$/g, '');
  const hash = createHash('sha256').update(normalizedSeed).digest('hex').slice(0, 24);
  return `https://mail.google.com/mail/u/0/#all/${hash}`;
}

export function selectPrimaryEmailContentUrl(
  rawCandidateUrls: readonly string[],
  fallbackSeed: string
): string {
  let bestUrl: string | null = null;
  let bestScore = -1;

  for (const raw of rawCandidateUrls) {
    const unwrapped = unwrapRedirectTarget(raw);
    const canon = canonicalizeUrl(unwrapped);
    if (!canon) continue;
    if (isStaticAssetOrBoilerplateUrl(canon)) continue;

    const score = scoreCandidateContentUrl(canon);
    // Strict `>` preserves first-seen ordering among equal-priority links
    if (score > bestScore) {
      bestScore = score;
      bestUrl = canon;
    }
  }

  return bestUrl ?? buildGmailMessageFallbackUrl(fallbackSeed);
}

export async function parseNotificationEmailMime(
  rawMime: Buffer | string,
  fallbackSeed?: string
): Promise<ParsedNotificationEmail> {
  const parsed = await simpleParserFn(rawMime);
  const subject = (parsed.subject || '').trim() || 'Email Notification';
  const fromText = parsed.from?.text?.trim() || '';
  const publishedAtIso =
    parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())
      ? parsed.date.toISOString()
      : new Date().toISOString();
  const messageId = typeof parsed.messageId === 'string' ? parsed.messageId.trim() : null;

  const htmlStr = typeof parsed.html === 'string' ? parsed.html : '';
  const plainStr = typeof parsed.text === 'string' ? parsed.text : '';

  const htmlReadable = htmlStr ? htmlToReadableLines(htmlStr) : '';
  const preferredRawBody =
    plainStr.trim().length >= Math.min(40, htmlReadable.length) ? plainStr : htmlReadable || plainStr;
  const cleanedBody = cleanNotificationEmailBody(preferredRawBody);

  const rawUrls = extractRawUrlsFromHtmlAndText(htmlStr, plainStr);
  const seed =
    messageId ||
    fallbackSeed ||
    `${subject}|${fromText}|${publishedAtIso}|${cleanedBody.slice(0, 200)}`;
  const primaryUrl = selectPrimaryEmailContentUrl(rawUrls, seed);

  return {
    subject,
    fromText,
    publishedAtIso,
    messageId,
    primaryUrl,
    cleanedBody,
  };
}

export class ImapFlowMailboxAdapter implements ImapMailboxAdapter {
  constructor(private readonly config: ApiConfig) {}

  private createClient(): ImapFlow {
    return new ImapFlowCtor({
      host: this.config.imapHost,
      port: this.config.imapPort,
      secure: this.config.imapSecure,
      auth: {
        user: this.config.imapUser,
        pass: this.config.imapPassword,
      },
      logger: false,
    });
  }

  async fetchUnseenMessages(params: {
    mailbox: string;
    maxMessages: number;
    signal?: AbortSignal;
  }): Promise<RawImapUnseenMessage[]> {
    throwIfAborted(params.signal);
    const client = this.createClient();
    const onAbort = () => {
      try {
        client.close();
      } catch {
        // ignore socket close error
      }
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await client.connect();
      throwIfAborted(params.signal);
      const lock = await client.getMailboxLock(params.mailbox);
      try {
        const searchRes = await client.search({ seen: false }, { uid: true });
        const unseenUids = Array.isArray(searchRes) ? searchRes.slice(0, params.maxMessages) : [];
        if (unseenUids.length === 0) {
          return [];
        }

        const out: RawImapUnseenMessage[] = [];
        for await (const msg of client.fetch(
          unseenUids,
          { uid: true, source: true, internalDate: true },
          { uid: true }
        )) {
          throwIfAborted(params.signal);
          if (msg.source && Buffer.isBuffer(msg.source)) {
            out.push({
              uid: Number(msg.uid),
              rawSource: msg.source,
              internalDate: msg.internalDate ?? null,
            });
          }
        }
        return out;
      } finally {
        lock.release();
      }
    } finally {
      params.signal?.removeEventListener('abort', onAbort);
      await client.logout().catch(() => {
        try {
          client.close();
        } catch {
          // ignore
        }
      });
    }
  }

  async markMessagesSeen(params: {
    mailbox: string;
    uids: readonly number[];
    signal?: AbortSignal;
  }): Promise<void> {
    if (params.uids.length === 0) return;
    throwIfAborted(params.signal);
    const client = this.createClient();
    const onAbort = () => {
      try {
        client.close();
      } catch {
        // ignore
      }
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await client.connect();
      throwIfAborted(params.signal);
      const lock = await client.getMailboxLock(params.mailbox);
      try {
        await client.messageFlagsAdd([...params.uids], ['\\Seen'], { uid: true });
      } finally {
        lock.release();
      }
    } finally {
      params.signal?.removeEventListener('abort', onAbort);
      await client.logout().catch(() => {
        try {
          client.close();
        } catch {
          // ignore
        }
      });
    }
  }
}

const SYNTHETIC_IMAP_HUB_ORIGIN = 'https://imap.invalid/__mailbox__';

export async function pollImapSourceInternal(
  deps: WorkerDeps,
  source: SourceRow,
  ctx: JobExecutionContext
): Promise<string> {
  const startMs = Date.now();
  const mailbox = extractImapMailboxPath(source.url);
  if (!mailbox) {
    await deps.repos.logs.insertLog({
      stage: 'imap',
      level: 'error',
      source_id: source.id,
      duration_ms: Date.now() - startMs,
      message: `Invalid IMAP mailbox path on source: ${source.url}`,
    });
    return `Invalid IMAP mailbox path (${source.url})`;
  }

  if (!deps.config.imapUser || !deps.config.imapPassword) {
    await deps.repos.logs.insertLog({
      stage: 'imap',
      level: 'warn',
      source_id: source.id,
      duration_ms: Date.now() - startMs,
      message: 'IMAP_USER / IMAP_PASSWORD are not configured in paintel-api.env; skipping IMAP poll',
    });
    return 'IMAP credentials not configured in paintel-api.env';
  }

  ctx.update({
    current_step: `Connecting to IMAP (${deps.config.imapHost}) & fetching UNSEEN messages in "${mailbox}"…`,
    target_url: source.url,
    uses_gpu: false,
  });

  let unseenMessages: RawImapUnseenMessage[];
  try {
    unseenMessages = await deps.imapAdapter.fetchUnseenMessages({
      mailbox,
      maxMessages: 25,
      signal: ctx.signal,
    });
  } catch (err) {
    if (isAbortError(err)) throw err;
    const globalDefaultMins = await deps.repos.settings.getDefaultPollIntervalMins();
    const backoff = evaluateSourceFailureBackoff({
      pollIntervalMins: source.poll_interval_mins,
      globalDefaultMins,
      prevConsecutiveFailures: source.consecutive_failures,
      prevFirstFailingAt: source.first_failing_at ?? null,
    });
    const nextStatus = backoff.shouldAutoPause ? 'paused' : source.status;
    await deps.repos.sources.recordPollFailure({
      sourceId: source.id,
      consecutiveFailures: backoff.consecutiveFailures,
      nextStatus,
      firstFailingAt: backoff.firstFailingAt,
    });
    await deps.repos.logs.insertLog({
      stage: 'imap',
      level: 'error',
      source_id: source.id,
      duration_ms: Date.now() - startMs,
      message: `IMAP poll failed for "${mailbox}": ${(err as Error).message}`,
      details: {
        consecutive_failures: backoff.consecutiveFailures,
        retry_delay_mins: backoff.retryDelayMins,
        first_failing_at: backoff.firstFailingAt,
        status: nextStatus,
      },
    });
    return `IMAP poll failed (${(err as Error).message}; retry in ${backoff.retryDelayMins}m)`;
  }

  if (unseenMessages.length === 0) {
    await deps.repos.sources.recordIcalPollSuccess(source.id, 0);
    await deps.repos.logs.insertLog({
      stage: 'imap',
      level: 'info',
      source_id: source.id,
      items_in: 0,
      items_out: 0,
      duration_ms: Date.now() - startMs,
      message: `No UNSEEN emails in IMAP label "${mailbox}"`,
    });
    return `No unseen emails in "${mailbox}"`;
  }

  const allowedTags = await deps.repos.tags.listAllowedTagDefinitions();
  const uidsToMarkSeen: number[] = [];
  let totalPersisted = 0;

  for (let idx = 0; idx < unseenMessages.length; idx++) {
    ctx.throwIfAborted();
    const msg = unseenMessages[idx];
    const parsedEmail = await parseNotificationEmailMime(
      msg.rawSource,
      `${source.id}:${mailbox}:${msg.uid}`
    );

    ctx.update({
      current_step: `Extracting email ${idx + 1}/${unseenMessages.length} with ${deps.config.ollamaChatModel}: "${parsedEmail.subject.slice(0, 64)}"`,
      target_url: parsedEmail.primaryUrl,
      progress_current: idx + 1,
      progress_total: unseenMessages.length,
      uses_gpu: true,
    });

    const emailMarkdown = [
      `# ${parsedEmail.subject}`,
      `Primary URL: ${parsedEmail.primaryUrl}`,
      parsedEmail.fromText ? `From: ${parsedEmail.fromText}` : '',
      `Date: ${parsedEmail.publishedAtIso}`,
      '',
      parsedEmail.cleanedBody || parsedEmail.subject,
    ]
      .filter((line, i) => line !== '' || i >= 4)
      .join('\n');

    const extracted = await deps.ollama.extractFromMarkdown({
      sourceUrl: parsedEmail.primaryUrl,
      sourceName: source.name,
      timezoneHint: source.timezone_hint,
      regionHint: source.region_hint,
      markdown: emailMarkdown,
      allowedTags,
      isLeafScrape: true,
      signal: ctx.signal,
    });

    const rawFallbackText = `${parsedEmail.subject}\n\n${parsedEmail.cleanedBody}`
      .trim()
      .slice(0, 12_000);

    const msgCandidates: CandidatePrePersist[] = [];
    if (extracted.items.length === 1) {
      // Single-item notification email: preserve direct leaf permalink without #item- hub fragment
      const leafSource: SourceRow = { ...source, url: SYNTHETIC_IMAP_HUB_ORIGIN };
      const raw = extracted.items[0];
      const itemUrl =
        (raw.url ? canonicalizeUrl(raw.url, parsedEmail.primaryUrl) : null) ??
        parsedEmail.primaryUrl;
      const built = buildCandidateFromExtracted(
        { ...raw, url: itemUrl },
        leafSource,
        parsedEmail.publishedAtIso,
        rawFallbackText,
        true
      );
      if (built) msgCandidates.push(built);
    } else if (extracted.items.length > 1) {
      // Multi-item digest email: allow #item- synthetic fragments if items share primaryUrl
      const digestSource: SourceRow = { ...source, url: parsedEmail.primaryUrl };
      for (const raw of extracted.items) {
        const itemUrl =
          (raw.url ? canonicalizeUrl(raw.url, parsedEmail.primaryUrl) : null) ??
          parsedEmail.primaryUrl;
        const built = buildCandidateFromExtracted(
          { ...raw, url: itemUrl },
          digestSource,
          parsedEmail.publishedAtIso,
          rawFallbackText,
          true
        );
        if (built) msgCandidates.push(built);
      }
    }

    if (msgCandidates.length > 0) {
      const persistSource: SourceRow = { ...source, url: SYNTHETIC_IMAP_HUB_ORIGIN };
      const saved = await processCandidateItems(
        deps,
        persistSource,
        msgCandidates,
        allowedTags,
        ctx
      );
      totalPersisted += saved;
    } else {
      await deps.repos.items.upsertSeenUrl({
        urlHash: hashUrl(parsedEmail.primaryUrl),
        url: parsedEmail.primaryUrl,
        canonicalItemId: null,
      });
    }

    uidsToMarkSeen.push(msg.uid);
  }

  if (uidsToMarkSeen.length > 0) {
    ctx.update({
      current_step: `Marking ${uidsToMarkSeen.length} processed email(s) \\Seen in "${mailbox}"…`,
      target_url: source.url,
      uses_gpu: false,
    });
    await deps.imapAdapter.markMessagesSeen({
      mailbox,
      uids: uidsToMarkSeen,
      signal: ctx.signal,
    });
  }

  await deps.repos.sources.recordIcalPollSuccess(source.id, totalPersisted);
  await deps.repos.logs.insertLog({
    stage: 'imap',
    level: 'info',
    source_id: source.id,
    items_in: unseenMessages.length,
    items_out: totalPersisted,
    duration_ms: Date.now() - startMs,
    message: `Processed ${uidsToMarkSeen.length} UNSEEN email(s) from "${mailbox}" (${totalPersisted} item(s) persisted)`,
  });

  return `Processed ${uidsToMarkSeen.length} email(s) from "${mailbox}" (${totalPersisted} item(s) persisted)`;
}
