import type { RequestHandler } from 'express';
import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { certificateNumber } from '../services/events.js';
import type { issuanceService } from '../services/issuance.service.js';

export function downloadController(service: ReturnType<typeof issuanceService>, secret: string, directory: string): RequestHandler {
  if (Buffer.byteLength(secret) < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
  const claims = z.object({ sub: z.uuid(), exp: z.number(), role: z.string().optional() });
  return async (request, response, next) => {
    const token = /^Bearer ([^ ]+)$/i.exec(request.get('authorization') ?? '')?.[1];
    let user: z.output<typeof claims>;
    try {
      user = claims.parse(jwt.verify(token ?? '', secret, {
        algorithms: ['HS256'], issuer: 'skillpass-workflow', audience: 'skillpass',
      }));
    } catch {
      response.status(401).json({ code: 'INVALID_TOKEN' });
      return;
    }
    const number = certificateNumber.safeParse(request.params.certNumber);
    if (!number.success) {
      response.status(400).json({ code: 'INVALID_CERTIFICATE_NUMBER' });
      return;
    }
    const cert = await service.lookup(number.data);
    if (!cert) {
      response.status(404).json({ code: 'CERTIFICATE_NOT_FOUND' });
      return;
    }
    if (user.sub !== cert.candidateId && user.role !== 'state_office') {
      response.status(403).json({ code: 'FORBIDDEN' });
      return;
    }
    const file = resolve(directory, number.data + '.pdf');
    if (resolve(cert.pdfPath) !== file) {
      response.status(404).json({ code: 'PDF_NOT_FOUND' });
      return;
    }
    response.set('Cache-Control', 'private, no-store');
    response.download(file, number.data + '.pdf', error => { if (error) next(error); });
  };
}
