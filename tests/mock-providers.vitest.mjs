import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { onTestFinished, test } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createEvent, signHmacSha256 } = require('@skillpass/shared');
const { createApp } = require('../services/mock-providers/dist/app.js');

const secret = 'phase-one-test-secret';

test('event envelopes preserve valid correlation IDs and generate missing IDs', () => {
  const event = createEvent('workflow-service', 'batch.approved', { batchId: 'batch' }, 'request:123');
  assert.equal(event.correlationId, 'request:123');
  assert.equal(event.version, 1);
  assert.match(event.eventId, /^[0-9a-f-]{36}$/);
  assert.match(createEvent('workflow-service', 'batch.approved', {}).correlationId, /^[0-9a-f-]{36}$/);
});

test('mock providers accept messages and exercise deterministic failure modes', async () => {
  const server = createApp(secret).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => new Promise(resolve => server.close(() => resolve())));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const message = { to: '+15550100001', message: 'Your certificate is ready' };

  const whatsapp = await post('/whatsapp/send', message, { 'X-Correlation-Id': 'test-request' });
  assert.equal(whatsapp.status, 202);
  assert.equal(whatsapp.headers.get('x-correlation-id'), 'test-request');
  assert.equal((await whatsapp.json()).accepted, true);
  assert.equal((await post('/sms/send', {})).status, 400);

  const webhook = '{ "eventType": "certificate.issued", "certNumber": "SK-1" }';
  const headers = { 'X-SkillPass-Signature': 'sha256=' + signHmacSha256(webhook, secret) };
  assert.equal((await post('/webhook/receive', webhook, headers)).status, 202);
  assert.equal((await post('/webhook/receive', webhook.trim() + '\n', headers)).status, 401);
  assert.equal((await post('/webhook/receive', webhook)).status, 401);

  assert.equal((await post('/admin/config', { sms: { mode: 'failure' }, webhook: { mode: 'invalid' } })).status, 400);
  assert.equal((await post('/sms/send', message)).status, 202);
  assert.equal((await post('/admin/config', {
    sms: { mode: 'failure' },
    whatsapp: { mode: 'timeout', timeoutMs: 100 },
    webhook: { mode: 'offline' },
  })).status, 200);
  assert.equal((await post('/sms/send', message)).status, 503);
  await assert.rejects(post('/webhook/receive', webhook, headers));

  const timed = post('/whatsapp/send', message);
  let logged = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const { logs } = await (await fetch(base + '/admin/logs')).json();
    logged = logs.some(log => log.outcome === 'timeout');
    if (logged) break;
    await setTimeout(10);
  }
  assert.ok(logged);
  assert.equal((await timed).status, 504);

  assert.equal((await post('/admin/config', { sms: { mode: 'healthy', failureRate: 1 } })).status, 200);
  assert.equal((await post('/sms/send', message)).status, 503);
  const { logs } = await (await fetch(base + '/admin/logs')).json();
  assert.deepEqual(logs.map(log => log.outcome), [
    'accepted', 'invalid_payload', 'accepted', 'invalid_signature', 'invalid_signature',
    'accepted', 'failure', 'offline', 'timeout', 'failure',
  ]);
  assert.deepEqual(logs[0].payload, message);
  assert.equal(logs[0].correlationId, 'test-request');
  assert.equal((await fetch(base + '/health')).status, 200);
});
