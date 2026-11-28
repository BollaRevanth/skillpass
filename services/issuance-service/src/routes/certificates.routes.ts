import { Router } from 'express';
import { downloadController } from '../controllers/download.controller.js';

export function certificateRoutes(...args: Parameters<typeof downloadController>) {
  const router = Router();
  router.get('/api/certificates/:certNumber/download', downloadController(...args));
  return router;
}
