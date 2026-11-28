import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { certificateNumber } from '../services/events.js';
import type { verificationService } from '../services/verification.service.js';

const bulkInput = z.strictObject({ certNumbers: z.array(certificateNumber).min(1).max(1000) });
const digest = (value: string) => createHash('sha256').update(value).digest();

export function verificationController(service: ReturnType<typeof verificationService>, internalKey: string) {
  if (internalKey.length < 24) throw new Error('VERIFICATION_INTERNAL_KEY must have at least 24 characters');
  const expected = digest(internalKey);

  const single: RequestHandler = async (request, response) => {
    response.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    const input = certificateNumber.safeParse(request.params.certNumber);
    if (!input.success) {
      response.status(400).json({ code: 'INVALID_CERTIFICATE_NUMBER' });
      return;
    }
    const result = await service.single(input.data);
    response.status(result.status === 'NOT_FOUND' ? 404 : 200).json(result);
  };

  const partnerAuth: RequestHandler = async (request, response, next) => {
    const key = request.get('X-API-Key');
    const partner = key && key.length <= 512 ? await service.authenticate(key) : null;
    if (!partner) {
      response.status(401).json({ code: 'INVALID_API_KEY' });
      return;
    }
    response.locals.partner = partner;
    next();
  };

  const bulk: RequestHandler = async (request, response) => {
    const input = bulkInput.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ code: 'INVALID_REQUEST', errors: input.error.issues });
      return;
    }
    const { partnerId, rateLimitPerMinute } = response.locals.partner as { partnerId: string; rateLimitPerMinute: number };
    const allowance = await service.limit(partnerId, rateLimitPerMinute);
    if (!allowance.allowed) {
      response.set('Retry-After', String(Math.max(1, Math.ceil(allowance.retryAfterMs / 1000))));
      response.status(429).json({ code: 'RATE_LIMIT_EXCEEDED' });
      return;
    }
    response.set('Cache-Control', 'no-store');
    response.json({ results: await service.bulk(partnerId, input.data.certNumbers) });
  };

  const rebuild: RequestHandler = async (request, response) => {
    if (!timingSafeEqual(digest(request.get('X-Internal-Key') ?? ''), expected)) {
      response.status(401).json({ code: 'INVALID_INTERNAL_KEY' });
      return;
    }
    response.json(await service.rebuild());
  };

  return { single, partnerAuth, bulk, rebuild };
}
