import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export function certificatesRepository(prisma: PrismaClient) {
  return {
    lookup: (certNumber: string) => prisma.workflowCertificate.findUnique({ where: { certNumber } }),
    async lock(tx: Prisma.TransactionClient, certNumber: string) {
      const rows = await tx.$queryRaw<{ cert_number: string }[]>`
        SELECT cert_number FROM workflow_certificates WHERE cert_number = ${certNumber} FOR UPDATE
      `;
      if (!rows[0]) return null;
      return tx.workflowCertificate.findUnique({ where: { certNumber } });
    },
    revoke: (tx: Prisma.TransactionClient, certNumber: string) => tx.workflowCertificate.update({
      where: { certNumber }, data: { status: 'revocation_requested' },
    }),
    async project(
      tx: Prisma.TransactionClient, eventId: string, cert: { certNumber: string; candidateId: string; batchId: string },
      replaces?: string,
    ) {
      const { count } = await tx.workflowInboxEvent.createMany({ data: { id: eventId }, skipDuplicates: true });
      if (!count) return;
      if (replaces && replaces !== cert.certNumber) {
        await tx.workflowCertificate.upsert({
          where: { certNumber: replaces },
          create: { ...cert, certNumber: replaces, status: 'replaced' },
          update: { status: 'replaced' },
        });
      }
      await tx.workflowCertificate.upsert({
        where: { certNumber: cert.certNumber }, create: cert, update: {},
      });
    },
    listCorrections: (candidateId: string | undefined, limit: number, offset: number) => prisma.certificateCorrection.findMany({
      where: { candidateId }, take: limit, skip: offset, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
    correction: (tx: Prisma.TransactionClient, id: string) => tx.certificateCorrection.findUnique({ where: { id } }),
    openCorrection: (tx: Prisma.TransactionClient, certNumber: string) => tx.certificateCorrection.findFirst({
      where: { certNumber, status: { in: ['pending', 'approved'] } },
    }),
    createCorrection: (tx: Prisma.TransactionClient, data: Prisma.CertificateCorrectionUncheckedCreateInput) =>
      tx.certificateCorrection.create({ data }),
    decideCorrection: (tx: Prisma.TransactionClient, id: string, data: Prisma.CertificateCorrectionUncheckedUpdateInput) =>
      tx.certificateCorrection.update({ where: { id }, data }),
  };
}
