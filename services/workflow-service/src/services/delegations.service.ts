import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../http/errors.js';
import { officerRoles, reviewsRepository } from '../repositories/reviews.repository.js';
import { audit, transaction } from '../repositories/transactions.js';
import type { Actor } from '../repositories/users.repository.js';

export function delegationsService(prisma: PrismaClient) {
  const reviews = reviewsRepository(prisma);
  return {
    list: reviews.listDelegations,
    listOfficers: reviews.listOfficers,
    create(actor: Actor, toOfficerId: string, startsAt: Date, endsAt: Date, correlationId: string) {
      return transaction(prisma, async tx => {
        await reviews.lockOfficer(tx, actor.id);
        const colleague = await reviews.officer(tx, toOfficerId);
        if (!colleague || !officerRoles.some(role => role === colleague.role) || actor.id === colleague.id) {
          throw new AppError(400, 'INVALID_DELEGATE', 'Select another officer as delegate');
        }
        if (actor.role === 'district_officer' && (!actor.districtId ||
            (colleague.role === 'district_officer' && actor.districtId !== colleague.districtId))) {
          throw new AppError(403, 'INVALID_DISTRICT', 'District officer delegations must respect district assignment');
        }
        if (startsAt >= endsAt || endsAt <= new Date()) {
          throw new AppError(400, 'INVALID_PERIOD', 'Delegation must end after it starts and in the future');
        }
        if (await reviews.overlap(tx, actor.id, startsAt, endsAt)) {
          throw new AppError(409, 'OVERLAPPING_DELEGATION', 'An active delegation already covers part of that period');
        }
        const delegation = await reviews.createDelegation(tx, actor.id, toOfficerId, startsAt, endsAt);
        await audit(tx, actor.id, 'delegation.created', 'delegation', delegation.id, correlationId, {
          toOfficerId, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
        });
        return delegation;
      });
    },
  };
}
