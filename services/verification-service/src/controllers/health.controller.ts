import type { RequestHandler } from 'express';
import { checkHealth, type DependencyChecks } from '../services/health.service.js';

export function healthController(checks: DependencyChecks): RequestHandler {
  return async (_request, response) => {
    const { ok, dependencies } = await checkHealth(checks);
    response.status(ok ? 200 : 503).json({
      service: 'verification-service',
      status: ok ? 'ok' : 'unavailable',
      dependencies,
    });
  };
}
