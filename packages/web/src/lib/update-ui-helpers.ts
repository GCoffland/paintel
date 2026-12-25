export interface VersionInfoSummary {
  current_version: string;
  target_version: string | null;
  update_available: boolean;
}

export function formatUpdateButtonLabel(
  roleLabel: 'Backend' | 'Frontend',
  info: VersionInfoSummary | null | undefined,
  isApplying: boolean
): string {
  if (!info) {
    return isApplying ? `Updating ${roleLabel}…` : `Check ${roleLabel} Version`;
  }
  const cur = info.current_version;
  const tgt = info.target_version;
  if (isApplying) {
    return tgt
      ? `Updating ${roleLabel} (${cur} → ${tgt})…`
      : `Updating ${roleLabel} (${cur})…`;
  }
  if (info.update_available && tgt) {
    return `⬆ Update ${roleLabel} (${cur} → ${tgt})`;
  }
  return `✓ ${roleLabel} Up to Date (${cur})`;
}

export function formatVersionTransitionText(
  info: VersionInfoSummary | null | undefined
): string {
  if (!info) return 'Checking…';
  if (info.update_available && info.target_version) {
    return `${info.current_version} → ${info.target_version}`;
  }
  if (info.target_version) {
    return `${info.current_version} (latest: ${info.target_version})`;
  }
  return `${info.current_version} (latest: unknown)`;
}

export function countAvailableServiceUpdates(
  backend: { update_available?: boolean } | null | undefined,
  frontend: { update_available?: boolean } | null | undefined
): number {
  let count = 0;
  if (backend?.update_available) count += 1;
  if (frontend?.update_available) count += 1;
  return count;
}
