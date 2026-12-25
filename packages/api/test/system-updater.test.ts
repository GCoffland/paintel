import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../src/config.js';
import { buildApiApp } from '../src/app.js';
import { SystemUpdaterService } from '../src/services/system-updater.js';

const WORKSPACE_TMP_BASE = resolve(import.meta.dirname, '../../../build-tmp');

describe('SystemUpdaterService & /api/system/updates OpenAPI endpoints', () => {
  const createdDirs: string[] = [];

  function makeTempStateDir(): string {
    mkdirSync(WORKSPACE_TMP_BASE, { recursive: true });
    const dir = mkdtempSync(resolve(WORKSPACE_TMP_BASE, 'test-api-updater-'));
    createdDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of createdDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  const samplePackagesIndex = [
    'Package: paintel-api',
    'Version: 0.1.7-1',
    'Architecture: amd64',
    'Filename: ./paintel-api_0.1.7-1_amd64.deb',
    '',
    'Package: paintel-web',
    'Version: 0.1.9-1',
    'Architecture: amd64',
    'Filename: ./paintel-web_0.1.9-1_amd64.deb',
    '',
  ].join('\n');

  it('detects available backend update (from -> to), caches APT catalog, and writes systemd .path trigger atomically', async () => {
    const stateDir = makeTempStateDir();
    const fakePathUnit = resolve(stateDir, 'paintel-api-updater.path');
    const fakeSystemdRun = resolve(stateDir, 'systemd-run');
    writeFileSync(fakePathUnit, '[Path]\n');
    mkdirSync(fakeSystemdRun, { recursive: true });

    let fetchCalls = 0;
    const updater = new SystemUpdaterService({
      fallbackVersion: '0.1.6',
      aptRepoUrl: 'https://apt.example.org/paintel/',
      stateDir,
      systemdRunDir: fakeSystemdRun,
      updaterPathUnitFile: fakePathUnit,
      queryInstalledDebVersion: async () => ({
        version: '0.1.6-1',
        debManaged: true,
      }),
      fetchPackagesIndex: async () => {
        fetchCalls += 1;
        return samplePackagesIndex;
      },
    });

    const status1 = await updater.getStatus({ refresh: false });
    expect(fetchCalls).toBe(1);
    expect(status1.apt_repo_url).toBe('https://apt.example.org/paintel/');
    expect(status1.backend.current_version).toBe('0.1.6-1');
    expect(status1.backend.target_version).toBe('0.1.7-1');
    expect(status1.backend.update_available).toBe(true);
    expect(status1.backend.deb_managed).toBe(true);
    expect(status1.backend.updater_ready).toBe(true);
    expect(status1.catalog.paintel_api).toBe('0.1.7-1');
    expect(status1.catalog.paintel_web).toBe('0.1.9-1');

    // Cached call does not re-fetch unless refresh: true
    await updater.getStatus({ refresh: false });
    expect(fetchCalls).toBe(1);
    await updater.getStatus({ refresh: true });
    expect(fetchCalls).toBe(2);

    // Apply writes status-update-api.json + trigger-update-api.json
    const applied = await updater.triggerUpdate();
    expect(applied.accepted).toBe(true);
    expect(applied.from_version).toBe('0.1.6-1');
    expect(applied.to_version).toBe('0.1.7-1');

    const triggerJson = JSON.parse(
      readFileSync(resolve(stateDir, 'trigger-update-api.json'), 'utf8')
    );
    expect(triggerJson.from_version).toBe('0.1.6-1');
    expect(triggerJson.to_version).toBe('0.1.7-1');

    const statusAfterTrigger = await updater.getStatus({ refresh: false });
    expect(statusAfterTrigger.backend.last_operation?.state).toBe('running');
  });

  it('exposes authenticated GET /api/system/updates and POST /api/system/updates/apply routes', async () => {
    const stateDir = makeTempStateDir();
    const fakePathUnit = resolve(stateDir, 'paintel-api-updater.path');
    const fakeSystemdRun = resolve(stateDir, 'systemd-run');
    writeFileSync(fakePathUnit, '[Path]\n');
    mkdirSync(fakeSystemdRun, { recursive: true });

    const updater = new SystemUpdaterService({
      fallbackVersion: '0.1.6',
      aptRepoUrl: 'https://apt.example.org/paintel/',
      stateDir,
      systemdRunDir: fakeSystemdRun,
      updaterPathUnitFile: fakePathUnit,
      queryInstalledDebVersion: async () => ({
        version: '0.1.6-1',
        debManaged: true,
      }),
      fetchPackagesIndex: async () => samplePackagesIndex,
    });

    const config = loadApiConfig({
      PAINTEL_API_KEY: 'test-secret-key',
      LOG_LEVEL: 'silent',
      ENABLE_WORKERS: 'false',
    });

    const mockPool = {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
        release: () => {},
      }),
      end: async () => {},
    };

    const app = await buildApiApp({
      config,
      pool: mockPool as any,
      updater,
    });

    try {
      const unauth = await app.inject({
        method: 'GET',
        url: '/api/system/updates',
      });
      expect(unauth.statusCode).toBe(401);

      const getRes = await app.inject({
        method: 'GET',
        url: '/api/system/updates?refresh=true',
        headers: { authorization: 'Bearer test-secret-key' },
      });
      expect(getRes.statusCode).toBe(200);
      const body = getRes.json();
      expect(body.backend.current_version).toBe('0.1.6-1');
      expect(body.backend.target_version).toBe('0.1.7-1');
      expect(body.backend.update_available).toBe(true);

      const postRes = await app.inject({
        method: 'POST',
        url: '/api/system/updates/apply',
        headers: { authorization: 'Bearer test-secret-key' },
      });
      expect(postRes.statusCode).toBe(202);
      expect(postRes.json().from_version).toBe('0.1.6-1');
      expect(postRes.json().to_version).toBe('0.1.7-1');
    } finally {
      await app.close();
    }
  });
});
