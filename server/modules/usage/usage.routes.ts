import express from 'express';

import type { createWeeklyUsageService } from './usage.service.js';

/** Creates the thin usage router; the snapshot is computed entirely by the service. */
export function createUsageRouter(
  usageService: ReturnType<typeof createWeeklyUsageService>,
): express.Router {
  const router = express.Router();

  router.get('/weekly', async (_request, response, next) => {
    try {
      response.json(await usageService.getSnapshot());
    } catch (error) {
      next(error);
    }
  });

  return router;
}
