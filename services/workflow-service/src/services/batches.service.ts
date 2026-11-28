import { getCorrelationId } from '@skillpass/shared';
import type { ApprovalStage, BatchStatus, Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppError, BatchInputError } from '../http/errors.js';
import { rulesSchema, type decisionSchema } from '../http/validation.js';
import { batchesRepository, isReviewStage, roleAtStage, type BatchContext } from '../repositories/batches.repository.js';
import { coursesRepository } from '../repositories/courses.repository.js';
import { reviewsRepository } from '../repositories/reviews.repository.js';
import { audit, enqueue, transaction } from '../repositories/transactions.js';
import type { Actor } from '../repositories/users.repository.js';
import { evaluate, type BatchRow } from './batch-input.js';
import type { z } from 'zod';

export function batchesService(prisma: PrismaClient, slaMs: number) {
  const batches = batchesRepository(prisma);
  const courses = coursesRepository(prisma);
  const reviews = reviewsRepository(prisma);

  async function locked(tx: Prisma.TransactionClient, id: string) {
    const batch = await batches.lock(tx, id);
    if (!batch) throw new AppError(404, 'BATCH_NOT_FOUND', 'Batch not found');
    return batch;
  }

  function requireCentre(batch: BatchContext, actor: Actor) {
    if (batch.centreId !== actor.id) throw new AppError(404, 'BATCH_NOT_FOUND', 'Batch not found');
    if (!batch.centre.districtId) throw new AppError(409, 'DISTRICT_REQUIRED', 'The training centre needs a district');
  }

  async function evaluateRows(tx: Prisma.TransactionClient, batchId: string, rows: BatchRow[], ruleJson: unknown) {
    const rules = rulesSchema.parse(ruleJson);
    // Process shared email keys in a stable order when multiple centres upload overlapping rosters.
    await batches.provisionCandidates(tx, [...rows].sort((a, b) => a.candidateEmail.localeCompare(b.candidateEmail)));
    const users = new Map((await batches.findCandidates(tx, rows)).map(user => [user.email, user]));
    const errors: BatchInputError['issues'] = [];
    const evaluations = rows.flatMap((row, index) => {
      const user = users.get(row.candidateEmail);
      if (user?.role !== 'candidate') {
        errors.push({ row: index + 1, field: 'candidateEmail', reason: 'Email is already used by a non-candidate account' });
        return [];
      }
      const ruleEvaluationJson = evaluate(rules, row);
      return [{
        batchId, candidateId: user.id, attendance: row.attendance, marks: row.marks,
        practicalMarks: row.practicalMarks ?? null, qualified: ruleEvaluationJson.qualified, ruleEvaluationJson,
      }];
    });
    if (errors.length) throw new BatchInputError(errors);
    await batches.addCandidates(tx, evaluations);
    return { candidateCount: evaluations.length, qualifiedCount: evaluations.filter(item => item.qualified).length };
  }

  async function enterStage(tx: Prisma.TransactionClient, batch: BatchContext, stage: ApprovalStage, now: Date) {
    const assignedOfficerId = await reviews.pickReviewer(tx, roleAtStage[stage], batch.centre.districtId, now);
    return batches.update(tx, batch.id, {
      status: stage, assignedOfficerId, slaReassignments: 0, slaDeadline: new Date(now.getTime() + slaMs),
    });
  }

  function changed(
    tx: Prisma.TransactionClient, batchId: string, status: BatchStatus, correlationId: string, extra: Prisma.InputJsonObject = {},
  ) {
    return enqueue(tx, 'batch.status_updated', { batchId, status, ...extra }, correlationId);
  }

  return {
    async list(actor: Actor, limit: number, offset: number, assignedToMe: boolean, reviewOnly: boolean) {
      const access = await batches.accessFilter(actor);
      const filters: Prisma.BatchWhereInput[] = [access];
      if (reviewOnly) filters.push({ status: { in: ['district_review', 'quality_review', 'state_review'] } });
      if (!assignedToMe) return batches.list({ AND: filters }, limit, offset);
      const grants = await reviews.listDelegations(actor);
      const now = new Date();
      const principals = grants.filter(grant => grant.toOfficerId === actor.id && grant.active &&
        grant.startsAt <= now && grant.endsAt > now).map(grant => grant.fromOfficerId);
      return batches.list({ AND: [...filters, { assignedOfficerId: { in: [actor.id, ...principals] } }] }, limit, offset);
    },
    async detail(actor: Actor, id: string) {
      const batch = await batches.detail(id, await batches.accessFilter(actor), actor.role === 'candidate' ? actor.id : undefined);
      if (!batch) throw new AppError(404, 'BATCH_NOT_FOUND', 'Batch not found');
      if (actor.role === 'candidate') {
        const { votes: _votes, correctionRequests: _requests, ...candidateView } = batch;
        return candidateView;
      }
      return batch;
    },
    upload(actor: Actor, courseId: string, rows: BatchRow[], correlationId: string) {
      if (!actor.districtId) throw new AppError(409, 'DISTRICT_REQUIRED', 'The training centre needs a district');
      return transaction(prisma, async tx => {
        const rule = await courses.latest(tx, courseId);
        if (!rule) throw new AppError(404, 'COURSE_NOT_FOUND', 'Course or initial rules not found');
        const batch = await batches.create(tx, actor.id, courseId, rule.id);
        const counts = await evaluateRows(tx, batch.id, rows, rule.rules);
        await audit(tx, actor.id, 'batch.created', 'batch', batch.id, correlationId, { ruleVersionId: rule.id, ...counts });
        await changed(tx, batch.id, batch.status, correlationId);
        return { ...batch, ...counts };
      });
    },
    submit(actor: Actor, id: string, correlationId: string) {
      return transaction(prisma, async tx => {
        const batch = await locked(tx, id);
        requireCentre(batch, actor);
        if (batch.status !== 'draft') throw new AppError(409, 'INVALID_STAGE', 'Only draft batches can be submitted');
        const next = await enterStage(tx, batch, 'district_review', new Date());
        await audit(tx, actor.id, 'batch.submitted', 'batch', id, correlationId, { assignedOfficerId: next.assignedOfficerId });
        await changed(tx, id, next.status, correlationId);
        return next;
      });
    },
    resubmit(actor: Actor, id: string, courseId: string | undefined, rows: BatchRow[], correlationId: string) {
      return transaction(prisma, async tx => {
        const batch = await locked(tx, id);
        requireCentre(batch, actor);
        if (batch.status !== 'returned') throw new AppError(409, 'INVALID_STAGE', 'Only returned batches can be resubmitted');
        if (courseId && courseId !== batch.courseId) throw new AppError(409, 'COURSE_LOCKED', 'The batch course is locked');
        const pinned = await batches.pinnedRules(tx, batch.ruleVersionId);
        await batches.removeCandidates(tx, id);
        const counts = await evaluateRows(tx, id, rows, pinned.rules);
        await reviews.clearVotes(tx, id);
        const now = new Date();
        await reviews.resolveFixes(tx, id, now);
        const next = await enterStage(tx, batch, 'district_review', now);
        await audit(tx, actor.id, 'batch.resubmitted', 'batch', id, correlationId, { ruleVersionId: pinned.id, ...counts });
        await changed(tx, id, next.status, correlationId);
        return { ...next, ...counts };
      });
    },
    async decide(actor: Actor, id: string, input: z.output<typeof decisionSchema>, correlationId: string) {
      const expected = input.stage ?? (await batches.status(id))?.status;
      return transaction(prisma, async tx => {
        const batch = await locked(tx, id);
        const stage = batch.status;
        if (!isReviewStage(stage) || stage !== expected) {
          throw new AppError(409, 'STAGE_CHANGED', 'The requested decision does not match the current review stage');
        }
        const now = new Date();
        const seats = await reviews.reviewerSeats(tx, actor, stage, batch.centre.districtId, now);
        if (!seats.length) throw new AppError(403, 'STAGE_FORBIDDEN', 'No active authority for this review stage');
        const priorVotes = await reviews.votes(tx, id, stage);
        const usedSeats = priorVotes.map(vote => vote.representedOfficerId ?? vote.officerId);
        const seat = seats.find(item => !usedSeats.includes(item.officerId));
        if (!seat || priorVotes.some(vote => vote.officerId === actor.id)) {
          throw new AppError(409, 'DUPLICATE_DECISION', 'This officer or represented seat has already voted at this stage');
        }
        const vote = await reviews.addVote(tx, {
          batchId: id, stage, officerId: actor.id, representedOfficerId: seat.officerId,
          decision: input.decision === 'return' ? 'return_for_correction' : input.decision, comment: input.reason,
        });
        await audit(tx, actor.id, 'batch.decision', 'batch', id, correlationId, {
          voteId: vote.id, stage, decision: input.decision, reason: input.reason ?? null,
          representedOfficerId: seat.officerId, delegationId: seat.delegationId,
        });

        if (input.decision !== 'approve') {
          if (input.decision === 'return') await reviews.requestFix(tx, id, actor.id, stage, input.reason!);
          const terminal = await batches.update(tx, id, {
            status: input.decision === 'return' ? 'returned' : 'rejected', assignedOfficerId: null, slaDeadline: null,
          });
          await changed(tx, id, terminal.status, correlationId, { stage });
          return terminal;
        }
        if (stage === 'district_review' && !priorVotes.some(existing => existing.decision === 'approve')) {
          const assignedOfficerId = await reviews.pickReviewer(tx, 'district_officer', batch.centre.districtId, now,
            [actor.id], [seat.officerId]);
          const pending = await batches.update(tx, id, { assignedOfficerId });
          await changed(tx, id, pending.status, correlationId, { approvals: 1 });
          return pending;
        }
        if (stage !== 'state_review') {
          const nextStage = stage === 'district_review' && batch._count.candidates >= 50 ? 'quality_review' : 'state_review';
          const next = await enterStage(tx, batch, nextStage, now);
          await changed(tx, id, next.status, correlationId, { stage });
          return next;
        }

        const approved = await batches.update(tx, id, { status: 'approved', assignedOfficerId: null, slaDeadline: null });
        const { ruleVersion, candidates } = await batches.approvedCandidates(tx, id);
        await enqueue(tx, 'batch.approved', {
          batchId: id, status: 'approved', centreId: batch.centreId, courseId: batch.courseId, courseName: ruleVersion.course.name,
          ruleVersionId: batch.ruleVersionId, ruleVersion: ruleVersion.version,
          candidates: candidates.map(({ candidate, overrideFlag }) => ({
            candidateId: candidate.id, candidateName: candidate.name, candidateEmail: candidate.email, overrideFlag,
          })),
        }, correlationId);
        return approved;
      });
    },
    override(actor: Actor, batchId: string, candidateId: string, reason: string, correlationId: string) {
      return transaction(prisma, async tx => {
        const batch = await locked(tx, batchId);
        if (batch.status !== 'state_review') throw new AppError(409, 'INVALID_STAGE', 'Overrides require state review');
        const candidate = await batches.candidate(tx, batchId, candidateId);
        if (!candidate) throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found in this batch');
        if (candidate.qualified !== false) throw new AppError(409, 'OVERRIDE_CONFLICT', 'Only non-qualifying candidates can be overridden');
        const updated = await batches.override(tx, candidate.id, actor.id, reason);
        await audit(tx, actor.id, 'batch.qualification_overridden', 'batch', batchId, correlationId, {
          candidateId, overrideReason: reason, overriddenBy: actor.id,
        });
        await changed(tx, batchId, batch.status, correlationId);
        return updated;
      });
    },
    async checkSla() {
      for (let index = 0; index < 25; index++) {
        const processed = await transaction(prisma, async tx => {
          const batch = await batches.lockOverdue(tx);
          if (!batch || !isReviewStage(batch.status)) return false;
          const stage = batch.status;
          const now = new Date();
          const votes = await reviews.votes(tx, batch.id, stage);
          const current = batch.assignedOfficerId ? [batch.assignedOfficerId] : [];
          const alternate = batch.slaReassignments === 0 ? await reviews.pickReviewer(
            tx, roleAtStage[stage], batch.centre.districtId, now, [...current, ...votes.map(vote => vote.officerId)],
            votes.map(vote => vote.representedOfficerId ?? vote.officerId), batch.assignedOfficerId,
          ) : null;
          const reason = alternate ? 'reassigned' : stage === 'state_review' ? 'state_escalation_exhausted' : 'escalated_to_state';
          const result = alternate ? await batches.update(tx, batch.id, {
            assignedOfficerId: alternate, slaReassignments: batch.slaReassignments + 1,
            slaDeadline: new Date(now.getTime() + slaMs),
          }) : stage !== 'state_review' ? await enterStage(tx, batch, 'state_review', now) :
            await batches.update(tx, batch.id, { slaDeadline: null });

          const correlationId = getCorrelationId();
          await audit(tx, null, 'batch.sla_' + reason, 'batch', batch.id, correlationId, {
            previousStatus: stage, previousOfficerId: batch.assignedOfficerId, assignedOfficerId: result.assignedOfficerId,
          });
          await changed(tx, batch.id, result.status, correlationId, { reason });
          return true;
        });
        if (!processed) return;
      }
    },
  };
}
