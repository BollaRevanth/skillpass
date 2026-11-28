import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { transaction } from './transactions.js';

type OutboxRow = { id: string; eventType: string; correlationId: string; envelope: Prisma.JsonValue };

export function outboxRepository(prisma: PrismaClient) {
  return {
    relayOne(publish: (row: OutboxRow) => Promise<void>) {
      return transaction(prisma, async tx => {
        const rows = await tx.$queryRaw<OutboxRow[]>`
          SELECT id, event_type AS "eventType", correlation_id AS "correlationId", envelope
          FROM outbox_events WHERE published_at IS NULL
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
        `;
        const row = rows[0];
        if (!row) return null;
        await publish(row);
        await tx.outboxEvent.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
        return { eventId: row.id, eventType: row.eventType, correlationId: row.correlationId };
      });
    },
  };
}
