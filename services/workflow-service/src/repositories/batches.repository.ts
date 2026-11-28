import type { ApprovalStage, BatchStatus, Prisma, PrismaClient, UserRole } from '../generated/prisma/client.js';
import type { BatchRow } from '../services/batch-input.js';
import type { Actor } from './users.repository.js';

export const roleAtStage = {
  district_review: 'district_officer',
  quality_review: 'quality_officer',
  state_review: 'state_office',
} as const satisfies Record<ApprovalStage, UserRole>;

export function isReviewStage(status: BatchStatus): status is ApprovalStage {
  return Object.hasOwn(roleAtStage, status);
}

const reviewContext = {
  centre: { select: { districtId: true } },
  _count: { select: { candidates: true } },
} as const;

export type BatchContext = Prisma.BatchGetPayload<{ include: typeof reviewContext }>;

export function activeDelegation(now: Date) {
  return { active: true, startsAt: { lte: now }, endsAt: { gt: now } };
}

function reviewerScope(role: UserRole, districtId: string | null): Prisma.BatchWhereInput {
  switch (role) {
    case 'district_officer':
      return districtId ? { centre: { districtId } } : { id: { in: [] } };
    case 'quality_officer':
      return { status: { in: ['quality_review', 'state_review', 'approved', 'returned', 'rejected'] } };
    case 'state_office':
      return {};
    default:
      return { id: { in: [] } };
  }
}

export function batchesRepository(prisma: PrismaClient) {
  return {
    async accessFilter(actor: Actor): Promise<Prisma.BatchWhereInput> {
      if (actor.role === 'state_office') return {};
      if (actor.role === 'centre') return { centreId: actor.id };
      if (actor.role === 'candidate') return { candidates: { some: { candidateId: actor.id } } };
      const incoming = await prisma.delegation.findMany({
        where: { toOfficerId: actor.id, ...activeDelegation(new Date()) },
        select: { fromOfficer: { select: { role: true, districtId: true } } },
      });
      const delegated = incoming.flatMap(({ fromOfficer }) => {
        const stage = Object.entries(roleAtStage).find(([, role]) => role === fromOfficer.role)?.[0] as ApprovalStage | undefined;
        return stage ? [{ AND: [{ status: stage }, reviewerScope(fromOfficer.role, fromOfficer.districtId)] }] : [];
      });
      return { OR: [reviewerScope(actor.role, actor.districtId), ...delegated] };
    },
    list: (where: Prisma.BatchWhereInput, limit: number, offset: number) => prisma.batch.findMany({
      where, take: limit, skip: offset, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { _count: { select: { candidates: true } } },
    }),
    detail: (id: string, where: Prisma.BatchWhereInput, candidateId?: string) => prisma.batch.findFirst({
      where: { AND: [{ id }, where] },
      include: {
        ruleVersion: { include: { course: { select: { name: true, code: true } } } },
        candidates: { where: { candidateId }, orderBy: { id: 'asc' }, include: { candidate: { select: { name: true, email: true } } } },
        votes: { orderBy: { createdAt: 'asc' } },
        correctionRequests: { orderBy: { createdAt: 'asc' } },
      },
    }),
    status: (id: string) => prisma.batch.findUnique({ where: { id }, select: { status: true } }),
    async lock(tx: Prisma.TransactionClient, id: string) {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM batches WHERE id = ${id}::uuid FOR UPDATE`;
      if (!rows[0]) return null;
      return tx.batch.findUnique({ where: { id }, include: reviewContext });
    },
    async lockOverdue(tx: Prisma.TransactionClient) {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM batches
        WHERE sla_deadline <= now() AND status IN ('district_review', 'quality_review', 'state_review')
        ORDER BY sla_deadline, id LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!rows[0]) return null;
      return tx.batch.findUnique({ where: { id: rows[0].id }, include: reviewContext });
    },
    findCandidates: (tx: Prisma.TransactionClient, rows: BatchRow[]) =>
      tx.user.findMany({ where: { email: { in: rows.map(row => row.candidateEmail) } }, select: { id: true, email: true, role: true } }),
    provisionCandidates: (tx: Prisma.TransactionClient, rows: BatchRow[]) => tx.user.createMany({
      skipDuplicates: true,
      data: rows.map(row => ({ email: row.candidateEmail, name: row.candidateName, role: 'candidate' })),
    }),
    addCandidates: (tx: Prisma.TransactionClient, data: Prisma.BatchCandidateCreateManyInput[]) =>
      tx.batchCandidate.createMany({ data }),
    removeCandidates: (tx: Prisma.TransactionClient, batchId: string) => tx.batchCandidate.deleteMany({ where: { batchId } }),
    pinnedRules: (tx: Prisma.TransactionClient, id: string) => tx.courseRuleVersion.findUniqueOrThrow({ where: { id } }),
    create: (tx: Prisma.TransactionClient, centreId: string, courseId: string, ruleVersionId: string) =>
      tx.batch.create({ data: { centreId, courseId, ruleVersionId } }),
    update: (tx: Prisma.TransactionClient, id: string, data: Prisma.BatchUncheckedUpdateInput) =>
      tx.batch.update({ where: { id }, data }),
    candidate: (tx: Prisma.TransactionClient, batchId: string, candidateId: string) => tx.batchCandidate.findUnique({
      where: { batchId_candidateId: { batchId, candidateId } },
    }),
    override: (tx: Prisma.TransactionClient, id: string, actorId: string, reason: string) => tx.batchCandidate.update({
      where: { id }, data: { qualified: true, overrideFlag: true, overrideReason: reason, overriddenBy: actorId },
    }),
    approvedCandidates: (tx: Prisma.TransactionClient, batchId: string) => tx.batch.findUniqueOrThrow({
      where: { id: batchId },
      select: {
        ruleVersion: { select: { version: true, course: { select: { name: true } } } },
        candidates: {
          where: { qualified: true },
          orderBy: { candidateId: 'asc' },
          select: { candidate: { select: { id: true, name: true, email: true } }, overrideFlag: true },
        },
      },
    }),
    audience: (id: string, candidateIds: string[]) => prisma.batch.findUnique({
      where: { id },
      select: {
        centreId: true, assignedOfficerId: true, status: true, centre: { select: { districtId: true } },
        candidates: { where: { candidateId: { in: candidateIds } }, select: { candidateId: true } },
      },
    }),
    audienceDelegates: (stage: ApprovalStage, districtId: string | null) => prisma.delegation.findMany({
      where: { ...activeDelegation(new Date()), fromOfficer: {
        role: roleAtStage[stage], ...(stage === 'district_review' ? { districtId } : {}),
      } },
      select: { toOfficerId: true },
    }),
  };
}
