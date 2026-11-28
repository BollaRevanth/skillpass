import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export function certificatesRepository(prisma: PrismaClient) {
  return {
    transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
      return prisma.$transaction(work, { maxWait: 5000, timeout: 15000 });
    },
    lookup: (certNumber: string) => prisma.certificate.findUnique({ where: { certNumber } }),
    list: (candidateId: string | undefined, limit: number, offset: number) => prisma.certificate.findMany({
      where: { candidateId }, take: limit, skip: offset,
      orderBy: [{ issuedAt: 'desc' }, { certNumber: 'asc' }],
      select: {
        certNumber: true, candidateName: true, courseName: true, status: true, issuedAt: true,
        ruleVersion: true, replacesCertNumber: true, replacedByCertNumber: true,
      },
    }),
    async lockCandidateCourse(tx: Prisma.TransactionClient, candidateId: string, courseId: string) {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${candidateId + ':' + courseId}, 0))`;
    },
    async lockCertificate(tx: Prisma.TransactionClient, certNumber: string) {
      await tx.$queryRaw`SELECT id FROM certificates WHERE cert_number = ${certNumber} FOR UPDATE`;
      return tx.certificate.findUnique({ where: { certNumber } });
    },
    async claim(tx: Prisma.TransactionClient, id: string) {
      return (await tx.processedEvent.createMany({ data: { eventId: id }, skipDuplicates: true })).count > 0;
    },
    active: (tx: Prisma.TransactionClient, candidateId: string, courseId: string) =>
      tx.certificate.findFirst({ where: { candidateId, courseId, status: 'active' } }),
    original: (tx: Prisma.TransactionClient, batchId: string, candidateId: string) =>
      tx.certificate.findFirst({ where: { batchId, candidateId, replacesCertNumber: null } }),
    create: (tx: Prisma.TransactionClient, data: Prisma.CertificateCreateInput) => tx.certificate.create({ data }),
    replace: (tx: Prisma.TransactionClient, id: string, certNumber: string) => tx.certificate.update({
      where: { id }, data: { status: 'replaced', replacedByCertNumber: certNumber },
    }),
    revoke: (tx: Prisma.TransactionClient, id: string, revokedAt: Date) => tx.certificate.update({
      where: { id }, data: { status: 'revoked', revokedAt },
    }),
    recordAttempt: (tx: Prisma.TransactionClient, data: Prisma.DeliveryAttemptUncheckedCreateInput) =>
      tx.deliveryAttempt.create({ data }),
    outbox: (tx: Prisma.TransactionClient, data: Prisma.OutboxEventCreateManyInput[]) => tx.outboxEvent.createMany({ data }),
  };
}
