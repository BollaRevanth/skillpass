import { retryRoutingKey, signHmacSha256, type ConsumeMessage } from '@skillpass/shared';
import type { PrismaClient } from '../generated/prisma/client.js';
import { outgoing } from '../repositories/outbox.repository.js';
import { verificationRepository } from '../repositories/verification.repository.js';
import { envelope, webhookJob, webhookQueue } from './events.js';

export const webhookTiers = 7;

export function webhookService(prisma: PrismaClient, timeoutMs: number) {
  const repo = verificationRepository(prisma);
  return async (message: ConsumeMessage) => {
    const event = envelope.parse(JSON.parse(message.content.toString('utf8')));
    const job = webhookJob.parse(event.payload);
    await repo.transaction(async tx => {
      const delivery = await repo.lockWebhook(tx, job.deliveryId);
      if (!delivery || delivery.status === 'succeeded' || delivery.attempts >= job.attempt) return;
      if (delivery.attempts + 1 !== job.attempt) throw new Error('Webhook retry arrived out of sequence');
      let lastError: string | null = null;
      try {
        const { webhookSecret, webhookUrl } = delivery.partner;
        if (!webhookSecret || !webhookUrl) throw new Error('Partner webhook has no URL or secret');
        const url = new URL(webhookUrl);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported webhook protocol');
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const body = JSON.stringify({ ...job.notice, timestamp });
        const response = await fetch(url, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: {
            'Content-Type': 'application/json',
            'X-SkillPass-Signature': 'sha256=' + signHmacSha256(body, webhookSecret),
            'X-SkillPass-Timestamp': timestamp,
            'X-SkillPass-Event-Id': job.notice.eventId,
            'X-Correlation-Id': event.correlationId,
          },
        });
        await response.body?.cancel();
        if (!response.ok) lastError = 'Partner returned HTTP ' + response.status;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Webhook request failed';
      }
      await tx.webhookDelivery.update({
        where: { id: delivery.id }, data: { attempts: job.attempt, lastError, status: lastError ? 'pending' : 'succeeded' },
      });
      if (lastError) {
        const tier = Math.min(job.attempt - 1, webhookTiers - 1);
        await tx.outboxEvent.create({ data: outgoing(retryRoutingKey(webhookQueue, tier), {
          ...job, attempt: job.attempt + 1,
        }, event.correlationId) });
      }
    });
  };
}
