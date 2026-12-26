import { describe, it, expect } from 'vitest';
import {
  ALL_PIPELINE_STAGES,
  PIPELINE_STAGE_METADATA,
  formatDurationSeconds,
  formatLiveElapsed,
  getPipelineStageMeta,
  shouldAutoPollJobs,
} from '../src/lib/pipeline-stages.js';

describe('Human-Readable Pipeline Stages, GPU Badges & Live Job Helpers', () => {
  it('provides plain-English titles, GPU vs CPU/Net badges, and tooltip descriptions for all 14 pipeline stages (including imap)', () => {
    const expectedStages = [
      'scout',
      'scrape',
      'miniflux',
      'ical',
      'imap',
      'one_hop',
      'extract',
      'geocode',
      'image_hash',
      'embed',
      'rules',
      'alerts',
      'sync',
      'gc',
    ];
    expect([...ALL_PIPELINE_STAGES].sort()).toEqual([...expectedStages].sort());

    for (const stage of expectedStages) {
      const meta = getPipelineStageMeta(stage);
      expect(meta.stage).toBe(stage);
      expect(meta.title.length).toBeGreaterThan(8);
      expect(meta.title).not.toBe(stage.toUpperCase());
      expect(['GPU', 'CPU/Net']).toContain(meta.badgeLabel);
      expect(meta.description.length).toBeGreaterThan(25);
    }

    expect(PIPELINE_STAGE_METADATA.one_hop.title).toContain('1-Hop');
    expect(PIPELINE_STAGE_METADATA.one_hop.usesGpu).toBe(true);
    expect(PIPELINE_STAGE_METADATA.gc.title).toContain('Database Cleanup');
    expect(PIPELINE_STAGE_METADATA.gc.usesGpu).toBe(false);
    expect(PIPELINE_STAGE_METADATA.extract.usesGpu).toBe(true);
    expect(PIPELINE_STAGE_METADATA.embed.usesGpu).toBe(true);
    expect(PIPELINE_STAGE_METADATA.geocode.usesGpu).toBe(false);

    const unknown = getPipelineStageMeta('custom_future_stage');
    expect(unknown.title).toBe('Custom Future Stage');
    expect(unknown.badgeLabel).toBe('CPU/Net');
  });

  it('formats durations in seconds, live elapsed timers, and 2s auto-poll detection', () => {
    expect(formatDurationSeconds(null)).toBe('—');
    expect(formatDurationSeconds(185)).toBe('0.19s');
    expect(formatDurationSeconds(1420)).toBe('1.42s');
    expect(formatDurationSeconds(12_340)).toBe('12.3s');
    expect(formatDurationSeconds(65_400)).toBe('1m 5s');

    const baseMs = Date.parse('2026-07-01T12:00:00.000Z');
    expect(formatLiveElapsed(null, baseMs)).toBe('Queued');
    expect(formatLiveElapsed('2026-07-01T12:00:00.000Z', baseMs + 14_200)).toBe('00:14');
    expect(formatLiveElapsed('2026-07-01T12:00:00.000Z', baseMs + 125_000)).toBe('02:05');

    expect(shouldAutoPollJobs(null)).toBe(false);
    expect(shouldAutoPollJobs({ active: [], queued: [] })).toBe(false);
    expect(shouldAutoPollJobs({ active: [{} as any], queued: [] })).toBe(true);
    expect(shouldAutoPollJobs({ active: [], queued: [{} as any] })).toBe(true);
  });
});
