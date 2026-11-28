import express, { Router } from 'express';
import { createMockProviderController } from '../controllers/mock-provider.controller.js';
import type { MockProviderService } from '../services/mock-provider.service.js';

export function mockProviderRoutes(service: MockProviderService) {
  const router = Router();
  const controller = createMockProviderController(service);
  const json = express.json({ limit: '64kb' });
  const raw = express.raw({ type: 'application/json', limit: '64kb', inflate: false });

  router.get('/health', controller.health);
  router.get('/admin/config', controller.getConfig);
  router.post('/admin/config', json, controller.configure);
  router.get('/admin/logs', controller.logs);
  router.post('/whatsapp/send', json, controller.receive('whatsapp'));
  router.post('/sms/send', json, controller.receive('sms'));
  router.post('/webhook/receive', raw, controller.receive('webhook'));
  return router;
}
