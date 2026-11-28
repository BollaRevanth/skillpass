import { createEvent, type OutboxMessage } from '@skillpass/shared';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export function outgoing(eventType: string, payload: Prisma.InputJsonObject, correlationId: string) {
  const envelope = createEvent('verification-service', eventType, payload, correlationId);
  return { id: envelope.eventId, eventType, correlationId: envelope.correlationId, envelope: { ...envelope } };
}

export function relayOutbox(prisma: PrismaClient, publish: (row: OutboxMessage) => Promise<void>) {
  return prisma.$transaction(async tx => {
    const rows = await tx.$queryRaw<OutboxMessage[]>`
      SELECT id, event_type AS "eventType", correlation_id AS "correlationId", envelope FROM outbox_events
      WHERE published_at IS NULL ORDER BY created_at, id LIMIT 20 FOR UPDATE SKIP LOCKED
    `;
    const confirmed: string[] = [];
    let failure: unknown;
    for (const row of rows) {
      try {
        await publish(row);
        confirmed.push(row.id);
      } catch (error) {
        failure = error;
        break;
      }
    }
    if (confirmed.length) {
      await tx.outboxEvent.updateMany({ where: { id: { in: confirmed } }, data: { publishedAt: new Date() } });
    }
    return failure;
  }, { maxWait: 3000, timeout: 10000 }).then(failure => {
    if (failure) throw failure;
  });
}
