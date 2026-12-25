import { describe, expect, it } from 'vitest';
import {
  compareDebianVersions,
  extractAptRepoUrlFromSourcesText,
  isPackageUpdateAvailable,
  parseAptPackagesCatalog,
} from '../src/debian-version.js';

describe('Debian Policy §5.6.12 version comparison & APT Packages parser', () => {
  it('compares multi-digit versions, revisions, epochs, and tilde pre-releases accurately', () => {
    expect(compareDebianVersions('0.1.5-1', '0.1.6-1')).toBe(-1);
    expect(compareDebianVersions('0.1.6-1', '0.1.6-1')).toBe(0);
    expect(compareDebianVersions('0.1.6-1', '0.1.6-2')).toBe(-1);
    expect(compareDebianVersions('0.1.9-1', '0.1.10-1')).toBe(-1);
    expect(compareDebianVersions('0.1.10-1', '0.1.9-1')).toBe(1);

    // Tilde sorts before end-of-part
    expect(compareDebianVersions('0.1.7~rc1-1', '0.1.7-1')).toBe(-1);
    expect(compareDebianVersions('0.1.7~rc1-1', '0.1.7~rc2-1')).toBe(-1);

    // Epochs & implicit 0 epoch/revision
    expect(compareDebianVersions('0.1.6-1', '0:0.1.6-1')).toBe(0);
    expect(compareDebianVersions('0.1.9-1', '1:0.1.0-1')).toBe(-1);
    expect(compareDebianVersions('0.1.6', '0.1.6-0')).toBe(0);
    expect(compareDebianVersions('0.1.6', '0.1.6-1')).toBe(-1);
  });

  it('parses multiversion flat APT Packages index and picks highest version per package for target arch', () => {
    const samplePackages = [
      'Package: paintel-api',
      'Version: 0.1.5-1',
      'Architecture: amd64',
      'Filename: ./paintel-api_0.1.5-1_amd64.deb',
      '',
      'Package: paintel-api',
      'Version: 0.1.6-1',
      'Architecture: amd64',
      'Filename: ./paintel-api_0.1.6-1_amd64.deb',
      '',
      'Package: paintel-api',
      'Version: 0.1.99-1',
      'Architecture: arm64',
      'Filename: ./paintel-api_0.1.99-1_arm64.deb',
      '',
      'Package: paintel-web',
      'Version: 0.1.8-1',
      'Architecture: amd64',
      'Filename: ./paintel-web_0.1.8-1_amd64.deb',
      '',
      'Package: paintel-web',
      'Version: 0.1.7-1',
      'Architecture: amd64',
      'Filename: ./paintel-web_0.1.7-1_amd64.deb',
      '',
    ].join('\n');

    const catalog = parseAptPackagesCatalog(samplePackages, 'amd64');
    expect(catalog['paintel-api']?.version).toBe('0.1.6-1');
    expect(catalog['paintel-api']?.filename).toBe('./paintel-api_0.1.6-1_amd64.deb');
    expect(catalog['paintel-web']?.version).toBe('0.1.8-1');
  });

  it('evaluates update availability for both dpkg-managed and dev package.json versions', () => {
    expect(
      isPackageUpdateAvailable({
        currentVersion: '0.1.6-1',
        latestVersion: '0.1.7-1',
        debManaged: true,
      })
    ).toBe(true);
    expect(
      isPackageUpdateAvailable({
        currentVersion: '0.1.6-1',
        latestVersion: '0.1.6-2',
        debManaged: true,
      })
    ).toBe(true);
    expect(
      isPackageUpdateAvailable({
        currentVersion: '0.1.7-1',
        latestVersion: '0.1.7-1',
        debManaged: true,
      })
    ).toBe(false);

    // Non-deb dev mode compares upstream version without false-triggering on -1 revision
    expect(
      isPackageUpdateAvailable({
        currentVersion: '0.1.7',
        latestVersion: '0.1.7-1',
        debManaged: false,
      })
    ).toBe(false);
    expect(
      isPackageUpdateAvailable({
        currentVersion: '0.1.6',
        latestVersion: '0.1.7-1',
        debManaged: false,
      })
    ).toBe(true);
  });

  it('extracts base APT repository URL from one-line .list and DEB822 .sources files', () => {
    const oneLine = [
      '# Commented out repo https://old.example.org/apt/',
      'deb [arch=amd64 signed-by=/etc/apt/keyrings/paintel.gpg] https://gcoffland.github.io/paintel/ ./',
    ].join('\n');
    expect(extractAptRepoUrlFromSourcesText(oneLine)).toBe(
      'https://gcoffland.github.io/paintel/'
    );

    const deb822 = [
      'Types: deb',
      'URIs: https://apt.example.org/paintel',
      'Suites: ./',
    ].join('\n');
    expect(extractAptRepoUrlFromSourcesText(deb822)).toBe('https://apt.example.org/paintel/');
  });
});
