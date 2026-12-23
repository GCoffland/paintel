import { Cron } from 'croner';
import type { PipelineEngine } from './pipeline.js';

export class WorkerScheduler {
  private readonly jobs: Cron[] = [];

  constructor(private readonly pipeline: PipelineEngine) {}

  start(): void {
    if (this.jobs.length > 0) return;

    // 1. Poll due scrape & iCal sources every 5 minutes
    this.jobs.push(
      new Cron('*/5 * * * *', { protect: true }, async () => {
        await this.pipeline.pollAllDueSources(false);
      })
    );

    // 2. Hourly Miniflux unread reconciler & NULL-embedding self-healer
    this.jobs.push(
      new Cron('5 * * * *', { protect: true }, async () => {
        await this.pipeline.reconcileMinifluxAndSelfHeal();
      })
    );

    // 3. Nightly 3:30 AM Garbage Collection (local wall-clock)
    this.jobs.push(
      new Cron(
        '30 3 * * *',
        { timezone: 'America/Los_Angeles', protect: true },
        async () => {
          await this.pipeline.runNightlyGc();
        }
      )
    );

    // 4. Weekly Autonomous Source Scout (Sundays 4:15 AM America/Los_Angeles)
    this.jobs.push(
      new Cron(
        '15 4 * * 0',
        { timezone: 'America/Los_Angeles', protect: true },
        async () => {
          await this.pipeline.runAutonomousScout();
        }
      )
    );
  }

  stop(): void {
    for (const job of this.jobs) {
      job.stop();
    }
    this.jobs.length = 0;
  }
}
