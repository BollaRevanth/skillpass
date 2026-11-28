import type { ApprovalStage, Prisma, PrismaClient, UserRole } from '../generated/prisma/client.js';
import { activeDelegation, roleAtStage } from './batches.repository.js';
import type { Actor } from './users.repository.js';

export const officerRoles = ['district_officer', 'quality_officer', 'state_office'] as const;

export function reviewsRepository(prisma: PrismaClient) {
  return {
    votes: (tx: Prisma.TransactionClient, batchId: string, stage: ApprovalStage) => tx.approvalVote.findMany({
      where: { batchId, stage }, select: { officerId: true, representedOfficerId: true, decision: true },
    }),
    addVote: (tx: Prisma.TransactionClient, data: Prisma.ApprovalVoteUncheckedCreateInput) => tx.approvalVote.create({ data }),
    clearVotes: (tx: Prisma.TransactionClient, batchId: string) => tx.approvalVote.deleteMany({ where: { batchId } }),
    requestFix: (tx: Prisma.TransactionClient, batchId: string, requestedBy: string, stage: ApprovalStage, reason: string) =>
      tx.correctionRequest.create({ data: { batchId, requestedBy, stage, reason } }),
    resolveFixes: (tx: Prisma.TransactionClient, batchId: string, now: Date) => tx.correctionRequest.updateMany({
      where: { batchId, status: 'open' }, data: { status: 'resolved', resolvedAt: now },
    }),
    async reviewerSeats(tx: Prisma.TransactionClient, actor: Actor, stage: ApprovalStage, districtId: string | null, now: Date) {
      if (stage === 'district_review' && !districtId) return [];
      const stageRole = roleAtStage[stage];
      const where = { role: stageRole, ...(stage === 'district_review' ? { districtId } : {}) };
      const outgoing = await tx.delegation.findFirst({ where: { fromOfficerId: actor.id, ...activeDelegation(now) } });
      const incoming = await tx.delegation.findMany({
        where: { toOfficerId: actor.id, fromOfficer: where, ...activeDelegation(now) },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], select: { id: true, fromOfficerId: true },
      });
      const native = !outgoing && actor.role === stageRole && (stage !== 'district_review' || actor.districtId === districtId);
      return [
        ...(native ? [{ officerId: actor.id, delegationId: null }] : []),
        ...incoming.map(item => ({ officerId: item.fromOfficerId, delegationId: item.id })),
      ];
    },
    async pickReviewer(
      tx: Prisma.TransactionClient, role: UserRole, districtId: string | null, now: Date,
      excludedActors: string[] = [], excludedSeats: string[] = [], preferredPrincipal?: string | null,
    ) {
      if (role === 'district_officer' && !districtId) return null;
      const principals = await tx.user.findMany({
        where: { role, ...(role === 'district_officer' ? { districtId } : {}), id: { notIn: excludedSeats } },
        select: {
          id: true,
          delegationsFrom: { where: activeDelegation(now), orderBy: { startsAt: 'asc' }, take: 1, select: { toOfficerId: true } },
        },
        orderBy: { email: 'asc' },
      });
      const preferred = principals.find(item => item.id === preferredPrincipal)?.delegationsFrom[0]?.toOfficerId;
      if (preferred && !excludedActors.includes(preferred)) return preferred;
      for (const principal of principals) {
        const assignee = principal.delegationsFrom[0]?.toOfficerId ?? principal.id;
        if (!excludedActors.includes(assignee)) return assignee;
      }
      return null;
    },
    listDelegations: (actor: Actor) => prisma.delegation.findMany({
      where: { OR: [{ fromOfficerId: actor.id }, { toOfficerId: actor.id }] },
      take: 100, orderBy: { startsAt: 'desc' },
    }),
    listOfficers: (actor: Actor) => prisma.user.findMany({
      where: {
        id: { not: actor.id }, role: { in: [...officerRoles] },
        ...(actor.role === 'district_officer' ? {
          OR: [{ role: { not: 'district_officer' } }, { districtId: actor.districtId }],
        } : {}),
      },
      select: { id: true, name: true, role: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 100,
    }),
    async lockOfficer(tx: Prisma.TransactionClient, id: string) {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    },
    officer: (tx: Prisma.TransactionClient, id: string) => tx.user.findUnique({
      where: { id }, select: { id: true, role: true, districtId: true },
    }),
    overlap: (tx: Prisma.TransactionClient, id: string, startsAt: Date, endsAt: Date) => tx.delegation.findFirst({
      where: { fromOfficerId: id, active: true, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
    }),
    createDelegation: (tx: Prisma.TransactionClient, fromOfficerId: string, toOfficerId: string, startsAt: Date, endsAt: Date) =>
      tx.delegation.create({ data: { fromOfficerId, toOfficerId, startsAt, endsAt } }),
  };
}
