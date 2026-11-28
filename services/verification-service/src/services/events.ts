import { maskCandidateName } from '@skillpass/shared';
import { z } from 'zod';

export const certificateNumber = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const webhookQueue = 'verification.partner_webhook';
const dateTime = z.iso.datetime({ offset: true });
const eventType = z.enum(['certificate.issued', 'certificate.revoked', 'certificate.replaced']);
export const envelope = z.object({
  eventId: z.uuid(), eventType: z.string(), correlationId: z.string().min(1).max(128),
  occurredAt: dateTime, payload: z.unknown(),
});
export const certificateEvents = eventType.options;

const issue = z.object({
  certNumber: certificateNumber,
  candidateNameMasked: z.string().min(1).max(600).optional(),
  candidateName: z.string().min(1).max(160).optional(),
  courseName: z.string().min(1).max(160),
  issuedAt: dateTime,
  ruleVersion: z.number().int().positive(),
  sha256Hash: z.string().regex(/^[a-f0-9]{64}$/i).toLowerCase(),
  replacesCertNumber: certificateNumber.optional(),
  replacedByCertNumber: certificateNumber.optional(),
}).refine(item => item.candidateNameMasked || item.candidateName, 'Certificate needs a masked candidate name');
const revoke = z.object({ certNumber: certificateNumber, revokedAt: dateTime.optional() });
export const webhookJob = z.object({ deliveryId: z.uuid(), attempt: z.number().int().positive(), notice: z.object({
  eventId: z.uuid(), eventType: z.enum(['certificate.revoked', 'certificate.replaced']),
  certNumber: certificateNumber, replacedByCertNumber: certificateNumber.optional(), occurredAt: dateTime,
}) });

export type WebhookNotice = z.output<typeof webhookJob>['notice'];

export function verifiedMask(value: string) {
  const maskToken = /^(?:\p{L}|\p{N})\p{M}*\*{3}$/u;
  return value.split(' ').every(word => maskToken.test(word)) ? value : maskCandidateName(value);
}

export function certificateEvent(raw: unknown) {
  const root = envelope.parse(raw);
  const kind = eventType.parse(root.eventType);
  if (kind === 'certificate.revoked') {
    return { ...root, kind, ...revoke.parse(root.payload) };
  }
  const payload = issue.parse(root.payload);
  const newNumber = payload.replacedByCertNumber ?? payload.certNumber;
  const oldNumber = payload.replacesCertNumber ?? (payload.replacedByCertNumber ? payload.certNumber : undefined);
  if (kind === 'certificate.replaced' && (!oldNumber || oldNumber === newNumber)) throw new Error('Replacement needs distinct certificate numbers');
  return {
    ...root, kind, certNumber: newNumber, oldNumber,
    fields: {
      candidateNameMasked: payload.candidateNameMasked ? verifiedMask(payload.candidateNameMasked) : maskCandidateName(payload.candidateName!),
      courseName: payload.courseName, issuedAt: new Date(payload.issuedAt), ruleVersion: payload.ruleVersion, sha256Hash: payload.sha256Hash,
    },
  };
}

export type CertificateEvent = ReturnType<typeof certificateEvent>;
