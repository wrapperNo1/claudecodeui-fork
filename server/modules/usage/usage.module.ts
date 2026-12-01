import os from 'node:os';
import path from 'node:path';

import type { Router } from 'express';

import { createUsageRouter } from './usage.routes.js';
import { createWeeklyUsageService } from './usage.service.js';

/** Builds the authenticated router that serves the weekly Claude usage snapshot. */
export function createUsageModule(): Router {
  return createUsageRouter(createWeeklyUsageService(path.join(os.homedir(), '.claude')));
}
