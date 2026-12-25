import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { CustomRule } from '@paintel/shared';
import type { ApiConfig } from '../config.js';
import type { DbPoolLike } from '../db/pool.js';
import type { Repositories } from '../db/repositories/index.js';
import type { SystemUpdaterService } from '../services/system-updater.js';
import type { PipelineEngine } from '../workers/pipeline.js';

export type TypedFastifyApp = FastifyInstance<
  any,
  any,
  any,
  any,
  TypeBoxTypeProvider
>;

export interface RouteContext {
  readonly app: TypedFastifyApp;
  readonly config: ApiConfig;
  readonly pool: DbPoolLike;
  readonly repos: Repositories;
  readonly pipeline: PipelineEngine;
  readonly updater: SystemUpdaterService;
  readonly getMigrationError: () => string | null;
}

export function safeStr(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val).trim();
  return '';
}

export function safeStrArray(arr: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(arr)) return [];
  return arr.map((v) => safeStr(v)).filter(Boolean);
}

export function normalizeCustomRules(
  rawRules:
    | ReadonlyArray<{ rule_hash?: string; prompt: unknown; mode?: 'strict' | 'permissive' }>
    | undefined
): CustomRule[] {
  if (!Array.isArray(rawRules)) return [];
  const seen = new Set<string>();
  const out: CustomRule[] = [];
  for (const r of rawRules) {
    const prompt = safeStr(r?.prompt);
    if (!prompt) continue;
    const rule_hash = createHash('sha256').update(prompt).digest('hex').slice(0, 16);
    if (seen.has(rule_hash)) continue;
    seen.add(rule_hash);
    out.push({
      rule_hash,
      prompt,
      mode: r?.mode === 'permissive' ? 'permissive' : 'strict',
    });
  }
  return out;
}

export async function probeHttpService(
  url: string,
  headers?: Record<string, string>
): Promise<{ ok: boolean; latency_ms: number | null; detail?: string }> {
  if (!url) return { ok: false, latency_ms: null, detail: 'Not configured' };
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(3_500),
    });
    return {
      ok: res.status < 500,
      latency_ms: Date.now() - t0,
      detail: `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - t0,
      detail: (err as Error).message,
    };
  }
}
