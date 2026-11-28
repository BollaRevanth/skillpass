import express from 'express';
import { createBrokerProbe } from '@skillpass/shared';
import { createDatabaseRepository } from './repositories/database.repository.js';
import { createRedisRepository } from './repositories/redis.repository.js';
import { healthRoutes } from './routes/health.routes.js';

const brokerUrl = process.env.RABBITMQ_URL;
if (!brokerUrl) throw new Error('RABBITMQ_URL is required');
const retryDelayMs = Number(process.env.RABBITMQ_RETRY_DELAY_MS ?? 5000);
if (!Number.isInteger(retryDelayMs) || retryDelayMs < 1 || retryDelayMs > 2_147_483_647) {
  throw new RangeError('RABBITMQ_RETRY_DELAY_MS must be a positive 32-bit integer');
}
const broker = createBrokerProbe(brokerUrl, { name: 'verification', routingKey: 'certificate.#' }, retryDelayMs);
const database = createDatabaseRepository();
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL is required');
const redis = createRedisRepository(redisUrl);
redis.start();
void broker.check().catch(error => console.error('RabbitMQ topology startup:', error));

const app = express();
app.disable('x-powered-by');
app.use(healthRoutes({ postgres: database.check, rabbitmq: broker.check, redis: redis.check }));

const port = Number(process.env.PORT ?? 4003);
const server = app.listen(port, '0.0.0.0', () => console.log('verification-service listening on ' + port));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 5000).unref();
    server.close(() => {
      redis.close();
      void Promise.all([database.close(), broker.close()]).catch(error => {
        console.error('Shutdown:', error);
        process.exitCode = 1;
      });
    });
  });
}
