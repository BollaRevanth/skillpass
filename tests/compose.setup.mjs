import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

async function reservePorts(names) {
  const servers = names.map(() => createServer());
  try {
    await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    })));
    return Object.fromEntries(names.map((name, index) => [name, String(servers[index].address().port)]));
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
}

export default async function setup({ provide }) {
  const project = 'skillpass-e2e-' + randomUUID().slice(0, 8);
  const ports = await reservePorts([
    'WORKFLOW_HOST_PORT', 'ISSUANCE_HOST_PORT', 'VERIFICATION_HOST_PORT', 'MOCK_HOST_PORT',
    'CLIENT_HOST_PORT', 'RABBITMQ_HOST_PORT',
  ]);
  const url = name => 'http://127.0.0.1:' + ports[name];
  const config = {
    project, ports,
    workflow: url('WORKFLOW_HOST_PORT'),
    issuance: url('ISSUANCE_HOST_PORT'),
    verification: url('VERIFICATION_HOST_PORT'),
    providers: url('MOCK_HOST_PORT'),
    client: url('CLIENT_HOST_PORT'),
    demoPassword: 'SkillPass-demo-2026',
    partnerKey: 'skillpass-e2e-partner-key',
    webhookSecret: 'skillpass-e2e-webhook-secret',
    rebuildKey: 'skillpass-e2e-internal-rebuild-key',
  };
  const env = {
    ...process.env, ...ports,
    POSTGRES_PASSWORD: 'e2e_admin', WORKFLOW_DB_PASSWORD: 'e2e_workflow',
    ISSUANCE_DB_PASSWORD: 'e2e_issuance', VERIFICATION_DB_PASSWORD: 'e2e_verification',
    RABBITMQ_USER: 'skillpass', RABBITMQ_PASSWORD: 'skillpass_e2e_broker',
    JWT_SECRET: 'skillpass_e2e_jwt_signing_key_for_tests',
    DEMO_PASSWORD: config.demoPassword, DEMO_PARTNER_API_KEY: config.partnerKey,
    MOCK_WEBHOOK_SECRET: config.webhookSecret, VERIFICATION_INTERNAL_KEY: config.rebuildKey,
    DEMO_PARTNER_WEBHOOK_URL: 'http://mock-providers:4004/webhook/receive',
    PUBLIC_VERIFICATION_URL: config.client,
    WORKFLOW_SLA_MS: '300000', WORKFLOW_SLA_POLL_MS: '200', WORKFLOW_OUTBOX_POLL_MS: '100',
    RABBITMQ_RETRY_DELAY_MS: '500', DELIVERY_BACKOFF_MS: '100', WEBHOOK_BACKOFF_MS: '250',
    DELIVERY_TIMEOUT_MS: '1000', WEBHOOK_TIMEOUT_MS: '1000',
  };

  function compose(args, timeout = 90_000, stdio = 'inherit') {
    return execFileSync('docker', ['compose', '-p', project, ...args], { env, timeout, stdio });
  }
  const cleanup = () => compose(['down', '--volumes', '--remove-orphans', '--rmi', 'local']);
  try {
    compose(['up', '--build', '-d'], 480_000);
    const services = [config.workflow, config.issuance, config.verification, config.providers].map(base => base + '/health');
    await Promise.all([...services, config.client + '/verify'].map(async address => {
      const deadline = Date.now() + 60_000;
      do {
        const healthy = await fetch(address, { signal: AbortSignal.timeout(3000) })
          .then(async response => { await response.arrayBuffer(); return response.ok; }).catch(() => false);
        if (healthy) return;
        await sleep(500);
      } while (Date.now() < deadline);
      throw new Error('Compose service did not become ready: ' + address);
    }));
    compose(['exec', '-T', 'workflow-service', 'npm', 'run', 'seed']);
    compose(['exec', '-T', 'verification-service', 'npm', 'run', 'seed']);
    provide('skillpass', config);
  } catch (error) {
    try { compose(['logs', '--tail=25'], 20_000); } finally { cleanup(); }
    throw error;
  }
  return cleanup;
}
