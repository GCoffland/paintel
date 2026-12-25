import {
  SYSTEM_ATTRIBUTE_KEYS,
  type EntityType,
  type ItemAttributes,
  type ReactionType,
} from './types.js';

export const REACTION_WEIGHTS: Record<ReactionType, number> = {
  nudge: 0.5,
  like: 1.0,
  love: 2.0,
  dislike: -1.0,
  veto: -4.0,
};

export interface TastePrototype {
  id?: number;
  polarity: 1 | -1;
  vote_count: number;
  evidence_mass: number;
  max_unit: number;
  strength: number;
  prototype: number[];
  last_reinforced_at: string;
}

export function l2Norm(vec: readonly number[]): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}`);
    }
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

export function assertValidEmbeddingVector(
  vec: readonly number[],
  expectedDim = 1024
): number[] {
  if (!Array.isArray(vec) || vec.length !== expectedDim) {
    throw new Error(
      `Invalid embedding dimension: expected ${expectedDim}, got ${Array.isArray(vec) ? vec.length : 'non-array'}`
    );
  }
  const norm = l2Norm(vec);
  if (!(norm > 1e-6)) {
    throw new Error(`Invalid embedding vector: L2 norm (${norm}) must exceed 1e-6`);
  }
  return vec.map((v) => v / norm);
}

export function normalizeUnitVector(vec: readonly number[]): number[] {
  const norm = l2Norm(vec);
  if (!(norm > 1e-6)) {
    throw new Error(`Vector L2 norm (${norm}) must exceed 1e-6`);
  }
  return vec.map((v) => v / norm);
}

export function toPgHalfvecLiteral(vec: readonly number[]): string {
  return `[${vec.map((x) => Number(x).toFixed(7)).join(',')}]`;
}

export function parsePgHalfvecLiteral(raw: string | number[] | null | undefined): number[] | null {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw.map(Number);
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((s) => Number(s.trim()));
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-12 ? dot / denom : 0;
}

export function formatFeedSeedEmbedInput(seedTopics: readonly string[]): string {
  const joined = (Array.isArray(seedTopics) ? seedTopics : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .join(', ');
  return `Instruct: Given a user interest profile, retrieve matching events, personals, listings, discussions, places, or media\nQuery: ${joined}`;
}

export function formatTagEmbedInput(tag: { name: string; definition: string }): string {
  return `Instruct: Given a category definition, retrieve matching events, personals, listings, discussions, places, or media\nQuery: ${String(tag.name ?? '').trim()} - ${String(tag.definition ?? '').trim()}`;
}

export function formatItemEmbedInput(item: {
  entity_type: EntityType;
  title: string;
  summary: string | null;
  location_name: string | null;
  tags: readonly string[];
  attributes: ItemAttributes;
}): string {
  const rawBody =
    typeof item.summary === 'string'
      ? item.summary
      : typeof item.attributes?.vibe === 'string'
        ? item.attributes.vibe
        : '';
  const body = rawBody.trim();
  const loc = (typeof item.location_name === 'string' ? item.location_name.trim() : '') || 'N/A';
  const tagsJoined = (item.tags ?? []).join(', ');
  const kvPairs = Object.entries(item.attributes ?? {})
    .filter(([k, v]) => {
      if (k === 'exdates' || k === 'alternate_urls' || k === 'previous_price' || k === 'approx_location') {
        return false;
      }
      if (SYSTEM_ATTRIBUTE_KEYS.has(k) && k !== 'vibe' && k !== 'status') return false;
      return v !== undefined && v !== null && v !== '' && !Array.isArray(v);
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' ');
  return `[${item.entity_type}] ${String(item.title ?? '').trim()}. ${body} Location: ${loc}. Tags: ${tagsJoined} Attributes: ${kvPairs}`.trim();
}

export interface BayesianScoreInput {
  itemEmbedding: readonly number[] | null;
  seedEmbedding: readonly number[] | null;
  positivePrototypes: readonly TastePrototype[];
  negativePrototypes: readonly TastePrototype[];
  entityType: EntityType;
  startsAt: string | null;
  publishedAt: string;
  asOfTs: string;
  zJitter?: number;
}

export interface BayesianScoreBreakdown {
  z_base: number;
  z_pos: number;
  z_pos_combined: number;
  z_neg: number;
  z_age: number;
  z_jitter: number;
  z_total: number;
  probability: number;
}

export function computePrototypeStrength(
  polarity: 1 | -1,
  evidenceMass: number,
  maxUnit: number
): number {
  if (polarity === 1) {
    return 0.85 * Math.log(1 + evidenceMass);
  }
  return 0.8 * maxUnit + 0.45 * Math.log(1 + evidenceMass);
}

export function computeBayesianScore(input: BayesianScoreInput): BayesianScoreBreakdown {
  let z_base = 0.0;
  if (input.itemEmbedding !== null) {
    if (input.seedEmbedding === null) {
      z_base = 1.1;
    } else {
      const sim = cosineSimilarity(input.itemEmbedding, input.seedEmbedding);
      z_base = 6.0 * (sim - 0.45);
    }
  }

  let z_pos = 0.0;
  if (input.itemEmbedding !== null && input.positivePrototypes.length > 0) {
    const topPos = [...input.positivePrototypes]
      .sort((a, b) => b.strength - a.strength)
      .slice(0, 16);
    for (const p of topPos) {
      const sim = cosineSimilarity(input.itemEmbedding, p.prototype);
      const val = p.strength * Math.max(0.0, (sim - 0.45) / 0.55);
      if (val > z_pos) z_pos = val;
    }
  }

  const z_pos_combined =
    z_base >= 0.0 ? z_base + z_pos : z_base * Math.exp(-z_pos) + z_pos;

  let z_neg = 0.0;
  if (input.itemEmbedding !== null && input.negativePrototypes.length > 0) {
    const topNeg = [...input.negativePrototypes]
      .sort((a, b) => b.strength - a.strength)
      .slice(0, 16);
    for (const n of topNeg) {
      const sim = cosineSimilarity(input.itemEmbedding, n.prototype);
      const val = n.strength * Math.max(0.0, (sim - 0.68) / 0.32);
      if (val > z_neg) z_neg = val;
    }
  }

  let z_age = 0.0;
  if (input.startsAt === null && input.entityType !== 'place') {
    const ageDays = Math.max(
      0.0,
      (Date.parse(input.asOfTs) - Date.parse(input.publishedAt)) / 86_400_000.0
    );
    z_age = 0.04 * ageDays;
  }

  const z_jitter = input.zJitter ?? 0.0;
  const rawTotal = z_pos_combined - z_neg - z_age + z_jitter;
  const z_total = Math.max(-30.0, Math.min(30.0, rawTotal));
  const probability = 1.0 / (1.0 + Math.exp(-z_total));

  return {
    z_base,
    z_pos,
    z_pos_combined,
    z_neg,
    z_age,
    z_jitter,
    z_total,
    probability,
  };
}

export interface CanopyVoteInput {
  reaction: ReactionType;
  embedding: readonly number[];
  nowIso?: string;
  maxPrototypesPerPolarity?: number;
}

export function applyCanopyVote(
  existingPrototypes: readonly TastePrototype[],
  vote: CanopyVoteInput
): TastePrototype[] {
  const weight = REACTION_WEIGHTS[vote.reaction];
  const polarity: 1 | -1 = weight > 0 ? 1 : -1;
  const unit = Math.abs(weight);
  const nowIso = vote.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const cap = vote.maxPrototypesPerPolarity ?? 64;

  const vHat = normalizeUnitVector(vote.embedding);
  const otherPolarity = existingPrototypes.filter((p) => p.polarity !== polarity);
  const samePolarity = existingPrototypes
    .filter((p) => p.polarity === polarity)
    .map((p) => ({ ...p, prototype: [...p.prototype] }));

  let bestIdx = -1;
  let bestSim = -Infinity;
  for (let i = 0; i < samePolarity.length; i++) {
    const sim = cosineSimilarity(samePolarity[i].prototype, vHat);
    if (sim > bestSim) {
      bestSim = sim;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0 && bestSim >= 0.8) {
    const target = samePolarity[bestIdx];
    const pRaw = target.prototype.map(
      (comp, idx) => target.evidence_mass * comp + unit * vHat[idx]
    );
    const pNew = normalizeUnitVector(pRaw);
    const newMass = target.evidence_mass + unit;
    const newMaxUnit = Math.max(target.max_unit, unit);
    samePolarity[bestIdx] = {
      ...target,
      vote_count: target.vote_count + 1,
      evidence_mass: newMass,
      max_unit: newMaxUnit,
      strength: computePrototypeStrength(polarity, newMass, newMaxUnit),
      prototype: pNew,
      last_reinforced_at: nowIso,
    };
  } else {
    samePolarity.push({
      polarity,
      vote_count: 1,
      evidence_mass: unit,
      max_unit: unit,
      strength: computePrototypeStrength(polarity, unit, unit),
      prototype: vHat,
      last_reinforced_at: nowIso,
    });

    while (samePolarity.length > cap) {
      let evictIdx = 0;
      let lowestScore = Infinity;
      for (let i = 0; i < samePolarity.length; i++) {
        const p = samePolarity[i];
        const ageDays = Math.max(0, (nowMs - Date.parse(p.last_reinforced_at)) / 86_400_000.0);
        const decayed = p.strength * Math.exp(-ageDays / 90.0);
        if (decayed < lowestScore) {
          lowestScore = decayed;
          evictIdx = i;
        }
      }
      samePolarity.splice(evictIdx, 1);
    }
  }

  return [...otherPolarity, ...samePolarity];
}

export interface HistoricalVoteEntry {
  reaction: ReactionType;
  embedding: readonly number[];
  updatedAt: string;
}

export function replayCanopyPrototypes(
  chronologicalVotes: readonly HistoricalVoteEntry[],
  _asOfIso?: string
): TastePrototype[] {
  let protos: TastePrototype[] = [];
  for (const entry of chronologicalVotes) {
    protos = applyCanopyVote(protos, {
      reaction: entry.reaction,
      embedding: entry.embedding,
      nowIso: entry.updatedAt,
    });
  }
  return protos;
}

/**
 * Clamped Laplace-smoothed per-feed source affinity log-odds prior:
 *   z_source = CLAMP(0.35 * ln((posMass + 2.0) / (negMass + 2.0)), -1.25, +0.75)
 * Unvoted sources (0, 0) return 0.0; +2.0 pseudocounts prevent a single early downvote
 * from collapsing log-odds to -Infinity.
 */
export function computeClampedSourceAffinityZ(posMass: number, negMass: number): number {
  const safePos = Math.max(0, Number.isFinite(posMass) ? posMass : 0);
  const safeNeg = Math.max(0, Number.isFinite(negMass) ? negMass : 0);
  const raw = 0.35 * Math.log((safePos + 2.0) / (safeNeg + 2.0));
  return Math.min(0.75, Math.max(-1.25, raw));
}
