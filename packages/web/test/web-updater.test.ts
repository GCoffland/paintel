import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebPackageUpdater } from '../src/lib/server/web-updater.js';
import {
  countAvailableServiceUpdates,
  formatUpdateButtonLabel,
  formatVersionTransitionText,
} from '../src/lib/update-ui-helpers.js';

const WORKSPACE_TMP_BASE = resolve(import.meta.dirname, '../../../build-tmp');

describe('WebPackageUpdater (paintel-web standalone self-update controller)', () => {
  const createdDirs: string[] = [];

  function makeTempStateDir(): string {
    mkdirSync(WORKSPACE_TMP_BASE, { recursive: true });
    const dir = mkdtempSync(resolve(WORKSPACE_TMP_BASE, 'test-web-updater-'));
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
    '',
    'Package: paintel-web',
    'Version: 0.1.9-1',
    'Architecture: amd64',
    '',
  ].join('\n');

  it('reports from -> to versions for paintel-web and writes trigger-update-web.json atomically', async () => {
    const stateDir = makeTempStateDir();
    const fakePathUnit = resolve(stateDir, 'paintel-web-updater.path');
    const fakeSystemdRun = resolve(stateDir, 'systemd-run');
    writeFileSync(fakePathUnit, '[Path]\n');
    mkdirSync(fakeSystemdRun, { recursive: true });

    const updater = new WebPackageUpdater({
      fallbackVersion: '0.1.8',
      aptRepoUrl: 'https://apt.example.org/paintel/',
      stateDir,
      systemdRunDir: fakeSystemdRun,
      updaterPathUnitFile: fakePathUnit,
      queryInstalledDebVersion: async () => ({
        version: '0.1.8-1',
        debManaged: true,
      }),
      fetchPackagesIndex: async () => samplePackagesIndex,
    });

    const st = await updater.getStatus({ refresh: true });
    expect(st.frontend.package_name).toBe('paintel-web');
    expect(st.frontend.current_version).toBe('0.1.8-1');
    expect(st.frontend.target_version).toBe('0.1.9-1');
    expect(st.frontend.update_available).toBe(true);
    expect(st.frontend.updater_ready).toBe(true);

    const applied = await updater.triggerUpdate();
    expect(applied.accepted).toBe(true);
    expect(applied.from_version).toBe('0.1.8-1');
    expect(applied.to_version).toBe('0.1.9-1');

    const trigger = JSON.parse(
      readFileSync(resolve(stateDir, 'trigger-update-web.json'), 'utf8')
    );
    expect(trigger.from_version).toBe('0.1.8-1');
    expect(trigger.to_version).toBe('0.1.9-1');
  });

  it('formats Backend & Frontend update button labels with exact from -> to versions and counts available updates', () => {
    expect(
      formatUpdateButtonLabel(
        'Backend',
        {
          current_version: '0.1.6-1',
          target_version: '0.1.7-1',
          update_available: true,
        },
        false
      )
    ).toBe('⬆ Update Backend (0.1.6-1 → 0.1.7-1)');

    expect(
      formatUpdateButtonLabel(
        'Frontend',
        {
          current_version: '0.1.8-1',
          target_version: '0.1.9-1',
          update_available: true,
        },
        true
      )
    ).toBe('Updating Frontend (0.1.8-1 → 0.1.9-1)…');

    expect(
      formatUpdateButtonLabel(
        'Backend',
        {
          current_version: '0.1.7-1',
          target_version: '0.1.7-1',
          update_available: false,
        },
        false
      )
    ).toBe('✓ Backend Up to Date (0.1.7-1)');

    expect(
      formatVersionTransitionText({
        current_version: '0.1.6-1',
        target_version: '0.1.7-1',
        update_available: true,
      })
    ).toBe('0.1.6-1 → 0.1.7-1');

    expect(
      countAvailableServiceUpdates(
        { update_available: true },
        { update_available: true }
      )
    ).toBe(2);
    expect(
      countAvailableServiceUpdates(
        { update_available: false },
        { update_available: true }
      )
    ).toBe(1);
    expect(countAvailableServiceUpdates(null, null)).toBe(0);
  });
});
