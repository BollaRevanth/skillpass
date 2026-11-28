const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { setTimeout } = require('node:timers/promises');
const { test } = require('node:test');

function inContainer(service, script) {
  execFileSync('docker', ['compose', 'exec', '-T', service, 'node', '-'], {
    input: script,
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit'],
    timeout: 45_000,
  });
}

async function verifyHttp(url, checkBody) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt++) {
    const controller = new AbortController();
    const deadline = globalThis.setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      assert.equal(response.status, 200);
      await checkBody(response);
      return;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(deadline);
    }
    await setTimeout(1000);
  }
  throw new Error('HTTP check failed for ' + url, { cause: lastError });
}

test('the four backends are ready and Vite serves the client', async () => {
  const backends = ['workflow-service', 'issuance-service', 'verification-service', 'mock-providers'];
  await Promise.all([
    ...backends.map((service, index) => verifyHttp('http://127.0.0.1:' + (4001 + index) + '/health', async response => {
      const health = await response.json();
      assert.equal(health.status, 'ok');
      assert.equal(health.service, service);
    })),
    verifyHttp('http://127.0.0.1:5173', async response => {
      assert.match(await response.text(), /<title>SkillPass<\/title>/);
    }),
  ]);
});

test('each service has a completed migration and owns an isolated database', () => {
  for (const name of ['workflow', 'issuance', 'verification']) {
    inContainer(name + '-service', `
      const assert = require('node:assert/strict');
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      (async () => {
        try {
          const { rows } = await pool.query("SELECT current_database() AS db, current_user AS role");
          assert.deepEqual(rows[0], { db: '${name}_db', role: '${name}_app' });
          const migrations = await pool.query("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL");
          const expected = ['20261128000000_init'];
          if ('${name}' === 'workflow') expected.push('20261128010000_workflow');
          if ('${name}' !== 'workflow') expected.push('20261128020000_${name}');
          assert.deepEqual(migrations.rows.map(row => row.migration_name).sort(), expected);
          const isolation = await pool.query("SELECT datname FROM pg_database WHERE datname IN ('workflow_db', 'issuance_db', 'verification_db') AND has_database_privilege(datname, 'CONNECT')");
          assert.deepEqual(isolation.rows.map(row => row.datname), ['${name}_db']);
        } finally {
          await pool.end();
        }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
  }
});

test('a batch pins its rule version and an officer can vote only once per stage', () => {
  inContainer('workflow-service', `
    const assert = require('node:assert/strict');
    const { randomUUID } = require('node:crypto');
    const { Client } = require('pg');
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    (async () => {
      await db.connect();
      try {
        await db.query('BEGIN');
        const [centre, officer, course, first, second, batch, vote] = Array.from({ length: 7 }, () => randomUUID());
        await db.query("INSERT INTO users (id, name, email, role) VALUES ($1, 'Centre', $2, 'centre'), ($3, 'Officer', $4, 'district_officer')",
          [centre, centre + '@example.test', officer, officer + '@example.test']);
        await db.query("INSERT INTO courses (id, name, code) VALUES ($1, 'Course', $2)", [course, course]);
        const rules = { minAttendance: 75, minMarks: 50, requiresPractical: false, minPracticalMarks: null };
        await db.query("INSERT INTO course_rule_versions (id, course_id, version, rules) VALUES ($1, $2, 1, $3), ($4, $2, 2, $3)",
          [first, course, rules, second]);
        await db.query("INSERT INTO batches (id, centre_id, course_id, rule_version_id, updated_at) VALUES ($1, $2, $3, $4, now())",
          [batch, centre, course, first]);
        await db.query('SAVEPOINT rule_lock');
        await assert.rejects(db.query('UPDATE batches SET rule_version_id = $1 WHERE id = $2', [second, batch]), { code: '23514' });
        await db.query('ROLLBACK TO SAVEPOINT rule_lock');
        const cast = id => db.query("INSERT INTO approval_votes (id, batch_id, officer_id, stage, decision) VALUES ($1, $2, $3, 'district_review', 'approve')",
          [id, batch, officer]);
        await cast(vote);
        await assert.rejects(cast(randomUUID()), { code: '23505' });
      } finally {
        await db.query('ROLLBACK');
        await db.end();
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `);
});

test('concurrent issuance admits only one active certificate per candidate and course', () => {
  inContainer('issuance-service', `
    const assert = require('node:assert/strict');
    const { randomUUID } = require('node:crypto');
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const candidateId = randomUUID();
    const courseId = randomUUID();
    const insert = (status) => pool.query(
      "INSERT INTO certificates (id, cert_number, status, batch_id, candidate_id, course_id, candidate_name, course_name, rule_version_id, pdf_path, sha256_hash) VALUES ($1, $2, $3, $4, $5, $6, 'Candidate', 'Course', $7, 'test.pdf', $8)",
      [randomUUID(), randomUUID(), status, randomUUID(), candidateId, courseId, randomUUID(), 'a'.repeat(64)],
    );
    (async () => {
      try {
        const results = await Promise.allSettled([insert('active'), insert('active')]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(results.find(result => result.status === 'rejected').reason.constraint, 'certificates_one_active_per_candidate_course');
        await insert('revoked');
        await pool.query("UPDATE certificates SET status = 'replaced' WHERE candidate_id = $1 AND status = 'active'", [candidateId]);
        await insert('active');
      } finally {
        await pool.query('DELETE FROM certificates WHERE candidate_id = $1', [candidateId]);
        await pool.end();
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `);
});

test('the event log is immutable and Redis admits concurrent requests atomically per partner', () => {
  inContainer('verification-service', `
    const assert = require('node:assert/strict');
    const { randomUUID } = require('node:crypto');
    const { setTimeout } = require('node:timers/promises');
    const { Pool } = require('pg');
    const { createRedisRepository } = require('./dist/repositories/redis.repository.js');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const redis = createRedisRepository(process.env.REDIS_URL);
    (async () => {
      redis.start();
      for (let attempt = 0; attempt < 50; attempt++) {
        try { await redis.check(); break; }
        catch (error) { if (attempt === 49) throw error; await setTimeout(50); }
      }
      try {
        for (const sql of ['UPDATE verification_event_log SET event_type = event_type WHERE false',
          'DELETE FROM verification_event_log WHERE false', 'TRUNCATE verification_event_log']) {
          await assert.rejects(pool.query(sql), { code: '55000' });
        }
        const partner = randomUUID();
        const attempts = await Promise.all(Array.from({ length: 12 }, () => redis.checkPartnerLimit(partner, 4)));
        assert.equal(attempts.filter(result => result.allowed).length, 4);
        assert.ok(attempts.filter(result => !result.allowed).every(result => result.retryAfterMs > 0));
        assert.equal((await redis.checkPartnerLimit(randomUUID(), 4)).allowed, true);
        const cert = randomUUID();
        await redis.cacheRecord(cert, { status: 'active' }, 60);
        assert.deepEqual(await redis.getCachedRecord(cert), { status: 'active' });
        await redis.invalidateRecord(cert);
        assert.equal(await redis.getCachedRecord(cert), null);
      } finally {
        redis.close();
        await pool.end();
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `);
});

test('a manually rejected event retries after the delay and a persistent failure is parked', () => {
  inContainer('workflow-service', `
    const assert = require('node:assert/strict');
    const { setTimeout } = require('node:timers/promises');
    const { connect } = require('amqplib');
    const { randomUUID } = require('node:crypto');
    const { eventExchange, inboxName, consumeWithRetry, createEvent, declareTopology } = require('@skillpass/shared');
    const name = 'integration-' + randomUUID();
    const subscription = { name, routingKey: 'test.' + name };
    const inbox = inboxName(subscription);
    const parking = inbox + '.parking';
    (async () => {
      const connection = await connect(process.env.RABBITMQ_URL);
      const channel = await connection.createConfirmChannel();
      try {
        const retryDelay = 500;
        await declareTopology(channel, subscription, retryDelay);
        const event = createEvent('workflow-service', 'batch.approved', { fixture: true });
        const seen = [];
        await consumeWithRetry(connection, subscription, async message => {
          assert.equal(JSON.parse(message.content).eventId, event.eventId);
          seen.push(Date.now());
          throw new Error('Simulated persistent failure');
        }, 1, () => undefined);
        channel.publish(eventExchange, subscription.routingKey, Buffer.from(JSON.stringify(event)), { persistent: true });
        await channel.waitForConfirms();
        const deadline = Date.now() + retryDelay + 10_000;
        let parked;
        while (Date.now() < deadline) {
          parked = await channel.get(parking, { noAck: false });
          if (parked) break;
          await setTimeout(100);
        }
        assert.ok(parked);
        assert.equal(JSON.parse(parked.content).eventId, event.eventId);
        channel.ack(parked);
        assert.equal(seen.length, 2);
        assert.ok(seen[1] - seen[0] >= retryDelay - 100);
        assert.equal((await channel.checkQueue(inbox)).messageCount, 0);
      } finally {
        for (const queue of [inbox, 'skillpass.' + name + '.retry', parking]) {
          await channel.deleteQueue(queue).catch(() => undefined);
        }
        await connection.close();
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `);
});
