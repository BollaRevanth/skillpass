import express, { type ErrorRequestHandler } from 'express';
import { jobTransport, poll, positiveEnv, requiredEnv, type OutboxMessage } from '@skillpass/shared';
import { createDatabaseRepository } from './repositories/database.repository.js';
import { relayOutbox } from './repositories/outbox.repository.js';
import { certificateRoutes } from './routes/certificates.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { deliveryQueue, generateQueue, issuanceService } from './services/issuance.service.js';
import { pdfService } from './services/pdf.service.js';

const database = createDatabaseRepository();
const directory = process.env.CERT_DIRECTORY ?? '/data/certs';
const publicUrl = process.env.PUBLIC_VERIFICATION_URL ?? 'http://localhost:5173';
const delay = positiveEnv('DELIVERY_BACKOFF_MS', 1000);
const publish = (row: OutboxMessage): Promise<void> => broker.publish(row);
const service = issuanceService(database.prisma, pdfService(directory, publicUrl),
  process.env.MOCK_PROVIDER_URL ?? 'http://mock-providers:4004', positiveEnv('DELIVERY_TIMEOUT_MS', 1000), publish);
const broker = jobTransport(requiredEnv('RABBITMQ_URL'), positiveEnv('RABBITMQ_RETRY_DELAY_MS', 5000), [
  {
    subscription: { name: 'issuance', routingKey: 'batch.approved', additionalRoutingKeys: ['certificate.revoked', 'certificate.correction_approved'] },
    prefetch: 10, handle: service.processWorkflow,
  },
  { subscription: { name: generateQueue, routingKey: generateQueue, queueName: generateQueue }, prefetch: 4, handle: service.generate },
  {
    subscription: { name: deliveryQueue, routingKey: deliveryQueue, queueName: deliveryQueue },
    prefetch: 4, handle: service.deliver, backoffMs: [delay, delay * 2, delay * 4],
  },
]);

const app = express();
app.disable('x-powered-by');
app.use(healthRoutes({ postgres: database.check, rabbitmq: broker.check }));
app.use(certificateRoutes(service, requiredEnv('JWT_SECRET'), directory));
const errors: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
    response.status(404).json({ code: 'PDF_NOT_FOUND' });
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

const port = positiveEnv('PORT', 4002);
const server = app.listen(port, '0.0.0.0', () => console.log('issuance-service listening on ' + port));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 10000).unref();
    server.close();
    const stopped = stopRelay();
    void broker.close().then(() => stopped).then(database.close).catch(console.error);
  });
}
