import express, { type ErrorRequestHandler } from 'express';
import { createProviderStateRepository } from './repositories/provider-state.repository.js';
import { mockProviderRoutes } from './routes/mock-provider.routes.js';
import { createMockProviderService } from './services/mock-provider.service.js';

export function createApp(webhookSecret: string) {
  if (!webhookSecret) throw new Error('MOCK_WEBHOOK_SECRET is required');
  const app = express();
  app.disable('x-powered-by');
  app.use(mockProviderRoutes(createMockProviderService(createProviderStateRepository(), webhookSecret)));

  const handleError: ErrorRequestHandler = (error: { status?: number }, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const status = error.status ?? 500;
    if (status >= 500) console.error(error);
    response.status(status).json({ error: status >= 500 ? 'Internal server error' : 'Invalid request body' });
  };
  app.use(handleError);
  return app;
}
