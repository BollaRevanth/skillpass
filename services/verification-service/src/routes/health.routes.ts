import { Router } from 'express';
import { healthController } from '../controllers/health.controller.js';
import type { DependencyChecks } from '../services/health.service.js';

export function healthRoutes(checks: DependencyChecks) {
  const router = Router();
  router.get('/health', healthController(checks));
  return router;
}
