import { createHash, createHmac, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, inject, test } from 'vitest';
import { eventually, liveApi } from './live-api.mjs';

const config = inject('skillpass');
const { api, bulk, compose, get, lookup, post, providerMode, publish, request, rows, sql } = liveApi(config);
const workflowDb = 'workflow-service';
const issuanceDb = 'issuance-service';
const verificationDb = 'verification-service';
const basicRules = { minAttendance: 75, minMarks: 60, requiresPractical: false };
const code = prefix => prefix + '-' + randomUUID().slice(0, 8);
const sha256 = value => createHash('sha256').update(value).digest('hex');

function candidateRow(email, candidateName = 'Test Candidate', marks = 90) {
  return { candidateEmail: email, candidateName, attendance: 95, marks };
}

describe.sequential('SkillPass live Docker integration', () => {
  let centre, district1, district2, district3, quality, state, candidate1, candidate2;
  let largeBatch, roster, approvedEvent, issued, revokedNumber, replacedNumber, replacementNumber;

  async function course(rules = basicRules) {
    return post('/courses', state, { code: code('COURSE'), name: 'Skills Assessment', rules }, 201);
  }
  const upload = (courseId, roster) => post('/batches', centre, { courseId, rows: roster }, 201);
  const submit = batchId => post('/batches/' + batchId + '/submit', centre);
  const decide = (batchId, actor, stage, status = 200) =>
    post('/batches/' + batchId + '/decisions', actor, { stage, decision: 'approve' }, status);
  const queueForState = async batchId => {
    await submit(batchId);
    await Promise.all([decide(batchId, district1, 'district_review'), decide(batchId, district2, 'district_review')]);
  };
  const activate = number => eventually(async () => (await lookup(number)).status === 'VALID', 'Certificate was not projected: ' + number);
  const originalCertificates = batchId => rows(issuanceDb, `
    SELECT cert_number, candidate_id, course_id FROM certificates
    WHERE batch_id = $1 AND replaces_cert_number IS NULL ORDER BY candidate_id`, [batchId]);

  beforeAll(async () => {
    [centre, district1, district2, district3, quality, state, candidate1, candidate2] = await Promise.all(
      ['centre', 'district1', 'district2', 'district3', 'quality', 'state', 'candidate1', 'candidate2'].map(local =>
        post('/auth/login', undefined, { email: local + '@skillpass.test', password: config.demoPassword })),
    );
  });

  test('1. Atomic CSV validation returns both exact row errors and inserts nothing', async () => {
    const created = await course();
    const good = code('prospective') + '@example.test';
    const csv = 'candidateEmail,candidateName,attendance,marks\n' +
      good + ',Valid Candidate,90,80\n' +
      'not-an-email,Bad Email,90,80\n' +
      code('attendance') + '@example.test,Bad Score,101,80';
    expect(await post('/batches?courseId=' + created.id, centre, csv, 400, { 'Content-Type': 'text/csv' })).toEqual([
      { row: 2, field: 'candidateEmail', reason: 'Invalid email address' },
      { row: 3, field: 'attendance', reason: 'Too big: expected number to be <=100' },
    ]);
    expect(rows(workflowDb, `SELECT
      (SELECT count(*)::int FROM batches WHERE course_id = $1) AS batches,
      (SELECT count(*)::int FROM batch_candidates bc JOIN batches b ON b.id = bc.batch_id WHERE b.course_id = $1) AS candidates,
      (SELECT count(*)::int FROM users WHERE email = $2) AS people`, [created.id, good]))
      .toEqual([{ batches: 0, candidates: 0, people: 0 }]);
  });

  test('2. Decided batches keep v1 when a raised pass mark starts v2 for new uploads', async () => {
    const created = await course();
    const roster = [candidateRow(candidate1.user.email, candidate1.user.name, 70)];
    const old = await upload(created.id, roster);
    await queueForState(old.id);
    expect((await decide(old.id, state, 'state_review')).status).toBe('approved');
    const next = await post('/courses/' + created.id + '/rules', state, { ...basicRules, minMarks: 85 }, 201);
    expect(next.version).toBe(2);
    const fresh = await upload(created.id, roster);
    const [v1, v2] = await Promise.all([get('/batches/' + old.id, centre), get('/batches/' + fresh.id, centre)]);
    expect(v1).toMatchObject({ status: 'approved', ruleVersionId: created.ruleVersions[0].id, ruleVersion: { version: 1 } });
    expect(v1.candidates[0]).toMatchObject({ qualified: true, ruleEvaluationJson: { marks: { minimum: 60, passed: true } } });
    expect(v2).toMatchObject({ ruleVersionId: next.id, ruleVersion: { version: 2 } });
    expect(v2.candidates[0]).toMatchObject({ qualified: false, ruleEvaluationJson: { marks: { minimum: 85, passed: false } } });
  });

  test('3. Two simultaneous distinct votes advance a large batch once; duplicate officer votes are blocked', async () => {
    const created = await course();
    const small = await upload(created.id, [candidateRow(candidate1.user.email)]);
    await submit(small.id);
    expect((await decide(small.id, district1, 'district_review')).status).toBe('district_review');
    expect((await decide(small.id, district1, 'district_review', 409)).code).toBe('DUPLICATE_DECISION');
    expect((await decide(small.id, district2, 'district_review')).status).toBe('state_review');

    roster = [candidateRow(candidate1.user.email, candidate1.user.name), candidateRow(candidate2.user.email, candidate2.user.name),
      ...Array.from({ length: 73 }, (_, index) => candidateRow('roster-' + index + '@example.test', 'Candidate ' + (index + 3)))];
    const largeCourse = await course();
    largeBatch = await upload(largeCourse.id, roster);
    expect(largeBatch.qualifiedCount).toBe(75);
    await submit(largeBatch.id);
    const results = await Promise.all([decide(largeBatch.id, district1, 'district_review'), decide(largeBatch.id, district2, 'district_review')]);
    expect(results.map(value => value.status).sort()).toEqual(['district_review', 'quality_review']);
    expect((await get('/batches/' + largeBatch.id, quality)).status).toBe('quality_review');
    expect(rows(workflowDb, `SELECT count(*)::int AS transitions FROM outbox_events
      WHERE event_type = 'batch.status_updated' AND envelope #>> '{payload,batchId}' = $1
        AND envelope #>> '{payload,status}' = 'quality_review'`, [largeBatch.id])).toEqual([{ transitions: 1 }]);
    expect(rows(workflowDb, "SELECT count(DISTINCT officer_id)::int AS voters FROM approval_votes WHERE batch_id = $1 AND stage = 'district_review'",
      [largeBatch.id])).toEqual([{ voters: 2 }]);
    expect((await decide(largeBatch.id, quality, 'quality_review')).status).toBe('state_review');
  });

  test('4. All 75 candidates are issued exactly one original and receive SMS after WhatsApp fails', async () => {
    await providerMode({ whatsapp: { mode: 'failure' }, sms: { mode: 'healthy' } });
    compose(['stop', 'issuance-service']);
    try {
      expect((await decide(largeBatch.id, state, 'state_review')).status).toBe('approved');
      approvedEvent = await eventually(() => rows(workflowDb,
        "SELECT envelope FROM outbox_events WHERE event_type = 'batch.approved' AND published_at IS NOT NULL AND envelope #>> '{payload,batchId}' = $1",
        [largeBatch.id])[0]?.envelope, 'The approval never reached RabbitMQ while issuance was stopped');
    } finally {
      compose(['start', 'issuance-service']);
    }

    const summary = await eventually(() => {
      const result = rows(issuanceDb, `
        SELECT c.cert_number,
          count(*) FILTER (WHERE d.channel = 'whatsapp' AND d.status = 'failed')::int AS whatsapp_failed,
          count(*) FILTER (WHERE d.channel = 'sms' AND d.status = 'succeeded')::int AS sms_delivered
        FROM certificates c LEFT JOIN delivery_attempts d ON d.certificate_id = c.id
        WHERE c.batch_id = $1 GROUP BY c.cert_number ORDER BY c.cert_number`, [largeBatch.id]);
      return result.length === 75 && result.every(item => item.sms_delivered === 1) ? result : null;
    }, '75 successful SMS deliveries did not finish', 80_000);
    expect(summary.every(item => item.whatsapp_failed === 4 && item.sms_delivered === 1)).toBe(true);
    issued = originalCertificates(largeBatch.id);
    expect(issued).toHaveLength(75);
    expect(new Set(issued.map(item => item.candidate_id))).toEqual(new Set(approvedEvent.payload.candidates.map(item => item.candidateId)));
    const { body: { logs } } = await api(config.providers + '/admin/logs');
    const sms = logs.filter(log => log.provider === 'sms' && log.outcome === 'accepted');
    for (const item of issued) expect(sms.filter(log => log.payload.message.endsWith(item.cert_number))).toHaveLength(1);
    await providerMode({ whatsapp: { mode: 'healthy' } });
  });

  test('5. Identical and new-ID batch replays leave zero duplicates or gaps; active uniqueness is enforced by PostgreSQL', async () => {
    const semanticDuplicate = { ...approvedEvent, eventId: randomUUID() };
    publish([approvedEvent, semanticDuplicate]);
    await eventually(() => rows(issuanceDb, `
      SELECT count(*)::int AS done FROM outbox_events o
      JOIN processed_events p ON p.event_id = o.id
      WHERE o.event_type = 'issuance.generate_cert' AND o.envelope #>> '{payload,batchId}' = $1`,
      [largeBatch.id])[0].done === 150, 'Replayed fan-out jobs were not all consumed', 65_000);
    expect(originalCertificates(largeBatch.id)).toEqual(issued);
    expect(rows(issuanceDb, `SELECT count(*)::int AS count FROM outbox_events
      WHERE event_type = 'certificate.issued' AND envelope #>> '{payload,batchId}' = $1`, [largeBatch.id]))
      .toEqual([{ count: 75 }]);
    const fixture = issued[0];
    const collision = sql(issuanceDb, `
      INSERT INTO certificates (id, cert_number, batch_id, candidate_id, course_id, candidate_name, course_name, rule_version_id, pdf_path, sha256_hash)
      SELECT $1, $2, $3, candidate_id, course_id, candidate_name, course_name, rule_version_id, pdf_path, sha256_hash
      FROM certificates WHERE cert_number = $4`, [randomUUID(), code('DUP'), randomUUID(), fixture.cert_number]);
    expect(collision.error).toMatchObject({ code: '23505', constraint: 'certificates_one_active_per_candidate_course' });
  });

  test('6. The verifier serves single and bulk lookups while workflow and issuance are stopped', async () => {
    const numbers = [issued[0].cert_number, issued[1].cert_number, 'MISSING-OUTAGE'];
    await activate(numbers[0]);
    const single = await lookup(numbers[0]);
    const expected = (await bulk(numbers)).body;
    compose(['stop', 'workflow-service', 'issuance-service']);
    try {
      await expect(request(config.workflow + '/health')).rejects.toThrow();
      expect(await lookup(numbers[0])).toEqual(single);
      expect((await bulk(numbers)).body).toEqual(expected);
      expect((await api(config.verification + '/health')).body.status).toBe('ok');
    } finally {
      compose(['start', 'workflow-service', 'issuance-service']);
      await eventually(async () => (await request(config.workflow + '/health')).ok, 'Workflow recovery failed');
      await eventually(async () => (await request(config.issuance + '/health')).ok, 'Issuance recovery failed');
    }
  });

  test('7. Revocation invalidates a warm cache and the offline partner later receives a valid signed webhook', async () => {
    revokedNumber = issued.find(item => item.candidate_id === candidate2.user.id).cert_number;
    await activate(revokedNumber);
    expect((await bulk([revokedNumber])).body.results[0].status).toBe('VALID');
    const warm = compose(['exec', '-T', 'redis', 'redis-cli', 'GET', 'verify:' + revokedNumber]);
    expect(JSON.parse(warm).result.status).toBe('VALID');
    await providerMode({ webhook: { mode: 'offline' } });
    try {
      await eventually(() => rows(workflowDb, 'SELECT cert_number FROM workflow_certificates WHERE cert_number = $1', [revokedNumber]).length, 'Workflow certificate is unavailable');
      const command = await post('/certificates/' + revokedNumber + '/revoke', state, { reason: 'Integration revocation' }, 202);
      expect(command.status).toBe('revocation_requested');
      await eventually(async () => (await lookup(revokedNumber)).status === 'REVOKED', 'Revocation did not reach verification', 8_000);
      expect((await bulk([revokedNumber])).body.results[0]).toMatchObject({ status: 'REVOKED', valid: false });
      await eventually(() => rows(verificationDb, `SELECT attempts, status FROM webhook_deliveries
        WHERE cert_number = $1`, [revokedNumber]).some(item => item.attempts >= 1 && item.status === 'pending'), 'An offline retry was not persisted');
      await eventually(() => rows(issuanceDb, 'SELECT status FROM certificates WHERE cert_number = $1', [revokedNumber])[0]?.status === 'revoked',
        'Issuance did not apply revocation');
    } finally { await providerMode({ webhook: { mode: 'healthy' } }); }
    const received = await eventually(async () => {
      const { body } = await api(config.providers + '/admin/logs');
      return body.logs.find(log => log.provider === 'webhook' && log.outcome === 'accepted' && log.payload.certNumber === revokedNumber);
    }, 'The partner did not recover its webhook');
    const signed = received.signedRequest;
    expect(signed.eventId).toBe(received.payload.eventId);
    expect(signed.timestamp).toBe(received.payload.timestamp);
    expect(received.payload.eventType).toBe('certificate.revoked');
    expect(signed.signature).toBe('sha256=' + createHmac('sha256', config.webhookSecret).update(signed.rawBody).digest('hex'));
    const delivery = await eventually(() => rows(verificationDb,
      'SELECT attempts, status FROM webhook_deliveries WHERE cert_number = $1', [revokedNumber])
      .find(item => item.status === 'succeeded'), 'Verification did not record webhook delivery');
    expect(delivery.attempts).toBeGreaterThan(1);
  });

  test('8. A state-approved correction replaces the old certificate and the new PDF is verifiable', async () => {
    replacedNumber = issued.find(item => item.candidate_id === candidate1.user.id).cert_number;
    await eventually(() => rows(workflowDb, 'SELECT cert_number FROM workflow_certificates WHERE cert_number = $1', [replacedNumber]).length, 'Workflow certificate is unavailable');
    const correction = await post('/corrections', candidate1, { certNumber: replacedNumber, correctedName: 'Corrected Candidate', reason: 'Name typo' }, 201);
    expect((await post('/corrections/' + correction.id + '/decision', state, { decision: 'approve' })).status).toBe('approved');
    replacementNumber = await eventually(async () => {
      const old = await lookup(replacedNumber);
      return old.status === 'REPLACED' && old.replacedByCertNumber;
    }, 'Replacement pointer did not appear');
    expect(await lookup(replacementNumber)).toMatchObject({ status: 'VALID', candidateNameMasked: 'C*** C***', ruleVersion: 1 });
    expect(rows(issuanceDb, 'SELECT replaces_cert_number FROM certificates WHERE cert_number = $1', [replacementNumber]))
      .toEqual([{ replaces_cert_number: replacedNumber }]);
    const download = await request(config.issuance + '/api/certificates/' + replacementNumber + '/download', { token: candidate1.token });
    expect(download.status).toBe(200);
    const pdf = Buffer.from(await download.arrayBuffer());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(sha256(pdf)).toBe((await lookup(replacementNumber)).sha256Hash);
  });

  test('9. Expired delegation is rejected and the SLA worker reassigns an overdue batch', async () => {
    const created = await course();
    const review = await upload(created.id, [candidateRow(candidate1.user.email)]);
    await queueForState(review.id);
    const grant = await post('/delegations', state, {
      toOfficerId: district3.user.id, startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 60_000).toISOString(),
    }, 201);
    rows(workflowDb, "UPDATE delegations SET ends_at = now() - interval '1 second' WHERE id = $1", [grant.id]);
    expect((await decide(review.id, district3, 'state_review', 403)).code).toBe('STAGE_FORBIDDEN');

    const overdue = await upload(created.id, [candidateRow(candidate2.user.email)]);
    const first = await submit(overdue.id);
    rows(workflowDb, "UPDATE batches SET sla_deadline = now() - interval '1 second' WHERE id = $1", [overdue.id]);
    const handedOff = await eventually(async () => {
      const batch = await get('/batches/' + overdue.id, centre);
      return batch.slaReassignments === 1 ? batch : null;
    }, 'The SLA worker did not reassign the overdue batch');
    expect(handedOff.assignedOfficerId).not.toBe(first.assignedOfficerId);
    expect(new Date(handedOff.slaDeadline).getTime()).toBeGreaterThan(Date.now());
    expect(rows(workflowDb, "SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'batch.sla_%'", [overdue.id]))
      .toEqual([{ action: 'batch.sla_reassigned' }]);
  });

  test('10. A single ordered bulk request returns all 1,000 results and quotas are isolated by partner', async () => {
    const partnerA = 'partner-a-' + randomUUID();
    const partnerB = 'partner-b-' + randomUUID();
    rows(verificationDb, 'INSERT INTO partner_api_keys (partner_id, key_hash, rate_limit_per_minute) VALUES ($1,$2,1),($3,$4,1)',
      [randomUUID(), sha256(partnerA), randomUUID(), sha256(partnerB)]);
    const numbers = [replacementNumber, revokedNumber, replacedNumber, ...Array.from({ length: 997 }, (_, index) => 'UNKNOWN-' + index)];
    const { body } = await bulk(numbers, partnerA);
    expect(body.results).toHaveLength(1000);
    expect(body.results.map(item => item.certNumber)).toEqual(numbers);
    expect(body.results.slice(0, 4).map(item => item.status)).toEqual(['VALID', 'REVOKED', 'REPLACED', 'NOT_FOUND']);
    const { headers } = await bulk([replacementNumber], partnerA, 429);
    expect(Number(headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await bulk([replacementNumber], partnerB)).body.results[0].status).toBe('VALID');
    await bulk([...numbers, 'TOO-MANY'], config.partnerKey, 400);
  });

  test('11. Rebuild restores identical results after truncating the projection and flushing Redis', async () => {
    const numbers = [...issued.map(item => item.cert_number), replacementNumber, 'MISSING-REBUILD'];
    const before = (await bulk(numbers)).body;
    const logCount = rows(verificationDb, 'SELECT count(*)::int AS count FROM verification_event_log')[0].count;
    rows(verificationDb, 'TRUNCATE TABLE verification_records');
    expect(compose(['exec', '-T', 'redis', 'redis-cli', 'FLUSHDB']).trim()).toBe('OK');
    expect((await lookup(replacementNumber, 404)).status).toBe('NOT_FOUND');
    const { body } = await api(config.verification + '/api/internal/rebuild', {
      method: 'POST', headers: { 'X-Internal-Key': config.rebuildKey },
    });
    expect(body.replayed).toBeGreaterThanOrEqual(75);
    expect(body.cacheCleared).toBe(true);
    expect((await bulk(numbers)).body).toEqual(before);
    expect(await lookup(replacementNumber)).toEqual(before.results.find(item => item.certNumber === replacementNumber));
    expect(rows(verificationDb, 'SELECT count(*)::int AS count FROM verification_event_log')[0].count).toBe(logCount);
  });

  test('12. Wrong-stage officers, foreign PDF downloads and unrecorded qualification changes are blocked', async () => {
    const { id } = await course();
    const qualified = candidateRow(candidate1.user.email, candidate1.user.name);
    const failed = candidateRow(candidate2.user.email, candidate2.user.name, 10);
    expect(await post('/batches', centre, { courseId: id, rows: [{ ...failed, qualified: true }] }, 400)).toContainEqual(
      { row: 1, field: 'qualified', reason: 'Unknown field' });
    const batch = await upload(id, [qualified, failed]);
    await submit(batch.id);
    expect((await decide(batch.id, quality, 'district_review', 403)).code).toBe('STAGE_FORBIDDEN');
    await Promise.all([decide(batch.id, district1, 'district_review'), decide(batch.id, district2, 'district_review')]);
    await decide(batch.id, state, 'state_review');
    await eventually(() => originalCertificates(batch.id).length === 1, 'The qualified candidate did not receive a certificate');
    expect(originalCertificates(batch.id).map(item => item.candidate_id)).toEqual([candidate1.user.id]);
    const path = config.issuance + '/api/certificates/' + replacementNumber + '/download';
    expect((await request(path, { token: candidate2.token })).status).toBe(403);

    const overrideBatch = await upload(id, [failed]);
    await queueForState(overrideBatch.id);
    const overridePath = '/batches/' + overrideBatch.id + '/candidates/' + candidate2.user.id + '/override';
    await post(overridePath, district1, { overrideReason: 'Attempted override' }, 403);
    await post(overridePath, state, { overrideReason: ' ' }, 400);
    const evidence = await post(overridePath, state, { overrideReason: 'Equivalent assessment evidence reviewed' });
    expect(evidence).toMatchObject({ qualified: true, overrideFlag: true, overriddenBy: state.user.id,
      ruleEvaluationJson: { qualified: false } });
    expect(rows(workflowDb, "SELECT actor_id, details FROM audit_logs WHERE entity_id = $1 AND action = 'batch.qualification_overridden'",
      [overrideBatch.id])[0]).toMatchObject({ actor_id: state.user.id, details: { overrideReason: 'Equivalent assessment evidence reviewed' } });
    await decide(overrideBatch.id, state, 'state_review');
    await eventually(() => originalCertificates(overrideBatch.id).length === 1, 'The recorded override did not permit issuance');
    expect(originalCertificates(overrideBatch.id)[0].candidate_id).toBe(candidate2.user.id);
  });

  test('The Vite gateway serves verification links, private certificate lists and live SSE', async () => {
    const verifyPage = await request(config.client + '/verify/' + replacementNumber);
    expect(verifyPage.status).toBe(200);
    expect(await verifyPage.text()).toContain('<title>SkillPass</title>');
    const { body: publicRecord } = await api(config.client + '/gateway/verification/api/v1/verify/' + replacementNumber);
    expect(publicRecord.status).toBe('VALID');

    const { body: certificates } = await api(config.client + '/gateway/issuance/api/certificates', { token: candidate1.token });
    expect(certificates.some(item => item.certNumber === replacementNumber)).toBe(true);
    expect(certificates.some(item => item.certNumber === revokedNumber)).toBe(false);
    expect(certificates[0]).not.toHaveProperty('pdfPath');
    const { body: officers } = await api(config.client + '/gateway/workflow/api/delegations/officers', { token: district1.token });
    expect(officers.map(item => item.id)).toContain(district2.user.id);
    expect(officers.map(item => item.id)).not.toContain(candidate1.user.id);

    const controller = new AbortController();
    const created = await course();
    try {
      const stream = await request(config.client + '/gateway/workflow/api/events/stream', {
        token: centre.token, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      });
      expect(stream.headers.get('content-type')).toContain('text/event-stream');
      const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
      expect((await reader.read()).value).toContain('event: ready');
      const batch = await upload(created.id, [candidateRow(candidate1.user.email)]);
      let output = '';
      while (!output.includes(batch.id)) {
        const next = await reader.read();
        expect(next.done).toBe(false);
        output += next.value;
      }
      expect(output).toContain('event: batch.status_updated');
    } finally { controller.abort(); }
  });
});
