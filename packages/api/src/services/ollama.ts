import {
  ENTITY_TYPES,
  GUIDED_ATTRIBUTE_KEYS,
  assertValidEmbeddingVector,
  type EntityType,
  type ItemAttributes,
} from '@paintel/shared';
import type { ApiConfig } from '../config.js';
import {
  composeAbortSignal,
  isAbortError,
  throwIfAborted,
} from '../workers/job-manager.js';
import type { OllamaPauseController } from './ollama-pause.js';

export interface OllamaPsModel {
  name: string;
  size_vram?: number;
  context_length?: number;
}

export interface ExtractedRawItem {
  entity_type: EntityType;
  title: string;
  summary: string | null;
  url: string | null;
  image_url: string | null;
  starts_at: string | null;
  ends_at: string | null;
  is_all_day: boolean;
  rrule: string | null;
  rrule_until: string | null;
  location_name: string | null;
  location_address: string | null;
  is_remote: boolean;
  price: number | null;
  is_free: boolean;
  is_stub: boolean;
  tags: string[];
  attributes: Array<{ key: string; value: string | number | boolean }>;
}

export interface ExtractionBatchResult {
  page_type: 'hub' | 'leaf' | 'empty';
  items: ExtractedRawItem[];
}

/**
 * Builds a strict llama.cpp GBNF-compatible JSON Schema:
 * - KV-array scalar attributes `[{"key": "...", "value": "string|number|boolean"}]`
 * - `"additionalProperties": false` on every object
 * - ZERO `"maxLength" > 2000`
 * - `"maxItems": 0` on `tags` when `allowedTagSlugs` is empty
 */
export function buildExtractionJsonSchema(
  allowedTagSlugs: readonly string[]
): Record<string, unknown> {
  const tagsProperty =
    allowedTagSlugs.length === 0
      ? {
          type: 'array',
          items: { type: 'string', maxLength: 64 },
          maxItems: 0,
        }
      : {
          type: 'array',
          items: { type: 'string', enum: [...allowedTagSlugs] },
          maxItems: Math.min(12, allowedTagSlugs.length),
        };

  return {
    type: 'object',
    additionalProperties: false,
    required: ['page_type', 'items'],
    properties: {
      page_type: {
        type: 'string',
        enum: ['hub', 'leaf', 'empty'],
      },
      items: {
        type: 'array',
        maxItems: 25,
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'entity_type',
            'title',
            'summary',
            'url',
            'image_url',
            'starts_at',
            'ends_at',
            'is_all_day',
            'rrule',
            'rrule_until',
            'location_name',
            'location_address',
            'is_remote',
            'price',
            'is_free',
            'is_stub',
            'tags',
            'attributes',
          ],
          properties: {
            entity_type: { type: 'string', enum: [...ENTITY_TYPES] },
            title: { type: 'string', maxLength: 300 },
            summary: { type: ['string', 'null'], maxLength: 1800 },
            url: { type: ['string', 'null'], maxLength: 1500 },
            image_url: { type: ['string', 'null'], maxLength: 1500 },
            starts_at: { type: ['string', 'null'], maxLength: 64 },
            ends_at: { type: ['string', 'null'], maxLength: 64 },
            is_all_day: { type: 'boolean' },
            rrule: { type: ['string', 'null'], maxLength: 256 },
            rrule_until: { type: ['string', 'null'], maxLength: 64 },
            location_name: {
              type: ['string', 'null'],
              maxLength: 240,
              description:
                'Venue, business, park, or building name only (e.g. "Edmonds Center for the Arts").',
            },
            location_address: {
              type: ['string', 'null'],
              maxLength: 360,
              description:
                'Clean geocodable street address only: street number, street name, city, state/province, and postal code (e.g. "410 4th Ave N, Edmonds, WA 98020"). Omit venue names and omit interior room, floor, suite, or unit notes like "Suite 102" or "Upstairs".',
            },
            is_remote: { type: 'boolean' },
            price: { type: ['number', 'null'] },
            is_free: { type: 'boolean' },
            is_stub: { type: 'boolean' },
            tags: tagsProperty,
            attributes: {
              type: 'array',
              maxItems: 10,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['key', 'value'],
                properties: {
                  key: { type: 'string', maxLength: 64 },
                  value: { type: ['string', 'number', 'boolean'], maxLength: 500 },
                },
              },
            },
          },
        },
      },
    },
  };
}

export function buildRuleVerdictJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'reason'],
    properties: {
      verdict: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
      reason: { type: 'string', maxLength: 400 },
    },
  };
}

export function buildTagVerifyJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['matched_ids'],
    properties: {
      matched_ids: {
        type: 'array',
        maxItems: 50,
        items: { type: 'integer' },
      },
    },
  };
}

/**
 * Chunks large markdown scrapes safely against active Ollama num_ctx
 * so each chunk stays comfortably under token limits and <= 25 items/chunk.
 */
export function chunkMarkdownForContext(markdown: string, activeNumCtx = 32_768): string[] {
  const clean = markdown.trim();
  if (!clean) return [];

  // Reserve ~10K tokens for prompt + 8192 output tokens; ~3.2 chars/token heuristic, min 12K chars, max 48K chars
  const usableTokens = Math.max(4000, activeNumCtx - 10_000);
  const maxChars = Math.min(48_000, Math.max(12_000, Math.floor(usableTokens * 3)));

  if (clean.length <= maxChars) return [clean];

  const blocks = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';

  for (const block of blocks) {
    if (block.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < block.length; i += maxChars) {
        chunks.push(block.slice(i, i + maxChars));
      }
      continue;
    }
    const next = current ? `${current}\n\n${block}` : block;
    if (next.length > maxChars && current) {
      chunks.push(current);
      current = block;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function kvArrayToAttributes(
  kvList: ReadonlyArray<{ key: string; value: string | number | boolean }> | undefined
): ItemAttributes {
  const out: ItemAttributes = {};
  if (!Array.isArray(kvList)) return out;
  for (const pair of kvList) {
    if (!pair || typeof pair.key !== 'string') continue;
    const key = pair.key
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!key) continue;
    out[key] = pair.value;
  }
  return out;
}

export class OllamaService {
  constructor(
    private readonly config: ApiConfig,
    private readonly pauseController?: OllamaPauseController
  ) {}

  async getPs(signal?: AbortSignal): Promise<{ models: OllamaPsModel[]; activeNumCtx: number }> {
    const res = await fetch(`${this.config.ollamaUrl}/api/ps`, {
      method: 'GET',
      signal: composeAbortSignal(5_000, signal),
    });
    if (!res.ok) {
      throw new Error(`Ollama GET /api/ps failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      models?: Array<{
        name?: string;
        model?: string;
        size_vram?: number;
        context_length?: number;
      }>;
    };
    const models: OllamaPsModel[] = (data.models ?? []).map((m) => ({
      name: m.name ?? m.model ?? 'unknown',
      size_vram: m.size_vram,
      context_length: m.context_length,
    }));
    const chatEntry = models.find((m) => m.name === this.config.ollamaChatModel);
    return {
      models,
      activeNumCtx: chatEntry?.context_length ?? 32_768,
    };
  }

  private async chatStructured<T>(
    messages: Array<{ role: 'system' | 'user'; content: string; images?: string[] }>,
    schema: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    await this.pauseController?.waitUntilUnpaused(signal);
    const res = await fetch(`${this.config.ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: composeAbortSignal(180_000, signal),
      body: JSON.stringify({
        model: this.config.ollamaChatModel,
        messages,
        think: false,
        stream: false,
        format: schema,
        options: {
          num_predict: 8192,
          temperature: 0.1,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama POST /api/chat HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    const body = (await res.json()) as { message?: { content?: string } };
    const content = body.message?.content;
    if (!content) {
      throw new Error('Ollama /api/chat returned empty message.content');
    }
    return JSON.parse(content) as T;
  }

  async extractFromMarkdown(params: {
    sourceUrl: string;
    sourceName: string;
    timezoneHint: string;
    regionHint: string | null;
    markdown: string;
    allowedTags: Array<{ slug: string; definition: string }>;
    isLeafScrape?: boolean;
    signal?: AbortSignal;
    onChunkProgress?: (chunkIndex: number, totalChunks: number) => void;
  }): Promise<ExtractionBatchResult> {
    throwIfAborted(params.signal);
    let activeNumCtx = 32_768;
    try {
      const ps = await this.getPs(params.signal);
      activeNumCtx = ps.activeNumCtx;
    } catch (err) {
      if (isAbortError(err)) throw err;
      // fall back to 32768 if /api/ps is transiently unavailable
    }

    const tagSlugs = params.allowedTags.map((t) => t.slug);
    const schema = buildExtractionJsonSchema(tagSlugs);
    const guidedSummary = Object.entries(GUIDED_ATTRIBUTE_KEYS)
      .map(([t, keys]) => `${t}: ${keys.join(', ')}`)
      .join(' | ');
    const tagDefs = params.allowedTags
      .map((t) => `- ${t.slug}: ${t.definition}`)
      .join('\n');

    const chunks = chunkMarkdownForContext(params.markdown, activeNumCtx);
    const allItems: ExtractedRawItem[] = [];
    let pageType: 'hub' | 'leaf' | 'empty' = params.isLeafScrape ? 'leaf' : 'empty';

    for (let i = 0; i < chunks.length; i++) {
      throwIfAborted(params.signal);
      params.onChunkProgress?.(i + 1, chunks.length);
      const chunk = chunks[i];
      const parsed = await this.chatStructured<ExtractionBatchResult>(
        [
          {
            role: 'system',
            content: [
              'You extract structured real-world items (event, personal, listing, media, discussion, article, place) from web content.',
              `Default timezone: ${params.timezoneHint}. Region hint: ${params.regionHint ?? 'N/A'}.`,
              'For media (memes/pure images), summary MUST be null and put a brief description in attributes key "vibe".',
              'For non-event entities, starts_at, ends_at, rrule, and rrule_until MUST be null.',
              'For location_address, output ONLY clean street number + street + city + state + postal code (omit interior room, floor, suite, or unit notes like "Suite 102" or "Upstairs"; put venue names in location_name).',
              'Set is_stub=true when a card links to a dedicated detail page with missing details (times, prices, full text).',
              `Guided attribute keys by entity_type: ${guidedSummary}.`,
              tagDefs ? `Allowed tags:\n${tagDefs}` : 'No tags are defined; return tags: [].',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `Source: ${params.sourceName} (${params.sourceUrl})\n\nContent:\n${chunk}`,
          },
        ],
        schema,
        params.signal
      );

      if (parsed.page_type === 'hub') pageType = 'hub';
      else if (parsed.page_type === 'leaf' && pageType === 'empty') pageType = 'leaf';
      if (Array.isArray(parsed.items)) {
        allItems.push(...parsed.items);
      }
    }

    return { page_type: pageType, items: allItems };
  }

  async extractFromVisionImage(params: {
    imageBase64: string;
    sourceUrl: string;
    titleHint: string;
    timezoneHint: string;
    allowedTags: Array<{ slug: string; definition: string }>;
    signal?: AbortSignal;
  }): Promise<ExtractionBatchResult> {
    const schema = buildExtractionJsonSchema(params.allowedTags.map((t) => t.slug));
    return this.chatStructured<ExtractionBatchResult>(
      [
        {
          role: 'system',
          content:
            `Extract event flyer details or meme vibe from this image. Timezone: ${params.timezoneHint}. ` +
            'If it is a meme/pure image (entity_type="media"), set summary=null and put a short description in attributes key "vibe". ' +
            'For location_address, output ONLY clean street number + street + city + state + postal code (omit interior room, floor, suite, or unit notes like "Suite 102" or "Upstairs").',
        },
        {
          role: 'user',
          content: `Source URL: ${params.sourceUrl}\nTitle hint: ${params.titleHint}`,
          images: [params.imageBase64],
        },
      ],
      schema,
      params.signal
    );
  }

  async verifyCustomRule(params: {
    rulePrompt: string;
    itemText: string;
    signal?: AbortSignal;
  }): Promise<{ verdict: 'pass' | 'fail' | 'unknown'; reason: string }> {
    return this.chatStructured<{ verdict: 'pass' | 'fail' | 'unknown'; reason: string }>(
      [
        {
          role: 'system',
          content:
            'Evaluate whether the candidate item satisfies the standing-query custom rule. ' +
            'Return verdict="pass" if satisfied, "fail" if violated, or "unknown" if insufficient evidence.',
        },
        {
          role: 'user',
          content: `Rule: ${params.rulePrompt}\n\nCandidate Item:\n${params.itemText}`,
        },
      ],
      buildRuleVerdictJsonSchema(),
      params.signal
    );
  }

  async verifyTagBatch(params: {
    tagSlug: string;
    tagName: string;
    tagDefinition: string;
    candidates: Array<{ id: number; title: string; summary: string | null }>;
    signal?: AbortSignal;
  }): Promise<number[]> {
    if (params.candidates.length === 0) return [];
    const res = await this.chatStructured<{ matched_ids: number[] }>(
      [
        {
          role: 'system',
          content:
            'Return matched_ids containing ONLY the candidate integer IDs that strictly satisfy the tag definition.',
        },
        {
          role: 'user',
          content:
            `Tag: ${params.tagName} (${params.tagSlug})\nDefinition: ${params.tagDefinition}\n\nCandidates:\n` +
            params.candidates
              .map((c) => `ID ${c.id}: ${c.title} — ${c.summary ?? ''}`)
              .join('\n'),
        },
      ],
      buildTagVerifyJsonSchema(),
      params.signal
    );
    return Array.isArray(res.matched_ids) ? res.matched_ids : [];
  }

  /**
   * Embeds one or more pre-formatted strings via the configured 1024-dim embedding model
   * and asserts L2_norm > 1e-6 on every returned vector.
   */
  async embedBatch(
    formattedInputs: readonly string[],
    signal?: AbortSignal
  ): Promise<number[][]> {
    if (formattedInputs.length === 0) return [];
    await this.pauseController?.waitUntilUnpaused(signal);
    const res = await fetch(`${this.config.ollamaUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: composeAbortSignal(60_000, signal),
      body: JSON.stringify({
        model: this.config.ollamaEmbedModel,
        input: formattedInputs,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama POST /api/embed HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }
    const body = (await res.json()) as { embeddings?: number[][] };
    if (!Array.isArray(body.embeddings) || body.embeddings.length !== formattedInputs.length) {
      throw new Error('Ollama /api/embed returned mismatched embeddings count');
    }
    return body.embeddings.map((vec) => assertValidEmbeddingVector(vec, 1024));
  }
}
