import {
  DEFAULT_POLL_INTERVAL_MINS,
  readSystemSettingJson,
  writeSystemSettingJson,
  type DbPoolLike,
} from '../pool.js';

export class SettingsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async getDefaultPollIntervalMins(): Promise<number> {
    const raw = await readSystemSettingJson<unknown>(
      this.pool,
      'default_poll_interval_mins',
      DEFAULT_POLL_INTERVAL_MINS
    );
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.round(n) : DEFAULT_POLL_INTERVAL_MINS;
  }

  async setDefaultPollIntervalMins(mins: number): Promise<void> {
    await writeSystemSettingJson(this.pool, 'default_poll_interval_mins', mins);
  }
}
