import {
  PatchSystemSettingsBodySchema,
  SystemSettingsSchema,
} from '../schemas/openapi.js';
import type { RouteContext } from './utils.js';

export function registerSettingsRoutes(ctx: RouteContext): void {
  const { app, repos, pipeline } = ctx;

  app.get(
    '/api/settings',
    {
      schema: {
        tags: ['system'],
        summary: 'Read global paintel system settings (default_poll_interval_mins)',
        response: { 200: SystemSettingsSchema },
      },
    },
    async () => {
      const defaultPoll = await pipeline.getGlobalDefaultPollIntervalMins();
      return {
        default_poll_interval_mins: defaultPoll,
      };
    }
  );

  app.patch(
    '/api/settings',
    {
      schema: {
        tags: ['system'],
        summary: 'Update global paintel system settings (default_poll_interval_mins)',
        body: PatchSystemSettingsBodySchema,
        response: { 200: SystemSettingsSchema },
      },
    },
    async (req) => {
      if (req.body.default_poll_interval_mins !== undefined) {
        await repos.settings.setDefaultPollIntervalMins(req.body.default_poll_interval_mins);
      }
      const defaultPoll = await pipeline.getGlobalDefaultPollIntervalMins();
      return {
        default_poll_interval_mins: defaultPoll,
      };
    }
  );
}
