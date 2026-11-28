const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout } = require('node:timers/promises');
const { test } = require('node:test');

const workflow = 'http://127.0.0.1:4001';
const issuance = 'http://127.0.0.1:4002';
const verification = 'http://127.0.0.1:4003';
const providers = 'http://127.0.0.1:4004';
const demoKey = process.env.DEMO_PARTNER_API_KEY ?? 'skillpass-demo-partner-key-2026';
const password = process.env.DEMO_PASSWORD ?? 'SkillPass-demo-2026';
const tag = randomUUID().slice(0, 8);
const key = 'partner-test-' + tag;
const partnerId = randomUUID();
const hash = body => createHash('sha256').update(body).digest('hex');

function docker(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8', timeout: 35000 });
}

function query(service, sql, params = []) {
  const stdout = execFileSync('docker', ['compose', 'exec', '-T', service, 'node', '-'], {
    input: 'const input = ' + JSON.stringify({ sql, params }) + ';\n' + `
      const { Client } = require('pg');
      const db = new Client({ connectionString: process.env.DATABASE_URL });
      (async () => {
        await db.connect();
        try { console.log(JSON.stringify((await db.query(input.sql, input.params)).rows)); }
        finally { await db.end(); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, encoding: 'utf8', timeout: 15000,
  });
  return JSON.parse(stdout);
}

function publishExact(service, event) {
  execFileSync('docker', ['compose', 'exec', '-T', service, 'node', '-'], {
    input: 'const event = ' + JSON.stringify(event) + ';\n' + `
      const { connect } = require('amqplib');
      (async () => {
        const connection = await connect(process.env.RABBITMQ_URL);
        try {
          const channel = await connection.createConfirmChannel();
          channel.publish('skillpass.events', event.eventType, Buffer.from(JSON.stringify(event)), { persistent: true });
          await channel.waitForConfirms();
        } finally { await connection.close(); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, encoding: 'utf8', timeout: 15000,
  });
}

async function request(url, method = 'GET', body, headers = {}) {
  return fetch(url, {
    method, signal: AbortSignal.timeout(8000),
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(url, method = 'GET', body, headers, expected = 200) {
  const response = await request(url, method, body, headers);
  const data = await response.json();
  assert.equal(response.status, expected, url + ' ' + JSON.stringify(data));
  return data;
}

const auth = token => ({ Authorization: 'Bearer ' + token });
const api = (path, token, body, expected = 200) => json(workflow + '/api' + path, 'POST', body, token ? auth(token) : {}, expected);
const bulk = (certNumbers, apiKey = demoKey, expected = 200) =>
  json(verification + '/api/v1/verify/bulk', 'POST', { certNumbers }, { 'X-API-Key': apiKey }, expected);
const lookup = (num, expected = 200) => json(verification + '/api/v1/verify/' + num, 'GET', undefined, undefined, expected);

async function waitFor(check, duration = 20_000) {
  const deadline = Date.now() + duration;
  let last;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { last = error; }
    await setTimeout(250);
  }
  throw new Error('Condition never became true', { cause: last });
}

test('Phase 3 certificate lifecycle across Docker services', { timeout: 180_000 }, async t => {
  const originalConfig = await json(providers + '/admin/config');
  t.after(async () => { await json(providers + '/admin/config', 'POST', originalConfig); });
  const [centre, district1, district2, state, candidate1, candidate2] = await Promise.all(
    ['centre', 'district1', 'district2', 'state', 'candidate1', 'candidate2'].map(local =>
      api('/auth/login', undefined, { email: local + '@skillpass.test', password })),
  );
  await json(providers + '/admin/config', 'POST', {
    whatsapp: { mode: 'failure', failureRate: 0 }, sms: { mode: 'healthy', failureRate: 0 }, webhook: { mode: 'healthy', failureRate: 0 },
  });
  const course = await api('/courses', state.token, {
    code: 'CERT-' + tag, name: 'Certificate Integration',
    rules: { minAttendance: 75, minMarks: 55, requiresPractical: false },
  }, 201);
  const batch = await api('/batches', centre.token, {
    courseId: course.id,
    rows: [candidate1, candidate2].map(({ user }) => ({
      candidateEmail: user.email, candidateName: user.name, attendance: 95, marks: 90,
    })),
  }, 201);

  // Stop the issuer before state approval so the durable inbox must retain the command.
  docker('stop', 'issuance-service');
  try {
    await api('/batches/' + batch.id + '/submit', centre.token);
    const decide = (session, stage) => api('/batches/' + batch.id + '/decisions', session.token, { stage, decision: 'approve' });
    await Promise.all([decide(district1, 'district_review'), decide(district2, 'district_review')]);
    assert.equal((await decide(state, 'state_review')).status, 'approved');
    const [fact] = await waitFor(() => {
      const events = query('workflow-service',
        "SELECT envelope FROM outbox_events WHERE event_type = 'batch.approved' AND published_at IS NOT NULL AND envelope->'payload'->>'batchId' = $1",
        [batch.id]);
      return events.length ? events : null;
    });
    publishExact('workflow-service', fact.envelope);
  } finally { docker('start', 'issuance-service'); }
  await waitFor(async () => (await request(issuance + '/health')).ok);
  const [first, second] = await waitFor(() => {
    const rows = query('issuance-service', 'SELECT cert_number, candidate_id FROM certificates WHERE batch_id = $1', [batch.id]);
    return rows.length === 2 ? [rows.find(item => item.candidate_id === candidate1.user.id),
      rows.find(item => item.candidate_id === candidate2.user.id)] : null;
  });
  const old = first.cert_number;
  const toRevoke = second.cert_number;

  await t.test('durable fan-out, private PDF download, QR link and fallback delivery', async () => {
    const publicRecord = await waitFor(async () => {
      const result = await lookup(old);
      return result.status === 'VALID' ? result : null;
    });
    assert.match(old, /^NSM-\d{4}-[A-F0-9]{32}$/);
    assert.match(publicRecord.candidateNameMasked, /\*\*\*/);
    for (const field of ['candidateName', 'candidatePhone', 'candidateEmail', 'marks', 'candidateId', 'pdfPath']) {
      assert.equal(publicRecord[field], undefined);
    }
    const route = issuance + '/api/certificates/' + old + '/download';
    assert.equal((await request(route)).status, 401);
    assert.equal((await request(route, 'GET', undefined, auth(candidate2.token))).status, 403);
    assert.equal((await request(route, 'GET', undefined, auth(state.token))).status, 200);
    const downloaded = await request(route, 'GET', undefined, auth(candidate1.token));
    assert.equal(downloaded.status, 200);
    const pdf = Buffer.from(await downloaded.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.equal(hash(pdf), publicRecord.sha256Hash);
    assert.ok(pdf.includes(Buffer.from('/Subtype /Image')));
    assert.ok(pdf.includes(Buffer.from('/verify/' + old)));
    const page = await request('http://127.0.0.1:5173/verify/' + old);
    assert.equal(page.status, 200);

    const attempts = await waitFor(() => {
      const rows = query('issuance-service', `SELECT d.channel, d.attempt_count, d.status FROM delivery_attempts d
        JOIN certificates c ON c.id = d.certificate_id WHERE c.cert_number = $1 ORDER BY channel DESC, attempt_count`, [old]);
      return rows.some(item => item.channel === 'sms' && item.status === 'succeeded') ? rows : null;
    }, 30000);
    assert.deepEqual(attempts.filter(item => item.channel === 'whatsapp').map(item => item.attempt_count), [1, 2, 3, 4]);
    assert.ok(attempts.filter(item => item.channel === 'whatsapp').every(item => item.status === 'failed'));
    assert.equal(query('issuance-service', "SELECT COUNT(*)::int AS n FROM outbox_events WHERE event_type = 'issuance.generate_cert' AND envelope->'payload'->>'batchId' = $1",
      [batch.id])[0].n, 2);
  });

  await t.test('bulk ordering, 1,000 certificate limit and isolated partner quotas', async () => {
    await waitFor(() => lookup(toRevoke));
    const numbers = [old, toRevoke, ...Array.from({ length: 998 }, (_, i) => 'MISS-' + tag + '-' + i)];
    const results = (await bulk(numbers)).results;
    assert.equal(results.length, 1000);
    assert.deepEqual(results.slice(0, 3).map(item => item.status), ['VALID', 'VALID', 'NOT_FOUND']);
    assert.deepEqual(results.slice(0, 3).map(item => item.certNumber), numbers.slice(0, 3));
    await bulk([...numbers, old], demoKey, 400);
    await bulk([old], 'invalid-key', 401);
    query('verification-service', `INSERT INTO partner_api_keys(partner_id, key_hash, rate_limit_per_minute)
      VALUES ($1, $2, 1)`, [partnerId, hash(key)]);
    await bulk([old], key);
    const limited = await request(verification + '/api/v1/verify/bulk', 'POST', { certNumbers: [old] }, { 'X-API-Key': key });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal((await bulk([old])).results[0].status, 'VALID');
  });

  await t.test('replacement, revocation, offline webhooks and Redis restart', async () => {
    await json(providers + '/admin/config', 'POST', { whatsapp: { mode: 'healthy' }, webhook: { mode: 'offline' } });
    await waitFor(() => query('workflow-service', 'SELECT cert_number FROM workflow_certificates WHERE cert_number = $1', [old]).length);
    const correction = await api('/corrections', candidate1.token, {
      certNumber: old, correctedName: 'Revised Candidate', reason: 'Name correction integration fixture',
    }, 201);
    await api('/corrections/' + correction.id + '/decision', state.token, { decision: 'approve' });
    const replaced = await waitFor(async () => {
      const result = await lookup(old);
      return result.status === 'REPLACED' ? result.replacedByCertNumber : null;
    });
    assert.equal((await lookup(replaced)).candidateNameMasked, 'R*** C***');
    assert.equal(query('issuance-service', 'SELECT replaces_cert_number FROM certificates WHERE cert_number = $1', [replaced])[0].replaces_cert_number, old);

    docker('stop', 'redis');
    try {
      await bulk([old], key, 429);
      await bulk([old]);
      await api('/certificates/' + toRevoke + '/revoke', state.token, { reason: 'Revocation while Redis is stopped' }, 202);
      await waitFor(async () => (await lookup(toRevoke)).status === 'REVOKED');
    } finally { docker('start', 'redis'); }
    await waitFor(async () => (await request(verification + '/health')).ok);
    assert.equal((await lookup(toRevoke)).status, 'REVOKED');
    const records = await waitFor(() => {
      const rows = query('verification-service',
        'SELECT attempts, status FROM webhook_deliveries WHERE cert_number IN ($1, $2)', [old, toRevoke]);
      return rows.length === 2 && rows.every(item => item.attempts >= 1 && item.status === 'pending') ? rows : null;
    });
    assert.equal(records.length, 2);
    await json(providers + '/admin/config', 'POST', { webhook: { mode: 'healthy' } });
    await waitFor(() => {
      const rows = query('verification-service',
        'SELECT attempts, status FROM webhook_deliveries WHERE cert_number IN ($1, $2)', [old, toRevoke]);
      return rows.length === 2 && rows.every(item => item.attempts > 1 && item.status === 'succeeded');
    }, 30000);
    const { logs } = await json(providers + '/admin/logs');
    assert.ok(logs.some(log => log.provider === 'webhook' && log.outcome === 'accepted' && log.payload.certNumber === old));
    assert.ok(logs.some(log => log.provider === 'webhook' && log.outcome === 'accepted' && log.payload.certNumber === toRevoke));
    assert.equal(query('issuance-service', 'SELECT status FROM certificates WHERE cert_number = $1', [toRevoke])[0].status, 'revoked');

    const event = query('verification-service',
      "SELECT envelope FROM verification_event_log WHERE event_type = 'certificate.issued' AND envelope->'payload'->>'certNumber' = $1 LIMIT 1",
      [toRevoke])[0].envelope;
    const countBefore = query('verification-service',
      'SELECT COUNT(*)::int AS n FROM verification_event_log WHERE event_id = $1', [event.eventId])[0].n;
    publishExact('verification-service', event);
    await waitFor(() => query('verification-service',
      'SELECT COUNT(*)::int AS n FROM verification_event_log WHERE event_id = $1 AND raw_envelope IS NOT NULL', [event.eventId])[0].n > countBefore);
    assert.equal((await lookup(toRevoke)).status, 'REVOKED');

    const snapshot = await bulk([old, replaced, toRevoke]);
    docker('stop', 'workflow-service', 'issuance-service');
    try {
      assert.equal((await request(verification + '/health')).status, 200);
      assert.equal((await lookup(replaced)).status, 'VALID');
      assert.equal((await request(verification + '/api/internal/rebuild', 'POST')).status, 401);
      const cli = docker('exec', '-T', 'verification-service', 'npm', 'run', 'rebuild');
      assert.match(cli, /"replayed":\d+/);
      assert.match(cli, /"cacheCleared":true/);
      assert.deepEqual(await bulk([old, replaced, toRevoke]), snapshot);
    } finally { docker('start', 'workflow-service', 'issuance-service'); }
  });
});
