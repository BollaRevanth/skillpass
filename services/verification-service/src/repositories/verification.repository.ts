import type { Prisma, PrismaClient, VerificationRecord } from '../generated/prisma/client.js';
import type { CertificateEvent } from '../services/events.js';

export type VerificationTx = Prisma.TransactionClient;

export function verificationRepository(prisma: PrismaClient) {
  return {
    transaction<T>(work: (tx: VerificationTx) => Promise<T>, timeout = 15000) {
      return prisma.$transaction(work, { maxWait: 5000, timeout });
    },
    async revision(tx: VerificationTx, writable: boolean) {
      const rows = writable
        ? await tx.$queryRaw<{ revision: bigint }[]>`SELECT revision FROM verification_projection_state WHERE id = 1 FOR UPDATE`
        : await tx.$queryRaw<{ revision: bigint }[]>`SELECT revision FROM verification_projection_state WHERE id = 1 FOR SHARE`;
      if (!rows[0]) throw new Error('Verification revision row is missing');
      return rows[0].revision.toString();
    },
    advanceRevision: (tx: VerificationTx) => tx.verificationProjectionState.update({
      where: { id: 1 }, data: { revision: { increment: 1 } },
    }),
    async append(tx: VerificationTx, event: CertificateEvent, value: Prisma.InputJsonObject, rawEnvelope: string) {
      await tx.verificationEventLog.create({
        data: { eventId: event.eventId, eventType: event.kind, envelope: value, rawEnvelope },
      });
      return (await tx.processedEvent.createMany({ data: { eventId: event.eventId }, skipDuplicates: true })).count > 0;
    },
    async project(tx: VerificationTx, event: CertificateEvent) {
      if (event.kind === 'certificate.revoked') {
        const fields = { status: 'revoked' as const, revokedAt: new Date(event.revokedAt ?? event.occurredAt) };
        await tx.verificationRecord.upsert({
          where: { certNumber: event.certNumber }, create: { certNumber: event.certNumber, ...fields }, update: fields,
        });
        return [event.certNumber];
      }
      await tx.verificationRecord.upsert({
        where: { certNumber: event.certNumber },
        create: { certNumber: event.certNumber, status: 'active', ...event.fields },
        // A publication that arrives after a tombstone supplies metadata without reviving it.
        update: event.fields,
      });
      if (event.kind === 'certificate.replaced' && event.oldNumber) {
        const replacement = { status: 'replaced' as const, replacedByCertNumber: event.certNumber };
        await tx.verificationRecord.upsert({
          where: { certNumber: event.oldNumber }, create: { certNumber: event.oldNumber, ...replacement }, update: replacement,
        });
        return [event.oldNumber, event.certNumber];
      }
      return [event.certNumber];
    },
    records: (tx: VerificationTx, numbers: string[]) => tx.$queryRaw<VerificationRecord[]>`
      SELECT cert_number AS "certNumber", status, candidate_name_masked AS "candidateNameMasked", course_name AS "courseName",
        issued_at AS "issuedAt", revoked_at AS "revokedAt", replaced_by_cert_number AS "replacedByCertNumber",
        rule_version AS "ruleVersion", sha256_hash AS "sha256Hash"
      FROM verification_records WHERE cert_number = ANY(${numbers}::text[])
    `,
    partner: (keyHash: string) => prisma.partnerApiKey.findUnique({
      where: { keyHash }, select: { partnerId: true, rateLimitPerMinute: true },
    }),
    lookups: (tx: VerificationTx, partnerId: string, numbers: string[]) =>
      tx.partnerLookup.createMany({ data: numbers.map(certNumber => ({ partnerId, certNumber })) }),
    interestedPartners: (tx: VerificationTx, certNumber: string) => tx.partnerApiKey.findMany({
      where: { lookups: { some: { certNumber } }, webhookUrl: { not: null }, webhookSecret: { not: null } },
      select: { partnerId: true },
    }),
    async lockWebhook(tx: VerificationTx, id: string) {
      await tx.$queryRaw`SELECT id FROM webhook_deliveries WHERE id = ${id}::uuid FOR UPDATE`;
      return tx.webhookDelivery.findUnique({ where: { id }, include: { partner: true } });
    },
    truncate: (tx: VerificationTx) => tx.$executeRaw`TRUNCATE TABLE verification_records`,
    logPage: (tx: VerificationTx, after: bigint) => tx.verificationEventLog.findMany({
      where: { sequence: { gt: after } }, orderBy: { sequence: 'asc' }, take: 250,
      select: { sequence: true, eventId: true, envelope: true },
    }),
  };
}
