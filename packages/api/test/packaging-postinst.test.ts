import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CHANGE_ME_ACTIVE_ASSIGNMENT_ERE = '^[[:space:]]*[^#[:space:]][^=]*=.*CHANGE_ME';

describe('Debian postinst CHANGE_ME Guard (Ignores # Comment Lines on Upgrade)', () => {
  it('uses active KEY=VALUE ERE in both paintel-api and paintel-web DEBIAN/postinst and passes sh -n', () => {
    for (const pkg of ['paintel-api', 'paintel-web']) {
      const postinstPath = resolve(REPO_ROOT, `packaging/${pkg}/debian/postinst`);
      const postinst = readFileSync(postinstPath, 'utf8');

      expect(postinst).toContain(`grep -Eq '${CHANGE_ME_ACTIVE_ASSIGNMENT_ERE}'`);
      expect(postinst).not.toContain('grep -q "CHANGE_ME"');

      for (const script of ['postinst', 'prerm', 'postrm']) {
        const scriptPath = resolve(REPO_ROOT, `packaging/${pkg}/debian/${script}`);
        const check = spawnSync('sh', ['-n', scriptPath], { encoding: 'utf8' });
        expect(check.status, `${pkg} ${script} sh -n error: ${check.stderr}`).toBe(0);
      }
    }
  });

  it('matches unconfigured .env templates while ignoring # comment lines mentioning CHANGE_ME', () => {
    const runGrep = (envContent: string): number | null => {
      const res = spawnSync('grep', ['-Eq', CHANGE_ME_ACTIVE_ASSIGNMENT_ERE], {
        input: envContent,
        encoding: 'utf8',
      });
      return res.status;
    };

    // 1. Default shipped templates MUST match (exit 0 -> skip first-install daemon start)
    const apiTemplate = readFileSync(
      resolve(REPO_ROOT, 'packaging/paintel-api/paintel-api.env'),
      'utf8'
    );
    const webTemplate = readFileSync(
      resolve(REPO_ROOT, 'packaging/paintel-web/paintel-web.env'),
      'utf8'
    );
    expect(runGrep(apiTemplate)).toBe(0);
    expect(runGrep(webTemplate)).toBe(0);

    // 2. Configured .env retaining header/inline comments mentioning CHANGE_ME MUST NOT match (exit 1 -> restart on apt upgrade)
    const configuredWithComments = [
      '# Replace CHANGE_ME placeholders below before starting paintel-api',
      '  # Example: PAINTEL_API_KEY=CHANGE_ME_32_BYTE_HEX',
      'PAINTEL_API_KEY=8b2f0e9c1d4a7b6c5e3f1a2d4c6b8e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d',
      'DATABASE_URL=postgresql://paintel_user:s3cr3tPass@127.0.0.1:5432/paintel',
    ].join('\n');
    expect(runGrep(configuredWithComments)).toBe(1);

    // 3. Indented active assignment still containing CHANGE_ME MUST match (exit 0)
    const indentedUnconfigured = [
      '# Configured partially',
      '  MINIFLUX_WEBHOOK_SECRET=CHANGE_ME_SECRET',
    ].join('\n');
    expect(runGrep(indentedUnconfigured)).toBe(0);
  });
});
