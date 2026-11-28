import { createApp } from './app.js';
import { log } from './http/logging.js';
import { brokerRepository } from './repositories/broker.repository.js';
import { createDatabaseRepository } from './repositories/database.repository.js';
import { outboxRepository } from './repositories/outbox.repository.js';
import { usersRepository } from './repositories/users.repository.js';
import { workflowRoutes } from './routes/workflow.routes.js';
import { authService } from './services/auth.service.js';
import { batchesService } from './services/batches.service.js';
import { certificatesService } from './services/certificates.service.js';
import { coursesService } from './services/courses.service.js';
import { delegationsService } from './services/delegations.service.js';
import { eventsService } from './services/events.service.js';
import { runWorker } from './services/worker.js';

function positiveInteger(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(name + ' must be a positive 32-bit integer');
  }
  return value;
}

const brokerUrl = process.env.RABBITMQ_URL;
if (!brokerUrl) throw new Error('RABBITMQ_URL is required');
const database = createDatabaseRepository();
const { prisma } = database;
const auth = authService(usersRepository(prisma), process.env.JWT_SECRET ?? '');
const batches = batchesService(prisma, positiveInteger('WORKFLOW_SLA_MS', 300_000));
const events = eventsService(prisma);
const broker = brokerRepository(brokerUrl, positiveInteger('RABBITMQ_RETRY_DELAY_MS', 5000), events.project, events.broadcast);
const outbox = outboxRepository(prisma);
const origins = new Set((process.env.WORKFLOW_CLIENT_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173').split(',').map(origin => origin.trim()));
const routes = workflowRoutes(auth, {
  courses: coursesService(prisma), batches, certificates: certificatesService(prisma), delegations: delegationsService(prisma),
}, events);
const app = createApp({ postgres: database.check, rabbitmq: broker.check }, routes, origins);

const stopOutbox = runWorker('outbox', positiveInteger('WORKFLOW_OUTBOX_POLL_MS', 500), async () => {
  await broker.check();
  for (let index = 0; index < 25; index++) {
    const published = await outbox.relayOne(broker.publish);
    if (!published) break;
    log('info', 'outbox.published', published);
  }
});
const stopSla = runWorker('sla', positiveInteger('WORKFLOW_SLA_POLL_MS', 15_000), batches.checkSla);

const port = positiveInteger('PORT', 4001);
const server = app.listen(port, '0.0.0.0', () => log('info', 'server.listening', { port }));
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 8000).unref();
    events.close();
    server.close();
    const workers = [stopOutbox(), stopSla()];
    void broker.close().then(() => Promise.all(workers)).then(database.close).catch(error => {
      log('error', 'server.shutdown_failed', { message: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    });
  });
}
