import sharp from 'sharp';
import { describe, it, expect } from 'vitest';
import {
  computeImageDHash,
  hammingDistance64,
  isDedupEligibleDHash,
} from '../src/services/image-dhash.js';
import {
  buildExtractionJsonSchema,
  chunkMarkdownForContext,
} from '../src/services/ollama.js';
import {
  buildNominatimQueryAddress,
  buildViewboxParam,
} from '../src/services/nominatim.js';
import {
  classifySeenUrlState,
  compileNaturalScoutPhrases,
  discoverAlternateFeedUrl,
} from '../src/workers/pipeline-helpers.js';

describe('sharp 64-bit Meme dHash & Low-Entropy Guard', () => {
  it('computes identical/near-identical 64-bit dHash across resized raster copies and rejects solid-color low-entropy frames', async () => {
    // Solid black 32x32 -> popcount 0 -> ineligible for dHash dedup!
    const solidBlack = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    const blackHash = await computeImageDHash(solidBlack);
    expect(blackHash.bits).toHaveLength(64);
    expect(isDedupEligibleDHash(blackHash)).toBe(false);

    // Checkerboard/gradient 64x64 synthetic meme pattern -> high entropy (popcount ~32)
    const width = 64;
    const height = 64;
    const raw = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const block = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? 220 : 30;
        raw[y * width + x] = block;
      }
    }
    const origPng = await sharp(raw, { raw: { width, height, channels: 1 } }).png().toBuffer();
    const recompressedJpeg = await sharp(origPng).resize(128, 128).jpeg({ quality: 80 }).toBuffer();

    const h1 = await computeImageDHash(origPng);
    const h2 = await computeImageDHash(recompressedJpeg);

    expect(isDedupEligibleDHash(h1)).toBe(true);
    expect(hammingDistance64(h1.bits, h2.bits)).toBeLessThanOrEqual(4);
  });
});

describe('Ollama llama.cpp GBNF-Safe JSON Schema & Markdown Chunking', () => {
  it('enforces KV-array attributes, additionalProperties: false, no maxLength > 2000, and maxItems: 0 when tag list is empty', () => {
    const emptyTagsSchema = buildExtractionJsonSchema([]);
    const jsonStr = JSON.stringify(emptyTagsSchema);
    expect(jsonStr).not.toContain('"maxLength":5000');
    const itemProps = (emptyTagsSchema.properties as any).items.items.properties;
    expect(itemProps.tags.maxItems).toBe(0);
    expect(itemProps.attributes.items.properties).toHaveProperty('key');
    expect(itemProps.attributes.items.properties).toHaveProperty('value');
    expect(itemProps.attributes.items.additionalProperties).toBe(false);

    const withTagsSchema = buildExtractionJsonSchema(['live-music', 'open-source']);
    const tagsProp = (withTagsSchema.properties as any).items.items.properties.tags;
    expect(tagsProp.items.enum).toEqual(['live-music', 'open-source']);
  });

  it('chunks large scraped markdown cleanly within active Ollama num_ctx budget', () => {
    const bigMarkdown = Array.from({ length: 120 }, (_, i) => `## Event ${i}\n${'Details '.repeat(60)}`).join('\n\n');
    const chunks = chunkMarkdownForContext(bigMarkdown, 8192);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(16_000);
    }
  });
});

describe('Nominatim Address Query Guard & Viewbox Formatting', () => {
  it('never appends region_hint when address already includes city/state or ZIP code', () => {
    expect(buildNominatimQueryAddress('100 Congress Ave', 'Austin, TX')).toBe(
      '100 Congress Ave, Austin, TX'
    );
    expect(buildNominatimQueryAddress('100 Congress Ave, Austin, TX', 'Austin, TX')).toBe(
      '100 Congress Ave, Austin, TX'
    );
    expect(buildNominatimQueryAddress('100 Congress Ave 78701', 'Austin, TX')).toBe(
      '100 Congress Ave 78701'
    );
    expect(buildViewboxParam(30.2672, -97.7431)).toBe('-98.2431,30.7672,-97.2431,29.7672');
  });
});

describe('3-State Anti-Zombie Classifier & Autonomous Scout Helpers', () => {
  it('classifies Zombie (GC-deleted, expired one-off, or cancelled rrule), Alias Hit, Primary Hit, and revivable unbounded rrule', () => {
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z');

    // GC-deleted item (canonical_item_id IS NULL) -> zombie
    expect(
      classifySeenUrlState(
        { su_hash: 'h1', item_id: null, item_url_hash: null, expires_at: null, rrule: null, rrule_until: null, status: null },
        nowMs
      )
    ).toBe('zombie');

    // Expired one-off event -> zombie
    expect(
      classifySeenUrlState(
        {
          su_hash: 'h1',
          item_id: 10,
          item_url_hash: 'h1',
          expires_at: '2026-06-10T00:00:00.000Z',
          rrule: null,
          rrule_until: null,
          status: null,
        },
        nowMs
      )
    ).toBe('zombie');

    // Cancelled unbounded rrule past expires_at -> zombie
    expect(
      classifySeenUrlState(
        {
          su_hash: 'h1',
          item_id: 11,
          item_url_hash: 'h1',
          expires_at: '2026-06-10T00:00:00.000Z',
          rrule: 'FREQ=WEEKLY',
          rrule_until: null,
          status: 'cancelled',
        },
        nowMs
      )
    ).toBe('zombie');

    // Non-cancelled unbounded rrule past 35-day lease -> primary (revivable, NOT zombie!)
    expect(
      classifySeenUrlState(
        {
          su_hash: 'h1',
          item_id: 12,
          item_url_hash: 'h1',
          expires_at: '2026-06-10T00:00:00.000Z',
          rrule: 'FREQ=WEEKLY',
          rrule_until: null,
          status: null,
        },
        nowMs
      )
    ).toBe('primary');

    // Alias hit (su_hash !== item.url_hash) -> alias
    expect(
      classifySeenUrlState(
        {
          su_hash: 'alias_hash',
          item_id: 13,
          item_url_hash: 'canonical_hash',
          expires_at: '2026-07-01T00:00:00.000Z',
          rrule: null,
          rrule_until: null,
          status: null,
        },
        nowMs
      )
    ).toBe('alias');
  });

  it('compiles 3-5 word natural scout phrases stripped of search dorks and discovers <link rel="alternate"> RSS/Atom URLs', () => {
    const phrases = compileNaturalScoutPhrases({
      seed_topics: ['site:reddit.com OR "modular synth"', 'board games'],
      center_name: 'Austin TX',
      allowed_types: ['event'],
    });
    expect(phrases.length).toBeGreaterThan(0);
    for (const p of phrases) {
      expect(p).not.toMatch(/\bsite:|\bOR\b|"/);
      const wordCount = p.split(/\s+/).length;
      expect(wordCount).toBeGreaterThanOrEqual(3);
      expect(wordCount).toBeLessThanOrEqual(5);
    }

    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="/app.css">
      <link rel="alternate" type="application/rss+xml" title="Events RSS" href="/feed/events.xml">
    </head><body></body></html>`;
    expect(discoverAlternateFeedUrl(html, 'https://venue.example.org/calendar')).toBe(
      'https://venue.example.org/feed/events.xml'
    );
  });
});
