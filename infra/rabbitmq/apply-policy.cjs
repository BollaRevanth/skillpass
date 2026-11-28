const { setTimeout } = require('node:timers/promises');

async function main() {
  const credentials = Buffer.from(process.env.RABBITMQ_USER + ':' + process.env.RABBITMQ_PASSWORD);
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const response = await fetch('http://rabbitmq:15672/api/policies/%2F/skillpass-reliable-dlx', {
        method: 'PUT',
        headers: {
          authorization: 'Basic ' + credentials.toString('base64'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          pattern: '^skillpass\\.(issuance|verification|workflow)\\.(inbox|retry)$',
          definition: { 'dead-letter-strategy': 'at-least-once', overflow: 'reject-publish' },
          'apply-to': 'quorum_queues',
        }),
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) return;
      throw new Error('RabbitMQ policy HTTP ' + response.status + ' ' + await response.text());
    } catch (error) {
      if (attempt === 14) throw error;
      await setTimeout(2000);
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
