import { createEvent, type OutboxMessage } from '@skillpass/shared';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export function outgoing(eventType: string, payload: Prisma.InputJsonObject, correlationId: string, eventId?: string) {
  const event = createEvent('issuance-service', eventType, payload, correlationId);
  const envelope = eventId ? { ...event, eventId } : event;
  return { id: envelope.eventId, eventType, correlationId: envelope.correlationId, envelope: { ...envelope } };
}

export function confirmOutboxMessage(prisma: PrismaClient, id: string, publish: (row: OutboxMessage) => Promise<void>) {
  return prisma.$transaction(async tx => {
    const rows = await tx.$queryRaw<OutboxMessage[]>`
      SELECT id, event_type AS "eventType", correlation_id AS "correlationId", envelope FROM outbox_events
      WHERE id = ${id}::uuid AND published_at IS NULL FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return;
    await publish(row);
    await tx.outboxEvent.update({ where: { id }, data: { publishedAt: new Date() } });
  }, { maxWait: 5000, timeout: 10000 });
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
