import { positiveEnv, requiredEnv } from '@skillpass/shared';

async function main() {
  const response = await fetch('http://127.0.0.1:' + positiveEnv('PORT', 4003) + '/api/internal/rebuild', {
    method: 'POST', headers: { 'X-Internal-Key': requiredEnv('VERIFICATION_INTERNAL_KEY') },
    signal: AbortSignal.timeout(125000),
  });
  const result = await response.text();
  if (!response.ok) throw new Error('Rebuild HTTP ' + response.status + ': ' + result);
  console.log(result);
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
