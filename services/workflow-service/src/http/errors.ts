import type { ErrorRequestHandler } from 'express';
import { MulterError } from 'multer';
import type { ZodType } from 'zod';
import { log } from './logging.js';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export class BatchInputError extends AppError {
  constructor(public issues: { row: number; field: string; reason: string }[]) {
    super(400, 'INVALID_BATCH', 'Invalid batch input');
  }
}

export function validate<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError(400, 'INVALID_INPUT', 'Invalid input', result.error.issues.map(issue => ({
    field: issue.path.join('.'), reason: issue.message,
  })));
}

export const handleError: ErrorRequestHandler = (error: unknown, request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  if (error instanceof BatchInputError) {
    response.status(400).json(error.issues);
    return;
  }
  if (error instanceof AppError) {
    response.status(error.status).json({ code: error.code, message: error.message, details: error.details });
    return;
  }
  if (error instanceof MulterError) {
    response.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
      code: error.code, message: error.message,
    });
    return;
  }
  if (error instanceof Error && 'status' in error && [400, 413, 415].includes(Number(error.status))) {
    response.status(Number(error.status)).json({ code: 'INVALID_BODY', message: 'Invalid request body' });
    return;
  }
  const databaseCode = error instanceof Error && 'code' in error ? error.code : undefined;
  if (databaseCode === 'P2002') {
    response.status(409).json({ code: 'CONFLICT', message: 'A record already exists with these values' });
    return;
  }
  if (databaseCode === 'P2028' || databaseCode === 'P2034') {
    response.status(503).json({ code: 'TRANSACTION_RETRY', message: 'Please retry the operation' });
    return;
  }
  log('error', 'request.failed', { correlationId: request.correlationId, type: error instanceof Error ? error.name : typeof error, databaseCode });
  response.status(500).json({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
};
