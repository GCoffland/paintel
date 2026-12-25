import { Cron } from 'croner';
import type { PipelineEngine } from './pipeline.js';

export class WorkerScheduler {
  private readonly jobs: Cron[] = [];

  constructor(private readonly pipeline: PipelineEngine) {}

  public async runScheduledPollTick(): Promise<void> {
    if (this.pipeline.ollamaPause?.isPaused()) return;
    await this.pipeline.pollAllDueSources(false);
  }

  public async runScheduledScoutTick(): Promise<void> {
    if (this.pipeline.ollamaPause?.isPaused()) return;
    await this.pipeline.runAutonomousScout();
  }

  start(): void {
    if (this.jobs.length > 0) return;

    // 1. Check due scrape & iCal sources every 60 seconds (supports 1-minute per-source overrides; skipped while Ollama is paused)
    this.jobs.push(
      new Cron('* * * * *', { protect: true }, async () => {
        await this.runScheduledPollTick();
      })
    );

    // 2. Hourly Miniflux unread reconciler & NULL-embedding self-healer
    this.jobs.push(
      new Cron('5 * * * *', { protect: true }, async () => {
        if (this.pipeline.ollamaPause?.isPaused()) return;
        await this.pipeline.reconcileMinifluxAndSelfHeal();
      })
    );

    // 3. Nightly 3:30 AM Garbage Collection (local wall-clock; non-Ollama SQL maintenance)
    this.jobs.push(
      new Cron(
        '30 3 * * *',
        { timezone: 'America/Los_Angeles', protect: true },
        async () => {
          await this.pipeline.runNightlyGc();
        }
      )
    );

    // 4. Weekly Autonomous Source Scout (Sundays 4:15 AM America/Los_Angeles; skipped while Ollama is paused)
    this.jobs.push(
      new Cron(
        '15 4 * * 0',
        { timezone: 'America/Los_Angeles', protect: true },
        async () => {
          await this.runScheduledScoutTick();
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
