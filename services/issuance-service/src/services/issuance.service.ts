import { createHash } from 'node:crypto';
import { maskCandidateName, retryRoutingKey, type ConsumeMessage, type OutboxMessage } from '@skillpass/shared';
import type { Certificate, PrismaClient } from '../generated/prisma/client.js';
import { certificatesRepository } from '../repositories/certificates.repository.js';
import { confirmOutboxMessage, outgoing } from '../repositories/outbox.repository.js';
import { approvedBatch, correctionCommand, deliveryJob, envelope, generateJob, revokeCommand } from './events.js';
import { certificateNumberFor, type pdfService } from './pdf.service.js';

export const generateQueue = 'issuance.generate_cert';
export const deliveryQueue = 'issuance.deliver_cert';
export const maxAttempts = 4;

function publicFact(cert: Certificate) {
  return {
    certNumber: cert.certNumber, candidateId: cert.candidateId, batchId: cert.batchId, courseId: cert.courseId,
    candidateNameMasked: maskCandidateName(cert.candidateName), courseName: cert.courseName,
    ruleVersion: cert.ruleVersion, ruleVersionId: cert.ruleVersionId,
    sha256Hash: cert.sha256Hash, issuedAt: cert.issuedAt.toISOString(), status: 'active',
  };
}

function initialDeliveryId(certNumber: string) {
  const bytes = createHash('sha256').update('initial-certificate-delivery:' + certNumber).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function delivery(certNumber: string, correlationId: string) {
  return outgoing(deliveryQueue, { certNumber, channel: 'whatsapp', attempt: 1 }, correlationId, initialDeliveryId(certNumber));
}

export function issuanceService(
  prisma: PrismaClient, pdf: ReturnType<typeof pdfService>, providerBase: string, timeoutMs: number,
  publish: (row: OutboxMessage) => Promise<void>,
) {
  const repository = certificatesRepository(prisma);
  function read(message: ConsumeMessage) {
    return envelope.parse(JSON.parse(message.content.toString('utf8')));
  }

  return {
    lookup: repository.lookup,
    list: repository.list,
    async processWorkflow(message: ConsumeMessage) {
      const event = read(message);
      if (event.eventType === 'batch.approved') {
        const { candidates, ...course } = approvedBatch.parse(event.payload);
        await repository.transaction(async tx => {
          if (!await repository.claim(tx, event.eventId) || !candidates.length) return;
          await repository.outbox(tx, candidates.map(candidate => outgoing(generateQueue, {
            ...course, ...candidate, approvedAt: event.occurredAt,
          }, event.correlationId)));
        });
      } else if (event.eventType === 'certificate.revoked') {
        const command = revokeCommand.parse(event.payload);
        await repository.transaction(async tx => {
          if (!await repository.claim(tx, event.eventId)) return;
          const cert = await repository.lockCertificate(tx, command.certNumber);
          if (!cert) throw new Error('Revocation certificate unavailable: ' + command.certNumber);
          if (cert.status !== 'revoked') await repository.revoke(tx, cert.id, new Date(command.revokedAt ?? event.occurredAt));
        });
      } else if (event.eventType === 'certificate.correction_approved') {
        const command = correctionCommand.parse(event.payload);
        const issuedAt = new Date(event.occurredAt);
        const certNumber = certificateNumberFor(['replacement', command.certNumber, command.correctionId], issuedAt);
        await repository.transaction(async tx => {
          if (!await repository.claim(tx, event.eventId)) return;
          const old = await repository.lockCertificate(tx, command.certNumber);
          if (!old) throw new Error('Correction certificate unavailable: ' + command.certNumber);
          if (old.status !== 'active') return;
          const summary = { certNumber, candidateName: command.correctedName, courseName: old.courseName, issuedAt, ruleVersion: old.ruleVersion };
          const document = await pdf.create(summary);
          await repository.replace(tx, old.id, certNumber);
          const replacement = await repository.create(tx, {
            ...summary, ...document, replacesCertNumber: old.certNumber, batchId: old.batchId,
            candidateId: old.candidateId, courseId: old.courseId, ruleVersionId: old.ruleVersionId,
            deliveryRecipient: old.deliveryRecipient,
          });
          await repository.outbox(tx, [
            outgoing('certificate.replaced', { ...publicFact(replacement), replacesCertNumber: old.certNumber }, event.correlationId),
            delivery(certNumber, event.correlationId),
          ]);
        });
        await confirmOutboxMessage(prisma, initialDeliveryId(certNumber), publish);
      }
    },
    async generate(message: ConsumeMessage) {
      const event = read(message);
      const job = generateJob.parse(event.payload);
      const issuedAt = new Date(job.approvedAt);
      const certNumber = certificateNumberFor(['original', job.batchId, job.candidateId], issuedAt);
      await repository.transaction(async tx => {
        if (!await repository.claim(tx, event.eventId)) return;
        await repository.lockCandidateCourse(tx, job.candidateId, job.courseId);
        if (await repository.original(tx, job.batchId, job.candidateId) || await repository.active(tx, job.candidateId, job.courseId)) return;
        const summary = { certNumber, candidateName: job.candidateName, courseName: job.courseName, issuedAt, ruleVersion: job.ruleVersion };
        const document = await pdf.create(summary);
        const cert = await repository.create(tx, {
          ...summary, ...document, batchId: job.batchId, candidateId: job.candidateId, courseId: job.courseId,
          ruleVersionId: job.ruleVersionId, deliveryRecipient: job.candidatePhone ?? job.candidateEmail,
        });
        await repository.outbox(tx, [
          outgoing('certificate.issued', publicFact(cert), event.correlationId),
          delivery(certNumber, event.correlationId),
        ]);
      });
      await confirmOutboxMessage(prisma, initialDeliveryId(certNumber), publish);
    },
    async deliver(message: ConsumeMessage) {
      const event = read(message);
      const job = deliveryJob.parse(event.payload);
      await repository.transaction(async tx => {
        if (!await repository.claim(tx, event.eventId)) return;
        const cert = await repository.lockCertificate(tx, job.certNumber);
        if (!cert || cert.status !== 'active') return;

        let lastError: string | null = null;
        try {
          if (!cert.deliveryRecipient) throw new Error('Missing delivery recipient');
          const response = await fetch(new URL('/' + job.channel + '/send', providerBase), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': event.correlationId, 'Idempotency-Key': event.eventId },
            body: JSON.stringify({ to: cert.deliveryRecipient, message: 'Your SkillPass certificate is ready: ' + cert.certNumber }),
          });
          await response.body?.cancel();
          if (!response.ok) lastError = 'Provider returned HTTP ' + response.status;
        } catch (error) {
          lastError = error instanceof Error ? error.message : 'Provider request failed';
        }
        const status = lastError ? 'failed' : 'succeeded';
        await repository.recordAttempt(tx, {
          certificateId: cert.id, channel: job.channel, attemptCount: job.attempt, status, lastError,
        });
        const followups = [
          outgoing('delivery.status_updated', {
            certNumber: cert.certNumber, batchId: cert.batchId, candidateId: cert.candidateId,
            channel: job.channel, attempt: job.attempt, status,
            willRetry: Boolean(lastError) && job.attempt < maxAttempts,
            willFallback: Boolean(lastError) && job.attempt === maxAttempts && job.channel === 'whatsapp',
          }, event.correlationId),
        ];
        if (lastError && job.attempt < maxAttempts) {
          followups.push(outgoing(retryRoutingKey(deliveryQueue, job.attempt - 1), { ...job, attempt: job.attempt + 1 }, event.correlationId));
        } else if (lastError && job.channel === 'whatsapp') {
          followups.push(outgoing(deliveryQueue, { ...job, channel: 'sms', attempt: 1 }, event.correlationId));
        }
        await repository.outbox(tx, followups);
      });
    },
  };
}
