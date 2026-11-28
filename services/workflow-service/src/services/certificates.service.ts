import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../http/errors.js';
import { certificatesRepository } from '../repositories/certificates.repository.js';
import { audit, enqueue, transaction } from '../repositories/transactions.js';
import type { Actor } from '../repositories/users.repository.js';

export function certificatesService(prisma: PrismaClient) {
  const certificates = certificatesRepository(prisma);
  return {
    revoke(actor: Actor, certNumber: string, reason: string, correlationId: string) {
      return transaction(prisma, async tx => {
        const certificate = await certificates.lock(tx, certNumber);
        if (!certificate) throw new AppError(404, 'CERTIFICATE_NOT_FOUND', 'Certificate not found');
        if (certificate.status !== 'active') throw new AppError(409, 'CERTIFICATE_INACTIVE', 'Certificate is no longer active');
        const { candidateId, batchId } = certificate;
        const revokedAt = new Date().toISOString();
        await certificates.revoke(tx, certNumber);
        const event = await enqueue(tx, 'certificate.revoked', {
          certNumber, candidateId, batchId, status: 'revocation_requested', reason, revokedBy: actor.id, revokedAt,
        }, correlationId);
        await audit(tx, actor.id, 'certificate.revocation_requested', 'certificate', event.id, correlationId, {
          certNumber, batchId, reason,
        });
        return { certNumber, status: 'revocation_requested', eventId: event.id };
      });
    },
    listCorrections(actor: Actor, limit: number, offset: number) {
      return certificates.listCorrections(actor.role === 'candidate' ? actor.id : undefined, limit, offset);
    },
    requestCorrection(
      actor: Actor, input: { certNumber: string; correctedName: string; reason: string }, correlationId: string,
    ) {
      return transaction(prisma, async tx => {
        const certificate = await certificates.lock(tx, input.certNumber);
        if (certificate?.candidateId !== actor.id) throw new AppError(404, 'CERTIFICATE_NOT_FOUND', 'Certificate not found');
        if (certificate.status !== 'active') throw new AppError(409, 'CERTIFICATE_INACTIVE', 'Certificate is no longer active');
        if (await certificates.openCorrection(tx, input.certNumber)) {
          throw new AppError(409, 'CORRECTION_EXISTS', 'This certificate already has a pending or approved correction');
        }
        const correction = await certificates.createCorrection(tx, { ...input, candidateId: actor.id });
        await audit(tx, actor.id, 'certificate.correction_requested', 'certificate_correction', correction.id, correlationId, {
          certNumber: input.certNumber,
        });
        return correction;
      });
    },
    decideCorrection(actor: Actor, id: string, decision: 'approve' | 'reject', reason: string | undefined, correlationId: string) {
      return transaction(prisma, async tx => {
        const initial = await certificates.correction(tx, id);
        if (!initial) throw new AppError(404, 'CORRECTION_NOT_FOUND', 'Correction request not found');
        const certificate = await certificates.lock(tx, initial.certNumber);
        const correction = await certificates.correction(tx, id);
        if (!correction || correction.status !== 'pending') throw new AppError(409, 'CORRECTION_DECIDED', 'Correction was already decided');
        if (decision === 'approve' && certificate?.status !== 'active') {
          throw new AppError(409, 'CERTIFICATE_INACTIVE', 'Certificate is no longer active');
        }
        const updated = await certificates.decideCorrection(tx, id, {
          status: decision === 'approve' ? 'approved' : 'rejected',
          decisionReason: reason, decidedAt: new Date(), decidedBy: actor.id,
        });
        await audit(tx, actor.id, 'certificate.correction_' + updated.status, 'certificate_correction', id, correlationId, {
          certNumber: correction.certNumber, reason: reason ?? null,
        });
        if (decision === 'approve' && certificate) {
          await enqueue(tx, 'certificate.correction_approved', {
            correctionId: id, certNumber: correction.certNumber, candidateId: correction.candidateId,
            batchId: certificate.batchId, status: 'approved', correctedName: correction.correctedName, approvedBy: actor.id,
          }, correlationId);
        }
        return updated;
      });
    },
  };
}
