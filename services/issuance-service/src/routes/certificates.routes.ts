import { Router } from 'express';
import { certificatesController } from '../controllers/download.controller.js';

export function certificateRoutes(...args: Parameters<typeof certificatesController>) {
  const router = Router();
  const { authenticate, list, download } = certificatesController(...args);
  router.get('/api/certificates', authenticate, list);
  router.get('/api/certificates/:certNumber/download', authenticate, download);
  return router;
}
