import type { RequestHandler } from 'express';
import { z } from 'zod';
import { validate } from '../http/errors.js';
import { certNumber, decisionSchema, listQuery, name, reason, rulesSchema, uuid } from '../http/validation.js';
import { parseBatchInput } from '../services/batch-input.js';
import type { batchesService } from '../services/batches.service.js';
import type { certificatesService } from '../services/certificates.service.js';
import type { coursesService } from '../services/courses.service.js';
import type { delegationsService } from '../services/delegations.service.js';

type Services = {
  courses: ReturnType<typeof coursesService>;
  batches: ReturnType<typeof batchesService>;
  certificates: ReturnType<typeof certificatesService>;
  delegations: ReturnType<typeof delegationsService>;
};

const courseSchema = z.strictObject({ code: z.string().trim().min(1).max(64).toUpperCase(), name, rules: rulesSchema });
const reasonSchema = z.strictObject({ reason });
const delegationSchema = z.strictObject({
  toOfficerId: uuid,
  startsAt: z.iso.datetime({ offset: true }).transform(value => new Date(value)),
  endsAt: z.iso.datetime({ offset: true }).transform(value => new Date(value)),
});
const requestCorrection = z.strictObject({ certNumber, correctedName: name, reason });
const decideCorrection = z.strictObject({ decision: z.enum(['approve', 'reject']), reason: reason.optional() })
  .refine(input => input.decision === 'approve' || input.reason !== undefined, {
    path: ['reason'], message: 'A reason is required for rejection',
  });

function uploadPayload(request: Parameters<RequestHandler>[0], needsCourse: boolean) {
  if (request.is('text/csv') || request.is('application/csv')) {
    return parseBatchInput({ courseId: request.query.courseId }, typeof request.body === 'string' ? request.body : '', needsCourse);
  }
  if (request.is('multipart/form-data')) {
    return parseBatchInput(request.body, request.file?.buffer.toString('utf8') ?? '', needsCourse);
  }
  return parseBatchInput(request.body, undefined, needsCourse);
}

export function workflowController({ courses, batches, certificates, delegations }: Services) {
  return {
    listCourses: (async (request, response) => {
      const { limit, offset } = validate(listQuery, request.query);
      response.json(await courses.list(limit, offset));
    }) satisfies RequestHandler,
    createCourse: (async (request, response) => {
      response.status(201).json(await courses.create(request.actor, validate(courseSchema, request.body), request.correlationId));
    }) satisfies RequestHandler,
    createRules: (async (request, response) => {
      const id = validate(uuid, request.params.id);
      const rules = validate(rulesSchema, request.body);
      response.status(201).json(await courses.createVersion(request.actor, id, rules, request.correlationId));
    }) satisfies RequestHandler,
    listBatches: (async (request, response) => {
      const { limit, offset } = validate(listQuery, request.query);
      const assignedToMe = validate(z.enum(['true', 'false']).optional(), request.query.assignedToMe) === 'true';
      const reviewOnly = validate(z.enum(['true', 'false']).optional(), request.query.reviewOnly) === 'true';
      response.json(await batches.list(request.actor, limit, offset, assignedToMe, reviewOnly));
    }) satisfies RequestHandler,
    batchDetail: (async (request, response) => {
      response.json(await batches.detail(request.actor, validate(uuid, request.params.id)));
    }) satisfies RequestHandler,
    uploadBatch: (async (request, response) => {
      const input = uploadPayload(request, true);
      response.status(201).json(await batches.upload(request.actor, input.courseId!, input.rows, request.correlationId));
    }) satisfies RequestHandler,
    submitBatch: (async (request, response) => {
      response.json(await batches.submit(request.actor, validate(uuid, request.params.id), request.correlationId));
    }) satisfies RequestHandler,
    resubmitBatch: (async (request, response) => {
      const id = validate(uuid, request.params.id);
      const input = uploadPayload(request, false);
      response.json(await batches.resubmit(request.actor, id, input.courseId, input.rows, request.correlationId));
    }) satisfies RequestHandler,
    decideBatch: (async (request, response) => {
      const id = validate(uuid, request.params.id);
      response.json(await batches.decide(request.actor, id, validate(decisionSchema, request.body), request.correlationId));
    }) satisfies RequestHandler,
    override: (async (request, response) => {
      const { overrideReason } = validate(z.strictObject({ overrideReason: reason }), request.body);
      response.json(await batches.override(request.actor, validate(uuid, request.params.id),
        validate(uuid, request.params.candidateId), overrideReason, request.correlationId));
    }) satisfies RequestHandler,
    listDelegations: (async (request, response) => {
      response.json(await delegations.list(request.actor));
    }) satisfies RequestHandler,
    listOfficers: (async (request, response) => {
      response.json(await delegations.listOfficers(request.actor));
    }) satisfies RequestHandler,
    delegate: (async (request, response) => {
      const { toOfficerId, startsAt, endsAt } = validate(delegationSchema, request.body);
      response.status(201).json(await delegations.create(request.actor, toOfficerId, startsAt, endsAt, request.correlationId));
    }) satisfies RequestHandler,
    revoke: (async (request, response) => {
      const { reason } = validate(reasonSchema, request.body);
      response.status(202).json(await certificates.revoke(request.actor, validate(certNumber, request.params.certNumber),
        reason, request.correlationId));
    }) satisfies RequestHandler,
    listCorrections: (async (request, response) => {
      const { limit, offset } = validate(listQuery, request.query);
      response.json(await certificates.listCorrections(request.actor, limit, offset));
    }) satisfies RequestHandler,
    requestCorrection: (async (request, response) => {
      response.status(201).json(await certificates.requestCorrection(request.actor, validate(requestCorrection, request.body),
        request.correlationId));
    }) satisfies RequestHandler,
    decideCorrection: (async (request, response) => {
      const { decision, reason } = validate(decideCorrection, request.body);
      response.json(await certificates.decideCorrection(request.actor, validate(uuid, request.params.id), decision,
        reason, request.correlationId));
    }) satisfies RequestHandler,
  };
}
