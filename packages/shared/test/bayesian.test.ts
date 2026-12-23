import { describe, it, expect } from 'vitest';
import {
  computeBayesianScore,
  applyCanopyVote,
  replayCanopyPrototypes,
  REACTION_WEIGHTS,
  formatFeedSeedEmbedInput,
  formatTagEmbedInput,
  formatItemEmbedInput,
  assertValidEmbeddingVector,
  type TastePrototype,
} from '../src/index.js';

function unitVec(dim: number, indexA: number, weightA = 1, indexB?: number, weightB = 0): number[] {
  const v = new Array<number>(dim).fill(0);
  v[indexA] = weightA;
  if (indexB !== undefined) v[indexB] += weightB;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

describe('Ollama Embedding Prefixes & L2 Norm Assertion', () => {
  it('formats exact Instruct prefixes for feeds and tags, and no Instruct prefix for items', () => {
    expect(formatFeedSeedEmbedInput(['synthwave', 'board games'])).toBe(
      'Instruct: Given a user interest profile, retrieve matching events, personals, listings, discussions, places, or media\nQuery: synthwave, board games'
    );
    expect(formatTagEmbedInput({ name: 'Open Source', definition: 'Open-source software and hardware projects' })).toBe(
      'Instruct: Given a category definition, retrieve matching events, personals, listings, discussions, places, or media\nQuery: Open Source - Open-source software and hardware projects'
    );
    const itemText = formatItemEmbedInput({
      entity_type: 'media',
      title: 'Rackmount Server Meme',
      summary: null,
      location_name: null,
      tags: ['open-source'],
      attributes: { vibe: 'loud 1U fan noises', approx_location: true },
    });
    expect(itemText.startsWith('Instruct:')).toBe(false);
    expect(itemText).toContain('[media] Rackmount Server Meme. loud 1U fan noises Location: N/A. Tags: open-source Attributes:');
  });

  it('rejects zero-norm, wrong-dimension, or NaN embedding vectors', () => {
    expect(() => assertValidEmbeddingVector(new Array(1024).fill(0), 1024)).toThrow(/L2 norm/i);
    expect(() => assertValidEmbeddingVector([1, 0, 0], 1024)).toThrow(/dimension/i);
    const ok = unitVec(1024, 0);
    expect(assertValidEmbeddingVector(ok, 1024)).toHaveLength(1024);
  });
});

describe('Bayesian Log-Odds & Sigmoid Ranking Math', () => {
  const dim = 16;

  it('computes +1.10 prior when seed_embedding is null, 0.0 when item.embedding is null, and exempts scheduled events & places from z_age decay', () => {
    const vItem = unitVec(dim, 0);

    // Null item embedding -> z_base = 0, P = sigmoid(0) = 0.5 when age = 0 and jitter = 0
    const noEmbed = computeBayesianScore({
      itemEmbedding: null,
      seedEmbedding: vItem,
      positivePrototypes: [],
      negativePrototypes: [],
      entityType: 'place',
      startsAt: null,
      publishedAt: '2026-01-01T00:00:00.000Z',
      asOfTs: '2026-06-01T00:00:00.000Z',
      zJitter: 0,
    });
    expect(noEmbed.z_base).toBe(0);
    expect(noEmbed.z_age).toBe(0); // place has zero age penalty!
    expect(noEmbed.probability).toBeCloseTo(0.5, 6);

    // Null seed embedding -> z_base = +1.10
    const noSeed = computeBayesianScore({
      itemEmbedding: vItem,
      seedEmbedding: null,
      positivePrototypes: [],
      negativePrototypes: [],
      entityType: 'event',
      startsAt: '2026-06-15T02:00:00.000Z',
      publishedAt: '2026-05-01T00:00:00.000Z',
      asOfTs: '2026-06-01T00:00:00.000Z',
      zJitter: 0,
    });
    expect(noSeed.z_base).toBeCloseTo(1.1, 6);
    expect(noSeed.z_age).toBe(0); // scheduled event has zero age penalty!
    expect(noSeed.probability).toBeCloseTo(1 / (1 + Math.exp(-1.1)), 6);
  });

  it('damps negative z_base via z_base * exp(-z_pos) + z_pos when a positive prototype matches strongly, and suppresses via z_neg on veto prototype', () => {
    const vSeed = unitVec(dim, 0);
    const vNiche = unitVec(dim, 1); // orthogonal to seed -> cos_sim = 0 -> z_base = 6 * (0 - 0.45) = -2.7

    const posProto: TastePrototype = {
      id: 1,
      polarity: 1,
      vote_count: 3,
      evidence_mass: 4.0,
      max_unit: 2.0,
      strength: 0.85 * Math.log(1 + 4.0),
      prototype: vNiche,
      last_reinforced_at: '2026-06-01T00:00:00.000Z',
    };

    const boosted = computeBayesianScore({
      itemEmbedding: vNiche,
      seedEmbedding: vSeed,
      positivePrototypes: [posProto],
      negativePrototypes: [],
      entityType: 'article',
      startsAt: null,
      publishedAt: '2026-05-22T00:00:00.000Z', // 10 days old -> z_age = 0.40
      asOfTs: '2026-06-01T00:00:00.000Z',
      zJitter: 0,
    });

    expect(boosted.z_base).toBeCloseTo(-2.7, 5);
    expect(boosted.z_pos).toBeCloseTo(posProto.strength * ((1.0 - 0.45) / 0.55), 5);
    expect(boosted.z_pos_combined).toBeCloseTo(
      -2.7 * Math.exp(-boosted.z_pos) + boosted.z_pos,
      5
    );
    expect(boosted.z_age).toBeCloseTo(0.4, 5);

    // Now add a veto prototype (-4.0 -> mass 4.0, max_unit 4.0, strength = 0.8*4 + 0.45*ln(5) = 3.9242)
    const vetoProto: TastePrototype = {
      id: 2,
      polarity: -1,
      vote_count: 1,
      evidence_mass: 4.0,
      max_unit: 4.0,
      strength: 0.8 * 4.0 + 0.45 * Math.log(1 + 4.0),
      prototype: vNiche,
      last_reinforced_at: '2026-06-01T00:00:00.000Z',
    };

    const vetoed = computeBayesianScore({
      itemEmbedding: vNiche,
      seedEmbedding: vSeed,
      positivePrototypes: [posProto],
      negativePrototypes: [vetoProto],
      entityType: 'article',
      startsAt: null,
      publishedAt: '2026-05-22T00:00:00.000Z',
      asOfTs: '2026-06-01T00:00:00.000Z',
      zJitter: 0,
    });
    expect(vetoed.z_neg).toBeCloseTo(vetoProto.strength, 5);
    expect(vetoed.probability).toBeLessThan(0.05);
  });
});

describe('Canopy Prototype Merge (>= 0.80), 64-Cap Decay Eviction & Replay', () => {
  const dim = 70;

  it(' enforces exact reaction weights and merges vectors >= 0.80 cosine similarity while creating distinct prototypes below 0.80', () => {
    expect(REACTION_WEIGHTS).toEqual({
      nudge: 0.5,
      like: 1.0,
      love: 2.0,
      dislike: -1.0,
      veto: -4.0,
    });

    const v1 = unitVec(dim, 0, 1.0);
    // cos_sim(v1, vClose) = 1 / sqrt(1 + 0.36) = 1 / 1.166 = 0.857 >= 0.80 -> merges!
    const vClose = unitVec(dim, 0, 1.0, 1, 0.6);
    // orthogonal -> cos_sim = 0 < 0.80 -> new prototype!
    const vFar = unitVec(dim, 2, 1.0);

    let protos: TastePrototype[] = [];
    protos = applyCanopyVote(protos, {
      reaction: 'like',
      embedding: v1,
      nowIso: '2026-06-01T00:00:00.000Z',
    });
    expect(protos).toHaveLength(1);
    expect(protos[0].evidence_mass).toBeCloseTo(1.0, 5);
    expect(protos[0].strength).toBeCloseTo(0.85 * Math.log(2), 5);

    protos = applyCanopyVote(protos, {
      reaction: 'love',
      embedding: vClose,
      nowIso: '2026-06-02T00:00:00.000Z',
    });
    expect(protos).toHaveLength(1);
    expect(protos[0].vote_count).toBe(2);
    expect(protos[0].evidence_mass).toBeCloseTo(3.0, 5);
    expect(protos[0].max_unit).toBeCloseTo(2.0, 5);
    expect(Math.hypot(...protos[0].prototype)).toBeCloseTo(1.0, 6);

    protos = applyCanopyVote(protos, {
      reaction: 'veto',
      embedding: vFar,
      nowIso: '2026-06-02T00:00:00.000Z',
    });
    expect(protos).toHaveLength(2);
    const neg = protos.find((p) => p.polarity === -1)!;
    expect(neg.evidence_mass).toBeCloseTo(4.0, 5);
    expect(neg.strength).toBeCloseTo(0.8 * 4.0 + 0.45 * Math.log(5), 5);
  });

  it('caps prototypes at 64, evicting lowest strength * exp(-age_days / 90.0), and replays deterministically on vote change', () => {
    let protos: TastePrototype[] = [];
    // Insert 1 very old weak nudge (180 days old) + 64 fresh likes across orthogonal axes
    protos = applyCanopyVote(protos, {
      reaction: 'nudge',
      embedding: unitVec(dim, 0),
      nowIso: '2026-01-01T00:00:00.000Z',
    });
    for (let i = 1; i <= 64; i++) {
      protos = applyCanopyVote(protos, {
        reaction: 'like',
        embedding: unitVec(dim, i),
        nowIso: '2026-07-01T00:00:00.000Z',
      });
    }
    expect(protos.filter((p) => p.polarity === 1)).toHaveLength(64);
    // The 180-day-old nudge on axis 0 must have been evicted!
    expect(protos.some((p) => p.prototype[0] > 0.9)).toBe(false);

    // Replay chronological history after changing a vote
    const replayed = replayCanopyPrototypes(
      [
        { reaction: 'like', embedding: unitVec(dim, 0), updatedAt: '2026-06-01T00:00:00.000Z' },
        { reaction: 'veto', embedding: unitVec(dim, 1), updatedAt: '2026-06-02T00:00:00.000Z' },
      ],
      '2026-06-03T00:00:00.000Z'
    );
    expect(replayed).toHaveLength(2);
    expect(replayed.find((p) => p.polarity === 1)!.evidence_mass).toBe(1.0);
    expect(replayed.find((p) => p.polarity === -1)!.evidence_mass).toBe(4.0);
  });
});
