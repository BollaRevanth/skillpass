import { correlationIdHeader, getCorrelationId } from '@skillpass/shared';
import type { RequestHandler } from 'express';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
    }
  }
}

export function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}) {
  const message = JSON.stringify({ timestamp: new Date().toISOString(), level, service: 'workflow-service', event, ...fields });
  if (level === 'error') console.error(message);
  else if (level === 'warn') console.warn(message);
  else console.log(message);
}

export const correlate: RequestHandler = (request, response, next) => {
  const started = performance.now();
  const path = request.path;
  request.correlationId = getCorrelationId(request.get(correlationIdHeader));
  response.setHeader(correlationIdHeader, request.correlationId);
  response.once('close', () => {
    log('info', 'request.finished', {
      correlationId: request.correlationId,
      method: request.method,
      path,
      status: response.statusCode,
      durationMs: Math.round(performance.now() - started),
    });
  });
  next();
};
