import type { Response } from 'express';
import type { ConsumeMessage } from 'amqplib';
import { z } from 'zod';
import type { PrismaClient } from '../generated/prisma/client.js';
import { certNumber, uuid } from '../http/validation.js';
import { log } from '../http/logging.js';
import { batchesRepository, isReviewStage } from '../repositories/batches.repository.js';
import { certificatesRepository } from '../repositories/certificates.repository.js';
import { transaction } from '../repositories/transactions.js';
import type { Actor } from '../repositories/users.repository.js';

const envelopeSchema = z.object({
  eventId: uuid, eventType: z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/),
  correlationId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  occurredAt: z.iso.datetime({ offset: true }),
  payload: z.object({
    batchId: uuid.optional(), candidateId: uuid.optional(), certNumber: certNumber.optional(),
    replacesCertNumber: certNumber.optional(), replacedByCertNumber: certNumber.optional(),
    status: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).optional(),
    channel: z.enum(['whatsapp', 'sms', 'webhook']).optional(),
  }),
});
const scope = z.object({ certNumber, candidateId: uuid, batchId: uuid });

function decode(message: ConsumeMessage) {
  const input: unknown = JSON.parse(message.content.toString('utf8'));
  return envelopeSchema.parse(input);
}

type Client = { actor: Actor; response: Response; closed: boolean };

export function eventsService(prisma: PrismaClient) {
  const batches = batchesRepository(prisma);
  const certificates = certificatesRepository(prisma);
  const clients = new Set<Client>();
  const seen = new Set<string>();

  return {
    subscribe(actor: Actor, expiresAt: number, response: Response) {
      const client = { actor, response, closed: false };
      clients.add(client);
      const expire = setTimeout(() => response.end(), Math.max(1, expiresAt - Date.now()));
      const heartbeat = setInterval(() => {
        if (!response.write(': keep-alive\n\n')) response.end();
      }, 15_000);
      response.once('close', () => {
        clients.delete(client);
        client.closed = true;
        clearInterval(heartbeat);
        clearTimeout(expire);
      });
      response.write('event: ready\ndata: {}\n\n');
    },
    async project(message: ConsumeMessage) {
      const event = decode(message);
      if (event.eventType !== 'certificate.issued' && event.eventType !== 'certificate.replaced') return;
      const payload = event.payload;
      // The replacement number is canonical when the producer identifies the old certificate as certNumber.
      const cert = scope.parse({ ...payload, certNumber: payload.replacedByCertNumber ?? payload.certNumber });
      const replaces = payload.replacesCertNumber ?? (payload.replacedByCertNumber ? payload.certNumber : undefined);
      if (event.eventType === 'certificate.replaced' && (!replaces || replaces === cert.certNumber)) {
        throw new Error('A replacement requires distinct old and new certificate numbers');
      }
      await transaction(prisma, tx => certificates.project(tx, event.eventId, cert, replaces));
    },
    async broadcast(message: ConsumeMessage) {
      if (clients.size === 0) return;
      const event = decode(message);
      if (seen.has(event.eventId)) return;

      const payload = event.payload;
      const isBatch = event.eventType.startsWith('batch.');
      const projected = !isBatch && payload.certNumber && (!payload.batchId || !payload.candidateId)
        ? await certificates.lookup(payload.certNumber) : undefined;
      const batchId = payload.batchId ?? projected?.batchId;
      const candidateId = payload.candidateId ?? projected?.candidateId;
      const candidates = isBatch
        ? [...clients].filter(client => client.actor.role === 'candidate').map(client => client.actor.id) : [];
      const audience = batchId ? await batches.audience(batchId, candidates) : null;
      const stage = audience?.status && isReviewStage(audience.status) ? audience.status : null;
      const delegates = stage && audience ? await batches.audienceDelegates(stage, audience.centre.districtId) : [];

      seen.add(event.eventId);
      if (seen.size > 2048) {
        const oldest = seen.values().next().value;
        if (oldest) seen.delete(oldest);
      }
      const update = {
        eventId: event.eventId, eventType: event.eventType, correlationId: event.correlationId, occurredAt: event.occurredAt,
        payload: {
          batchId, certNumber: payload.certNumber, status: payload.status, channel: payload.channel,
          replacesCertNumber: payload.replacesCertNumber, replacedByCertNumber: payload.replacedByCertNumber,
        },
      };
      const frame = 'id: ' + event.eventId + '\nevent: ' + event.eventType + '\ndata: ' + JSON.stringify(update) + '\n\n';
      for (const { actor, response, closed } of clients) {
        if (closed) continue;
        const allowed = actor.role === 'state_office' ||
          (actor.role === 'centre' && audience?.centreId === actor.id) ||
          (actor.role === 'candidate' && (isBatch ? audience?.candidates.some(item => item.candidateId === actor.id) : candidateId === actor.id)) ||
          (actor.role === 'district_officer' && actor.districtId !== null && audience?.centre.districtId === actor.districtId) ||
          (actor.role === 'quality_officer' && audience !== null && ['quality_review', 'state_review', 'approved', 'returned', 'rejected'].includes(audience.status)) ||
          delegates.some(item => item.toOfficerId === actor.id);
        if (allowed && !response.write(frame)) response.end();
      }
      log('info', 'event.broadcast', { eventType: event.eventType, correlationId: event.correlationId, eventId: event.eventId });
    },
    close() {
      for (const client of clients) client.response.end();
    },
  };
}
