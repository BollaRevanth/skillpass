import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';

export function liveApi(config) {
  const environment = { ...process.env, ...config.ports };
  function compose(args, input) {
    return execFileSync('docker', ['compose', '-p', config.project, ...args], {
      env: environment, input, encoding: 'utf8', timeout: 40_000,
    });
  }

  function sql(service, statement, parameters = []) {
    const input = JSON.stringify({ statement, parameters });
    const output = compose(['exec', '-T', service, 'node', '-'], 'const input = ' + input + ';\n' + `
      const { Client } = require('pg');
      const db = new Client({ connectionString: process.env.DATABASE_URL });
      (async () => {
        await db.connect();
        try { console.log(JSON.stringify({ rows: (await db.query(input.statement, input.parameters)).rows })); }
        catch (error) { console.log(JSON.stringify({ error: { code: error.code, constraint: error.constraint, message: error.message } })); }
        finally { await db.end(); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    return JSON.parse(output);
  }

  function rows(...args) {
    const result = sql(...args);
    if (result.error) throw new Error(result.error.message, { cause: result.error });
    return result.rows;
  }

  function publish(events) {
    compose(['exec', '-T', 'verification-service', 'node', '-'], 'const events = ' + JSON.stringify(events) + ';\n' + `
      const { connect } = require('amqplib');
      (async () => {
        const connection = await connect(process.env.RABBITMQ_URL);
        try {
          const channel = await connection.createConfirmChannel();
          for (const event of events) {
            channel.publish('skillpass.events', event.eventType, Buffer.from(JSON.stringify(event)), {
              persistent: true, messageId: event.eventId, correlationId: event.correlationId,
            });
          }
          await channel.waitForConfirms();
        } finally { await connection.close(); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
  }

  async function request(address, { method = 'GET', token, body, headers = {}, signal = AbortSignal.timeout(12000) } = {}) {
    const json = body !== undefined && typeof body !== 'string' && !(body instanceof FormData);
    return fetch(address, {
      method, signal, headers: {
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers,
      },
      body: json ? JSON.stringify(body) : body,
    });
  }

  async function api(address, options, status = 200) {
    const response = await request(address, options);
    const body = await response.json();
    expect(response.status, address + ' ' + JSON.stringify(body).slice(0, 1500)).toBe(status);
    return { body, headers: response.headers };
  }

  const get = (path, session, status = 200) => api(config.workflow + '/api' + path, { token: session?.token }, status).then(result => result.body);
  const post = (path, session, body, status = 200, headers) =>
    api(config.workflow + '/api' + path, { method: 'POST', token: session?.token, body, headers }, status).then(result => result.body);
  const lookup = (number, status = 200) => api(config.verification + '/api/v1/verify/' + number, {}, status).then(result => result.body);
  const bulk = (certNumbers, key = config.partnerKey, status = 200) => api(config.verification + '/api/v1/verify/bulk', {
    method: 'POST', body: { certNumbers }, headers: { 'X-API-Key': key },
  }, status);
  const providerMode = body => api(config.providers + '/admin/config', { method: 'POST', body });

  return { compose, sql, rows, publish, request, api, get, post, lookup, bulk, providerMode };
}

export async function eventually(action, message, timeout = 30_000) {
  const expires = Date.now() + timeout;
  let failure;
  do {
    try {
      const result = await action();
      if (result) return result;
    } catch (error) { failure = error; }
    await sleep(275);
  } while (Date.now() < expires);
  throw new Error(message, { cause: failure });
}
