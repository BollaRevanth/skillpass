import express, { Router } from 'express';
import { verificationController } from '../controllers/verification.controller.js';

export function verificationRoutes(...args: Parameters<typeof verificationController>) {
  const router = Router();
  const controller = verificationController(...args);
  router.get('/api/v1/verify/:certNumber', controller.single);
  router.post('/api/v1/verify/bulk', controller.partnerAuth, express.json({ limit: '160kb' }), controller.bulk);
  router.post('/api/internal/rebuild', controller.rebuild);
  return router;
}
