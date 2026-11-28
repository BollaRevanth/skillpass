import express from 'express';
import { AppError, handleError } from './http/errors.js';
import { correlate } from './http/logging.js';
import { healthRoutes } from './routes/health.routes.js';
import { workflowRoutes } from './routes/workflow.routes.js';

export function createApp(
  checks: Parameters<typeof healthRoutes>[0],
  api: ReturnType<typeof workflowRoutes>,
  allowedOrigins: ReadonlySet<string>,
) {
  const app = express();
  app.disable('x-powered-by');
  app.use(correlate);
  app.use((request, response, next) => {
    const origin = request.get('origin');
    if (origin && allowedOrigins.has(origin)) {
      response.vary('Origin');
      response.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Correlation-Id',
        'Access-Control-Expose-Headers': 'X-Correlation-Id',
      });
      if (request.method === 'OPTIONS') {
        response.sendStatus(204);
        return;
      }
    }
    next();
  });
  app.use(healthRoutes(checks));
  app.use('/api', api);
  app.use((_request, _response, next) => next(new AppError(404, 'ROUTE_NOT_FOUND', 'Route not found')));
  app.use(handleError);
  return app;
}
