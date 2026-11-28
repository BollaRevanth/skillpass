import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 4004);
const app = createApp(process.env.MOCK_WEBHOOK_SECRET ?? '');
const server = app.listen(port, '0.0.0.0', () => console.log('mock-providers listening on ' + port));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 5000).unref();
    server.close();
  });
}
