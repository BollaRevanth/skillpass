import { z } from 'zod';

export const certificateNumber = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const uuid = z.uuid();
const dateTime = z.iso.datetime({ offset: true });
export const envelope = z.object({
  eventId: uuid,
  eventType: z.string(),
  occurredAt: dateTime,
  correlationId: z.string().min(1).max(128),
  payload: z.unknown(),
});
const candidate = z.object({
  candidateId: uuid,
  candidateName: z.string().min(1).max(160),
  candidateEmail: z.email().optional(),
  candidatePhone: z.string().regex(/^\+?[0-9]{7,20}$/).optional(),
});
const batch = z.object({
  batchId: uuid,
  courseId: uuid,
  courseName: z.string().min(1).max(160),
  ruleVersionId: uuid,
  ruleVersion: z.number().int().positive(),
});
export const approvedBatch = batch.extend({ candidates: z.array(candidate).max(2000) });
export const generateJob = batch.extend(candidate.shape).extend({ approvedAt: dateTime });
export const deliveryJob = z.object({
  certNumber: certificateNumber, channel: z.enum(['whatsapp', 'sms']), attempt: z.number().int().min(1).max(4),
});
export const revokeCommand = z.object({ certNumber: certificateNumber, revokedAt: dateTime.optional() });
export const correctionCommand = z.object({
  certNumber: certificateNumber, correctedName: z.string().trim().min(1).max(160), correctionId: uuid,
});
