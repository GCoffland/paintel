export interface AptPackageCatalogEntry {
  package: string;
  version: string;
  architecture: string;
  filename: string | null;
}

function charOrder(ch: string | undefined): number {
  if (ch === '~') return -1;
  if (ch === undefined || ch === '') return 0;
  const code = ch.charCodeAt(0);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
    return code;
  }
  return code + 256;
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function compareDebianPart(a: string, b: string): -1 | 0 | 1 {
  let ia = 0;
  let ib = 0;

  while (ia < a.length || ib < b.length) {
    while ((ia < a.length && !isAsciiDigit(a[ia])) || (ib < b.length && !isAsciiDigit(b[ib]))) {
      const ca = ia < a.length && !isAsciiDigit(a[ia]) ? a[ia] : undefined;
      const cb = ib < b.length && !isAsciiDigit(b[ib]) ? b[ib] : undefined;
      const oa = charOrder(ca);
      const ob = charOrder(cb);
      if (oa !== ob) return oa < ob ? -1 : 1;
      if (ca !== undefined) ia += 1;
      if (cb !== undefined) ib += 1;
    }

    let sa = ia;
    while (ia < a.length && isAsciiDigit(a[ia])) ia += 1;
    let sb = ib;
    while (ib < b.length && isAsciiDigit(b[ib])) ib += 1;

    const numA = a.slice(sa, ia).replace(/^0+/, '') || '0';
    const numB = b.slice(sb, ib).replace(/^0+/, '') || '0';

    if (numA.length !== numB.length) {
      return numA.length < numB.length ? -1 : 1;
    }
    if (numA !== numB) {
      return numA < numB ? -1 : 1;
    }
  }

  return 0;
}

export function splitDebianVersion(raw: string): {
  epoch: number;
  upstream: string;
  revision: string;
} {
  let rest = raw.trim().replace(/^v/i, '');
  let epoch = 0;
  const colonIdx = rest.indexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(rest.slice(0, colonIdx))) {
    epoch = Number.parseInt(rest.slice(0, colonIdx), 10);
    rest = rest.slice(colonIdx + 1);
  }
  const dashIdx = rest.lastIndexOf('-');
  if (dashIdx >= 0) {
    return {
      epoch,
      upstream: rest.slice(0, dashIdx),
      revision: rest.slice(dashIdx + 1) || '0',
    };
  }
  return {
    epoch,
    upstream: rest,
    revision: '0',
  };
}

/**
 * Exact Debian Policy §5.6.12 version comparison (`dpkg --compare-versions`).
 */
export function compareDebianVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = splitDebianVersion(a);
  const pb = splitDebianVersion(b);
  if (pa.epoch !== pb.epoch) {
    return pa.epoch < pb.epoch ? -1 : 1;
  }
  const upCmp = compareDebianPart(pa.upstream, pb.upstream);
  if (upCmp !== 0) return upCmp;
  return compareDebianPart(pa.revision, pb.revision);
}

export function isPackageUpdateAvailable(input: {
  currentVersion: string | null | undefined;
  latestVersion: string | null | undefined;
  debManaged: boolean;
}): boolean {
  const cur = (input.currentVersion ?? '').trim();
  const lat = (input.latestVersion ?? '').trim();
  if (!cur || !lat) return false;
  if (input.debManaged) {
    return compareDebianVersions(cur, lat) < 0;
  }
  const curSplit = splitDebianVersion(cur);
  const latSplit = splitDebianVersion(lat);
  if (curSplit.epoch !== latSplit.epoch) {
    return curSplit.epoch < latSplit.epoch;
  }
  return compareDebianPart(curSplit.upstream, latSplit.upstream) < 0;
}

export function parseAptPackagesCatalog(
  packagesText: string,
  targetArch = 'amd64'
): Record<string, AptPackageCatalogEntry> {
  const out: Record<string, AptPackageCatalogEntry> = {};
  const stanzas = packagesText.replace(/\r\n/g, '\n').split(/\n\s*\n/);

  for (const stanza of stanzas) {
    if (!stanza.trim()) continue;
    let pkg = '';
    let ver = '';
    let arch = '';
    let filename: string | null = null;

    for (const line of stanza.split('\n')) {
      if (!line || line.startsWith(' ') || line.startsWith('\t')) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (key === 'package') pkg = val;
      else if (key === 'version') ver = val;
      else if (key === 'architecture') arch = val;
      else if (key === 'filename') filename = val || null;
    }

    if (!pkg || !ver) continue;
    if (arch && arch !== 'all' && arch !== targetArch) continue;

    const existing = out[pkg];
    if (!existing || compareDebianVersions(existing.version, ver) < 0) {
      out[pkg] = {
        package: pkg,
        version: ver,
        architecture: arch || targetArch,
        filename,
      };
    }
  }

  return out;
}

export function extractAptRepoUrlFromSourcesText(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (/^URIs\s*:/i.test(line)) {
      const val = line.replace(/^URIs\s*:\s*/i, '').split(/\s+/)[0]?.trim();
      if (val && /^https?:\/\//i.test(val)) {
        return val.replace(/\/+$/, '') + '/';
      }
    }

    if (/^deb(\s|$)/i.test(line)) {
      const withoutOpts = line.replace(/\[[^\]]*\]/g, ' ');
      const match = withoutOpts.match(/https?:\/\/[^\s]+/i);
      if (match?.[0]) {
        return match[0].replace(/\/+$/, '') + '/';
      }
    }
  }
  return null;
}
