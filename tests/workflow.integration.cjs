const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout } = require('node:timers/promises');
const { test } = require('node:test');

const base = 'http://127.0.0.1:4001';
const password = process.env.DEMO_PASSWORD ?? 'SkillPass-demo-2026';
const tag = randomUUID().slice(0, 8);
const rules = { minAttendance: 75, minMarks: 60, requiresPractical: true, minPracticalMarks: 65 };

async function api(method, path, token, body, expected = 200, headers = {}) {
  const requestHeaders = { ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) };
  let payload = body;
  if (body !== undefined && typeof body !== 'string' && !(body instanceof FormData)) {
    requestHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(base + path, {
    method, headers: requestHeaders, body: payload, signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(data));
  if (headers['X-Correlation-Id']) assert.equal(response.headers.get('x-correlation-id'), headers['X-Correlation-Id']);
  return data;
}

const post = (path, token, input, status, headers) => api('POST', '/api' + path, token, input, status, headers);
const get = (path, token) => api('GET', '/api' + path, token);
const decision = (batchId, token, stage, action = 'approve', status = 200, reason) =>
  post('/batches/' + batchId + '/decisions', token, { stage, decision: action, reason }, status);

function inContainer(service, script, input) {
  const stdout = execFileSync('docker', ['compose', 'exec', '-T', service, 'node', '-'], {
    input: 'const input = ' + JSON.stringify(input) + ';\n' + script, encoding: 'utf8', timeout: 15_000,
  }).trim();
  return stdout ? JSON.parse(stdout) : undefined;
}

function query(service, sql, params = []) {
  return inContainer(service, `
    const { Client } = require('pg');
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    (async () => {
      await db.connect();
      try { console.log(JSON.stringify((await db.query(input.sql, input.params)).rows)); }
      finally { await db.end(); }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `, { sql, params });
}

async function waitFor(check, duration = 10_000) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await setTimeout(250);
  }
  throw new Error('Condition did not become true in ' + duration + ' ms');
}

async function login(name) {
  return post('/auth/login', undefined, { email: name + '@skillpass.test', password });
}

function row(candidateEmail, overrides = {}) {
  return { candidateEmail, candidateName: 'Integration Candidate', attendance: 90, marks: 80, practicalMarks: 85, ...overrides };
}

function csvOf(rows) {
  return 'candidateEmail,candidateName,attendance,marks,practicalMarks\n' + rows.map(item =>
    [item.candidateEmail, '"' + item.candidateName.replaceAll('"', '""') + '"', item.attendance, item.marks, item.practicalMarks].join(',')).join('\n');
}

async function openStream(token, context) {
  const controller = new AbortController();
  context.after(() => controller.abort());
  const response = await fetch(base + '/api/events/stream', {
    headers: { Authorization: 'Bearer ' + token }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async eventType => {
    const deadline = globalThis.setTimeout(() => controller.abort(), 10000);
    try {
      for (;;) {
        const marker = buffer.indexOf('\n\n');
        if (marker !== -1) {
          const frame = buffer.slice(0, marker);
          buffer = buffer.slice(marker + 2);
          if (frame.split('\n').includes('event: ' + eventType)) {
            return JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6));
          }
          continue;
        }
        const read = await reader.read();
        assert.equal(read.done, false, 'SSE stream closed waiting for ' + eventType);
        buffer += decoder.decode(read.value, { stream: true });
      }
    } finally {
      clearTimeout(deadline);
    }
  };
}

function publish(events) {
  inContainer('workflow-service', `
    const { connect } = require('amqplib');
    const { createEvent, eventExchange } = require('@skillpass/shared');
    (async () => {
      const connection = await connect(process.env.RABBITMQ_URL);
      try {
        const channel = await connection.createConfirmChannel();
        for (const { eventType, payload } of input) {
          const event = createEvent('issuance-service', eventType, payload);
          channel.publish(eventExchange, eventType, Buffer.from(JSON.stringify(event)), { persistent: true });
        }
        await channel.waitForConfirms();
      } finally { await connection.close(); }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `, events);
}

test('workflow approvals, delegations, SLA, certificates and SSE', { timeout: 120_000 }, async t => {
  const health = await api('GET', '/health');
  assert.deepEqual(health.dependencies, { postgres: 'up', rabbitmq: 'up' });
  const [centre, district1, district2, district3, quality, state, candidate1, candidate2] =
    await Promise.all(['centre', 'district1', 'district2', 'district3', 'quality', 'state', 'candidate1', 'candidate2'].map(login));
  assert.equal(new Set([district1, district2, district3].map(session => session.user.districtId)).size, 1);
  assert.equal(query('workflow-service', "SELECT COUNT(*)::int AS count FROM users WHERE email LIKE '%@skillpass.test'")[0].count, 8);
  const [partner] = query('verification-service', 'SELECT key_hash, webhook_secret FROM partner_api_keys WHERE partner_id = $1',
    ['8e449047-f6ee-4c4e-b65f-8764fa32f273']);
  assert.equal(partner.key_hash, createHash('sha256').update(process.env.DEMO_PARTNER_API_KEY ?? 'skillpass-demo-partner-key-2026').digest('hex'));
  assert.ok(partner.webhook_secret);

  await post('/auth/login', undefined, { email: state.user.email, password: 'incorrect' }, 401);
  const registration = { name: 'Integration Candidate', email: 'registration-' + tag + '@example.test', password };
  await post('/auth/register', undefined, { ...registration, role: 'state_office' }, 400);
  assert.equal((await post('/auth/register', undefined, registration, 201)).user.role, 'candidate');
  await post('/courses', centre.token, { code: tag, name: 'Integration Course', rules }, 403);
  const course = await post('/courses', state.token, { code: tag, name: 'Integration Course', rules }, 201);
  assert.equal(course.ruleVersions[0].version, 1);

  await t.test('invalid CSV and invalid accounts roll back the whole upload', async () => {
    const orphan = 'orphan-' + tag + '@example.test';
    const errors = await post('/batches?courseId=' + course.id, centre.token,
      'candidateEmail,candidateName,attendance,marks,practicalMarks\n' +
      orphan + ',Orphan,90,80,70\n' + candidate1.user.email + ',,bad,110,\n' +
      candidate1.user.email.toUpperCase() + ',Duplicate,80,70,60', 400, { 'Content-Type': 'text/csv' });
    assert.deepEqual(errors.map(({ row, field }) => [row, field]),
      [[2, 'candidateName'], [2, 'attendance'], [2, 'marks'], [3, 'candidateEmail']]);
    const accountErrors = await post('/batches', centre.token, {
      courseId: course.id, rows: [row(orphan), row(state.user.email)],
    }, 400);
    assert.equal(accountErrors[0].field, 'candidateEmail');
    assert.deepEqual(query('workflow-service', 'SELECT id FROM users WHERE email = $1', [orphan]), []);
    assert.deepEqual(query('workflow-service', 'SELECT id FROM batches WHERE course_id = $1', [course.id]), []);
  });

  const stream = await openStream(centre.token, t);
  assert.deepEqual(await stream('ready'), {});
  const data = [row(candidate1.user.email), row(candidate2.user.email, { marks: 20, practicalMarks: null })];
  const batch = await post('/batches', centre.token, { courseId: course.id, rows: data }, 201);
  assert.equal(batch.qualifiedCount, 1);
  assert.equal((await get('/batches/' + batch.id, state.token)).id, batch.id);
  assert.equal((await get('/batches/' + batch.id, candidate2.token)).candidates[0].ruleEvaluationJson.failures.join(','),
    'marks_below_minimum,practical_marks_missing');

  const revisions = await Promise.all([
    post('/courses/' + course.id + '/rules', state.token, { ...rules, minMarks: 70 }, 201),
    post('/courses/' + course.id + '/rules', state.token, { ...rules, minMarks: 75 }, 201),
  ]);
  assert.deepEqual(revisions.map(version => version.version).sort(), [2, 3]);

  await t.test('distinct simultaneous approvals advance once, state overrides carry evidence', async () => {
    const submitted = await post('/batches/' + batch.id + '/submit', centre.token);
    assert.equal(submitted.status, 'district_review');
    assert.ok(submitted.slaDeadline);
    await decision(batch.id, quality.token, 'district_review', 'approve', 403);
    const votes = await Promise.all([
      decision(batch.id, district1.token, 'district_review'),
      decision(batch.id, district2.token, 'district_review'),
    ]);
    assert.deepEqual(votes.map(item => item.status).sort(), ['district_review', 'state_review']);
    await decision(batch.id, district1.token, 'district_review', 'approve', 409);
    const path = '/batches/' + batch.id + '/candidates/' + candidate2.user.id + '/override';
    await post(path, centre.token, { overrideReason: 'Evidence reviewed' }, 403);
    await post(path, state.token, { overrideReason: ' ' }, 400);
    const override = await post(path, state.token, { overrideReason: 'Evidence reviewed' });
    assert.equal(override.overriddenBy, state.user.id);
    assert.equal(override.ruleEvaluationJson.qualified, false);

    const correlationId = 'workflow-test:' + tag;
    const approved = await post('/batches/' + batch.id + '/decisions', state.token, {
      stage: 'state_review', decision: 'approve',
    }, 200, { 'X-Correlation-Id': correlationId });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.ruleVersionId, course.ruleVersions[0].id);
    const notice = await stream('batch.approved');
    assert.equal(notice.payload.batchId, batch.id);
    assert.equal(notice.correlationId, correlationId);
    assert.equal(notice.payload.candidates, undefined);
    const [published] = await waitFor(() => {
      const records = query('workflow-service', "SELECT id, envelope, published_at FROM outbox_events WHERE event_type = 'batch.approved' AND envelope->'payload'->>'batchId' = $1", [batch.id]);
      return records[0]?.published_at ? records : null;
    });
    assert.equal(published.id, notice.eventId);
    assert.equal(published.envelope.payload.candidates.length, 2);
    assert.equal(published.envelope.payload.ruleVersion, 1);
    assert.equal(query('workflow-service', "SELECT COUNT(*)::int AS count FROM audit_logs WHERE entity_id = $1 AND action = 'batch.qualification_overridden'", [batch.id])[0].count, 1);
  });

  await t.test('returned large batches resubmit against pinned rules and only live grants authorize a delegate', async () => {
    const large = Array.from({ length: 50 }, (_, index) => row('large-' + tag + '-' + index + '@example.test'));
    const upload = await post('/batches?courseId=' + course.id, centre.token, csvOf(large), 201, { 'Content-Type': 'text/csv' });
    assert.equal(upload.ruleVersionId, revisions.find(item => item.version === 3).id);
    await post('/batches/' + upload.id + '/submit', centre.token);
    await decision(upload.id, district1.token, 'district_review', 'return', 400);
    assert.equal((await decision(upload.id, district1.token, 'district_review', 'return', 200, 'Please correct the roster')).status, 'returned');

    await post('/courses/' + course.id + '/rules', state.token, { ...rules, minAttendance: 95 }, 201);
    const multipart = new FormData();
    multipart.append('file', new Blob([csvOf(large)], { type: 'text/csv' }), 'roster.csv');
    const resubmitted = await api('PUT', '/api/batches/' + upload.id + '/resubmit', centre.token, multipart);
    assert.equal(resubmitted.ruleVersionId, upload.ruleVersionId);
    assert.equal(resubmitted.qualifiedCount, 50);
    await decision(upload.id, district1.token, 'district_review');
    assert.equal((await decision(upload.id, district2.token, 'district_review')).status, 'quality_review');

    const now = Date.now();
    const grant = await post('/delegations', quality.token, {
      toOfficerId: district3.user.id, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 60_000).toISOString(),
    }, 201);
    query('workflow-service', "UPDATE delegations SET ends_at = now() - interval '1 second' WHERE id = $1", [grant.id]);
    await decision(upload.id, district3.token, 'quality_review', 'approve', 403);
    const live = await post('/delegations', quality.token, {
      toOfficerId: district3.user.id, startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString(),
    }, 201);
    try {
      assert.equal((await decision(upload.id, district3.token, 'quality_review')).status, 'state_review');
    } finally {
      query('workflow-service', 'UPDATE delegations SET active = false WHERE id = $1', [live.id]);
    }
    assert.equal((await decision(upload.id, state.token, 'state_review', 'reject', 200, 'Fixture closed')).status, 'rejected');
  });

  await t.test('issuance, replacement and delivery events reach SSE; corrections and revocation enqueue', async () => {
    const cert = 'SP-' + tag;
    const replaced = cert + '-R';
    const reference = { certNumber: cert, batchId: batch.id, candidateId: candidate1.user.id };
    publish([{ eventType: 'certificate.issued', payload: { ...reference, status: 'active' } }]);
    assert.equal((await stream('certificate.issued')).payload.certNumber, cert);
    await waitFor(() => query('workflow-service', 'SELECT cert_number FROM workflow_certificates WHERE cert_number = $1', [cert]).length);
    const correctionBody = { certNumber: cert, correctedName: 'Corrected Name', reason: 'Typo in legal name' };
    await post('/corrections', candidate2.token, correctionBody, 404);
    const correction = await post('/corrections', candidate1.token, correctionBody, 201);
    await post('/corrections', candidate1.token, correctionBody, 409);
    assert.equal((await post('/corrections/' + correction.id + '/decision', state.token, { decision: 'approve' })).status, 'approved');
    assert.equal((await stream('certificate.correction_approved')).payload.certNumber, cert);

    publish([
      { eventType: 'certificate.replaced', payload: { ...reference, certNumber: replaced, replacesCertNumber: cert } },
      { eventType: 'delivery.status_updated', payload: { ...reference, certNumber: replaced, channel: 'sms', status: 'succeeded' } },
    ]);
    assert.equal((await stream('certificate.replaced')).payload.replacesCertNumber, cert);
    assert.equal((await stream('delivery.status_updated')).payload.channel, 'sms');
    await waitFor(() => query('workflow-service', 'SELECT cert_number FROM workflow_certificates WHERE cert_number = $1', [replaced]).length);
    await post('/certificates/' + replaced + '/revoke', state.token, { reason: 'Revocation fixture' }, 202);
    await post('/certificates/' + replaced + '/revoke', state.token, { reason: 'Duplicate' }, 409);
    assert.equal((await stream('certificate.revoked')).payload.certNumber, replaced);
  });

  await t.test('overdue batches are reassigned or escalated and audited', async () => {
    const overdue = await post('/batches', centre.token, { courseId: course.id, rows: data }, 201);
    const exhausted = await post('/batches', centre.token, { courseId: course.id, rows: data }, 201);
    const firstAssignment = (await post('/batches/' + overdue.id + '/submit', centre.token)).assignedOfficerId;
    await post('/batches/' + exhausted.id + '/submit', centre.token);
    query('workflow-service', "UPDATE batches SET sla_deadline = now() - interval '1 second', sla_reassignments = CASE WHEN id = $1 THEN 1 ELSE 0 END WHERE id IN ($1, $2)",
      [exhausted.id, overdue.id]);
    const result = await waitFor(async () => {
      const next = await get('/batches/' + overdue.id, centre.token);
      const escalated = await get('/batches/' + exhausted.id, centre.token);
      return next.slaReassignments === 1 && escalated.status === 'state_review' ? { next, escalated } : null;
    }, 22_000);
    assert.notEqual(result.next.assignedOfficerId, firstAssignment);
    assert.equal(result.escalated.assignedOfficerId, state.user.id);
    const outcomes = query('workflow-service', "SELECT action FROM audit_logs WHERE entity_id IN ($1, $2) AND action LIKE 'batch.sla_%' ORDER BY action",
      [overdue.id, exhausted.id]);
    assert.deepEqual(outcomes.map(item => item.action), ['batch.sla_escalated_to_state', 'batch.sla_reassigned']);
    await decision(overdue.id, district3.token, 'district_review', 'reject', 200, 'Fixture closed');
    await decision(exhausted.id, state.token, 'state_review', 'reject', 200, 'Fixture closed');
  });
});
