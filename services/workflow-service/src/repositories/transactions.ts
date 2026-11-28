import { createEvent, type EventEnvelope } from '@skillpass/shared';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export function transaction<T>(prisma: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(work, { maxWait: 3000, timeout: 10000 });
}

export function audit(
  tx: Prisma.TransactionClient,
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string,
  correlationId: string,
  details: Prisma.InputJsonObject = {},
) {
  return tx.auditLog.create({ data: { actorId, action, entityType, entityId, correlationId, details } });
}

export function enqueue(
  tx: Prisma.TransactionClient,
  eventType: string,
  payload: Prisma.InputJsonObject,
  correlationId: string,
) {
  const event: EventEnvelope<string, Prisma.InputJsonObject> = createEvent('workflow-service', eventType, payload, correlationId);
  return tx.outboxEvent.create({
    data: { id: event.eventId, eventType, correlationId: event.correlationId, envelope: { ...event } },
  });
}
