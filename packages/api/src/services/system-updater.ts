import { execFile } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { resolve } from 'node:path';
import {
  extractAptRepoUrlFromSourcesText,
  isPackageUpdateAvailable,
  parseAptPackagesCatalog,
} from '@paintel/shared';

export type UpdateOperationState = 'idle' | 'running' | 'succeeded' | 'failed';

export interface LastUpdateOperation {
  package_name: string;
  state: UpdateOperationState;
  from_version: string | null;
  to_version: string | null;
  installed_version: string | null;
  started_at: string | null;
  finished_at: string | null;
  message: string | null;
  log_tail: string | null;
}

export interface PackageUpdateInfo {
  package_name: string;
  current_version: string;
  target_version: string | null;
  update_available: boolean;
  deb_managed: boolean;
  updater_ready: boolean;
  last_operation: LastUpdateOperation | null;
}

export interface SystemUpdatesSnapshot {
  apt_repo_url: string;
  checked_at: string;
  check_error: string | null;
  backend: PackageUpdateInfo;
  catalog: {
    paintel_api: string | null;
    paintel_web: string | null;
  };
}

export interface ApplyUpdateAck {
  accepted: boolean;
  package_name: string;
  from_version: string;
  to_version: string | null;
  message: string;
}

export interface InstalledDebProbe {
  version: string;
  debManaged: boolean;
}

export interface SystemUpdaterOptions {
  fallbackVersion?: string;
  aptRepoUrl?: string;
  stateDir?: string;
  systemdRunDir?: string;
  updaterPathUnitFile?: string;
  cacheTtlMs?: number;
  targetArch?: string;
  queryInstalledDebVersion?: () => Promise<InstalledDebProbe>;
  fetchPackagesIndex?: (packagesUrl: string) => Promise<string>;
}

const DEFAULT_APT_REPO_URL = 'https://gcoffland.github.io/paintel/';

function readPackageJsonVersionFallback(): string {
  try {
    const pkgPath = resolve(import.meta.dirname, '../../package.json');
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    if (raw.version) return raw.version;
  } catch {}
  return '0.0.0';
}

export function discoverAptRepoUrl(explicitUrl?: string): string {
  const trimmed = (explicitUrl ?? '').trim();
  if (trimmed) {
    return trimmed.replace(/\/+$/, '') + '/';
  }
  for (const candidate of [
    '/etc/apt/sources.list.d/paintel.list',
    '/etc/apt/sources.list.d/paintel.sources',
  ]) {
    try {
      if (existsSync(candidate)) {
        const parsed = extractAptRepoUrlFromSourcesText(readFileSync(candidate, 'utf8'));
        if (parsed) return parsed;
      }
    } catch {}
  }
  return DEFAULT_APT_REPO_URL;
}

function defaultQueryInstalledDeb(
  pkgName: string,
  fallbackVersion: string
): Promise<InstalledDebProbe> {
  return new Promise((resolveProbe) => {
    execFile(
      'dpkg-query',
      ['-W', '-f=${Version}\\t${db:Status-Abbrev}', pkgName],
      { timeout: 3_000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolveProbe({ version: fallbackVersion, debManaged: false });
          return;
        }
        const [verRaw, statusRaw] = stdout.trim().split('\t');
        const ver = (verRaw ?? '').trim();
        const status = (statusRaw ?? '').trim();
        if (ver && status.startsWith('ii')) {
          resolveProbe({ version: ver, debManaged: true });
        } else {
          resolveProbe({ version: fallbackVersion, debManaged: false });
        }
      }
    );
  });
}

function defaultFetchTextNative(urlStr: string, redirectsLeft = 3): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      rejectText(err);
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      {
        method: 'GET',
        timeout: 8_000,
        headers: {
          'User-Agent': 'paintel-updater/1.0',
          Accept: 'text/plain, */*',
        },
      },
      (res) => {
        const code = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            rejectText(new Error('Too many redirects fetching APT Packages index'));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          defaultFetchTextNative(nextUrl, redirectsLeft - 1).then(resolveText, rejectText);
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          rejectText(new Error(`APT Packages fetch returned HTTP ${code}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 4 * 1024 * 1024) {
            req.destroy(new Error('APT Packages index exceeded 4 MB limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolveText(Buffer.concat(chunks).toString('utf8'));
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Timed out fetching APT Packages index'));
    });
    req.on('error', rejectText);
    req.end();
  });
}

export class SystemUpdaterService {
  private readonly fallbackVersion: string;
  private readonly aptRepoUrl: string;
  private readonly stateDir: string;
  private readonly systemdRunDir: string;
  private readonly updaterPathUnitFile: string;
  private readonly cacheTtlMs: number;
  private readonly targetArch: string;
  private readonly queryInstalledDebVersion: () => Promise<InstalledDebProbe>;
  private readonly fetchPackagesIndex: (packagesUrl: string) => Promise<string>;

  private cachedCatalog: {
    checkedAtMs: number;
    checkedAtIso: string;
    paintelApi: string | null;
    paintelWeb: string | null;
    error: string | null;
  } | null = null;

  constructor(options: SystemUpdaterOptions = {}) {
    this.fallbackVersion = options.fallbackVersion ?? readPackageJsonVersionFallback();
    this.aptRepoUrl = discoverAptRepoUrl(options.aptRepoUrl);
    this.stateDir = options.stateDir ?? '/var/lib/paintel';
    this.systemdRunDir = options.systemdRunDir ?? '/run/systemd/system';
    this.updaterPathUnitFile =
      options.updaterPathUnitFile ?? '/usr/lib/systemd/system/paintel-api-updater.path';
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.targetArch = options.targetArch ?? 'amd64';
    this.queryInstalledDebVersion =
      options.queryInstalledDebVersion ??
      (() => defaultQueryInstalledDeb('paintel-api', this.fallbackVersion));
    this.fetchPackagesIndex = options.fetchPackagesIndex ?? defaultFetchTextNative;
  }

  private isUpdaterReady(debManaged: boolean): boolean {
    if (!debManaged) return false;
    try {
      if (!existsSync(this.systemdRunDir)) return false;
      if (!existsSync(this.updaterPathUnitFile)) return false;
      if (!existsSync(this.stateDir)) return false;
      accessSync(this.stateDir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private readLastOperation(currentVersion: string): LastUpdateOperation | null {
    const statusPath = resolve(this.stateDir, 'status-update-api.json');
    try {
      if (!existsSync(statusPath)) return null;
      const parsed = JSON.parse(readFileSync(statusPath, 'utf8')) as Partial<LastUpdateOperation>;
      const state: UpdateOperationState =
        parsed.state === 'running' ||
        parsed.state === 'succeeded' ||
        parsed.state === 'failed'
          ? parsed.state
          : 'idle';

      const op: LastUpdateOperation = {
        package_name: 'paintel-api',
        state,
        from_version: parsed.from_version ?? null,
        to_version: parsed.to_version ?? null,
        installed_version: parsed.installed_version ?? null,
        started_at: parsed.started_at ?? null,
        finished_at: parsed.finished_at ?? null,
        message: parsed.message ?? null,
        log_tail: parsed.log_tail ?? null,
      };

      if (op.state === 'running' && op.started_at) {
        const elapsedMs = Date.now() - Date.parse(op.started_at);
        if (Number.isFinite(elapsedMs) && elapsedMs > 10 * 60_000) {
          return {
            ...op,
            state:
              op.to_version && currentVersion === op.to_version ? 'succeeded' : 'failed',
            finished_at: new Date().toISOString(),
            message:
              op.to_version && currentVersion === op.to_version
                ? `Upgraded paintel-api to ${currentVersion}.`
                : 'Previous update check exceeded 10-minute timeout.',
          };
        }
      }
      return op;
    } catch {
      return null;
    }
  }

  private async loadCatalog(refresh: boolean): Promise<{
    checkedAtIso: string;
    paintelApi: string | null;
    paintelWeb: string | null;
    error: string | null;
  }> {
    const nowMs = Date.now();
    if (!refresh && this.cachedCatalog && nowMs - this.cachedCatalog.checkedAtMs < this.cacheTtlMs) {
      return {
        checkedAtIso: this.cachedCatalog.checkedAtIso,
        paintelApi: this.cachedCatalog.paintelApi,
        paintelWeb: this.cachedCatalog.paintelWeb,
        error: this.cachedCatalog.error,
      };
    }

    const checkedAtIso = new Date(nowMs).toISOString();
    const packagesUrl = `${this.aptRepoUrl}Packages`;
    try {
      const rawText = await this.fetchPackagesIndex(packagesUrl);
      const parsed = parseAptPackagesCatalog(rawText, this.targetArch);
      const next = {
        checkedAtMs: nowMs,
        checkedAtIso,
        paintelApi: parsed['paintel-api']?.version ?? null,
        paintelWeb: parsed['paintel-web']?.version ?? null,
        error: null,
      };
      this.cachedCatalog = next;
      return next;
    } catch (err) {
      const errMsg = (err as Error).message;
      const fallback = {
        checkedAtMs: nowMs,
        checkedAtIso,
        paintelApi: this.cachedCatalog?.paintelApi ?? null,
        paintelWeb: this.cachedCatalog?.paintelWeb ?? null,
        error: errMsg,
      };
      this.cachedCatalog = fallback;
      return fallback;
    }
  }

  async getStatus(opts: { refresh?: boolean } = {}): Promise<SystemUpdatesSnapshot> {
    const [installed, catalog] = await Promise.all([
      this.queryInstalledDebVersion(),
      this.loadCatalog(Boolean(opts.refresh)),
    ]);

    const updaterReady = this.isUpdaterReady(installed.debManaged);
    const updateAvailable = isPackageUpdateAvailable({
      currentVersion: installed.version,
      latestVersion: catalog.paintelApi,
      debManaged: installed.debManaged,
    });

    return {
      apt_repo_url: this.aptRepoUrl,
      checked_at: catalog.checkedAtIso,
      check_error: catalog.error,
      backend: {
        package_name: 'paintel-api',
        current_version: installed.version,
        target_version: catalog.paintelApi,
        update_available: updateAvailable,
        deb_managed: installed.debManaged,
        updater_ready: updaterReady,
        last_operation: this.readLastOperation(installed.version),
      },
      catalog: {
        paintel_api: catalog.paintelApi,
        paintel_web: catalog.paintelWeb,
      },
    };
  }

  async triggerUpdate(): Promise<ApplyUpdateAck> {
    const snapshot = await this.getStatus({ refresh: true });
    const b = snapshot.backend;
    if (!b.deb_managed || !b.updater_ready) {
      const err = new Error(
        'Self-update requires a Debian package installation with systemd paintel-api-updater.path active.'
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }
    if (b.last_operation?.state === 'running') {
      return {
        accepted: true,
        package_name: 'paintel-api',
        from_version: b.current_version,
        to_version: b.target_version,
        message: 'Backend update is already in progress.',
      };
    }

    mkdirSync(this.stateDir, { recursive: true });
    const nowIso = new Date().toISOString();

    const initialStatus: LastUpdateOperation = {
      package_name: 'paintel-api',
      state: 'running',
      from_version: b.current_version,
      to_version: b.target_version,
      installed_version: b.current_version,
      started_at: nowIso,
      finished_at: null,
      message: `Starting APT upgrade for paintel-api (${b.current_version} -> ${b.target_version ?? 'latest'})...`,
      log_tail: null,
    };

    const statusTmp = resolve(this.stateDir, 'status-update-api.json.tmp');
    const statusFinal = resolve(this.stateDir, 'status-update-api.json');
    writeFileSync(statusTmp, JSON.stringify(initialStatus, null, 2) + '\n', { mode: 0o644 });
    renameSync(statusTmp, statusFinal);

    const triggerTmp = resolve(this.stateDir, '.trigger-update-api.json.tmp');
    const triggerFinal = resolve(this.stateDir, 'trigger-update-api.json');
    writeFileSync(
      triggerTmp,
      JSON.stringify(
        {
          requested_at: nowIso,
          package_name: 'paintel-api',
          from_version: b.current_version,
          to_version: b.target_version,
        },
        null,
        2
      ) + '\n',
      { mode: 0o644 }
    );
    renameSync(triggerTmp, triggerFinal);

    return {
      accepted: true,
      package_name: 'paintel-api',
      from_version: b.current_version,
      to_version: b.target_version,
      message: `Triggered systemd APT upgrade for paintel-api (${b.current_version} -> ${b.target_version ?? 'latest'}).`,
    };
  }
}
