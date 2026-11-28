import express, { Router } from 'express';
import multer from 'multer';
import { authController } from '../controllers/auth.controller.js';
import { eventsController } from '../controllers/events.controller.js';
import { workflowController } from '../controllers/workflow.controller.js';
import { authenticate, requireRole } from '../http/auth.middleware.js';
import { officerRoles } from '../repositories/reviews.repository.js';
import type { authService } from '../services/auth.service.js';
import type { eventsService } from '../services/events.service.js';

export function workflowRoutes(
  auth: ReturnType<typeof authService>,
  services: Parameters<typeof workflowController>[0],
  events: ReturnType<typeof eventsService>,
) {
  const router = Router();
  const authHandlers = authController(auth);
  const handlers = workflowController(services);
  const centre = requireRole('centre');
  const state = requireRole('state_office');
  const officer = requireRole(...officerRoles);
  const json = express.json({ limit: '1mb' });
  const csv = express.text({ type: ['text/csv', 'application/csv'], limit: '1mb' });
  const file = multer({ limits: { files: 1, fields: 1, fileSize: 1024 * 1024, fieldSize: 128, parts: 3 } }).single('file');

  router.post('/auth/login', json, authHandlers.login);
  router.post('/auth/register', json, authHandlers.register);
  router.use(authenticate(auth));

  router.get('/courses', handlers.listCourses);
  router.post('/courses', state, json, handlers.createCourse);
  router.post('/courses/:id/rules', state, json, handlers.createRules);

  router.get('/batches', handlers.listBatches);
  router.get('/batches/:id', handlers.batchDetail);
  router.post('/batches', centre, json, csv, file, handlers.uploadBatch);
  router.post('/batches/:id/submit', centre, handlers.submitBatch);
  router.put('/batches/:id/resubmit', centre, json, csv, file, handlers.resubmitBatch);
  router.post('/batches/:id/decisions', officer, json, handlers.decideBatch);
  router.post('/batches/:id/candidates/:candidateId/override', state, json, handlers.override);

  router.get('/delegations', officer, handlers.listDelegations);
  router.get('/delegations/officers', officer, handlers.listOfficers);
  router.post('/delegations', officer, json, handlers.delegate);

  router.post('/certificates/:certNumber/revoke', state, json, handlers.revoke);
  router.get('/corrections', requireRole('candidate', 'state_office'), handlers.listCorrections);
  router.post('/corrections', requireRole('candidate'), json, handlers.requestCorrection);
  router.post('/corrections/:id/decision', state, json, handlers.decideCorrection);

  router.get('/events/stream', eventsController(events));

  return router;
}
