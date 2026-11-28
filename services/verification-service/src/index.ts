import express, { type ErrorRequestHandler } from 'express';
import { jobTransport, poll, positiveEnv, requiredEnv } from '@skillpass/shared';
import { createDatabaseRepository } from './repositories/database.repository.js';
import { relayOutbox } from './repositories/outbox.repository.js';
import { createRedisRepository } from './repositories/redis.repository.js';
import { healthRoutes } from './routes/health.routes.js';
import { verificationRoutes } from './routes/verification.routes.js';
import { webhookQueue } from './services/events.js';
import { verificationService } from './services/verification.service.js';
import { webhookService, webhookTiers } from './services/webhook.service.js';

const database = createDatabaseRepository();
const redis = createRedisRepository(requiredEnv('REDIS_URL'));
redis.start();
const verification = verificationService(database.prisma, redis);
const delay = positiveEnv('WEBHOOK_BACKOFF_MS', 1000);
const broker = jobTransport(requiredEnv('RABBITMQ_URL'), positiveEnv('RABBITMQ_RETRY_DELAY_MS', 5000), [
  { subscription: { name: 'verification', routingKey: 'certificate.#' }, prefetch: 1, handle: verification.consume },
  {
    subscription: { name: webhookQueue, routingKey: webhookQueue, queueName: webhookQueue },
    prefetch: 4, handle: webhookService(database.prisma, positiveEnv('WEBHOOK_TIMEOUT_MS', 1500)),
    backoffMs: Array.from({ length: webhookTiers }, (_, index) => Math.min(60000, delay * 2 ** index)),
  },
]);

const app = express();
app.disable('x-powered-by');
app.use(healthRoutes({ postgres: database.check, rabbitmq: broker.check, redis: redis.check }));
app.use(verificationRoutes(verification, requiredEnv('VERIFICATION_INTERNAL_KEY')));
const errors: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error && typeof error === 'object' && 'status' in error && (error.status === 400 || error.status === 413)) {
    response.status(error.status).json({ code: 'INVALID_REQUEST' });
    return;
  }
  console.error(error);
  response.status(500).json({ code: 'INTERNAL_ERROR' });
};
app.use(errors);
const stopRelay = poll(async () => {
  await broker.check();
  await relayOutbox(database.prisma, broker.publish);
}, 200);

const port = positiveEnv('PORT', 4003);
const server = app.listen(port, '0.0.0.0', () => console.log('verification-service listening on ' + port));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 10000).unref();
    server.close();
    const stopped = stopRelay();
    void broker.close().then(() => stopped).then(() => {
      redis.close();
      return database.close();
    }).catch(console.error);
  });
}
