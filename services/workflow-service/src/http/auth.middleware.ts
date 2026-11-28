import type { RequestHandler } from 'express';
import type { UserRole } from '../generated/prisma/client.js';
import type { Actor } from '../repositories/users.repository.js';
import type { authService } from '../services/auth.service.js';
import { AppError } from './errors.js';

declare global {
  namespace Express {
    interface Request {
      actor: Actor;
      expiresAt: number;
    }
  }
}

export function authenticate(auth: ReturnType<typeof authService>): RequestHandler {
  return async (request, _response, next) => {
    const token = /^Bearer ([^ ]+)$/i.exec(request.get('authorization') ?? '')?.[1];
    const session = await auth.authenticate(token);
    request.actor = session.actor;
    request.expiresAt = session.expiresAt;
    next();
  };
}

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (request, _response, next) => {
    if (!roles.includes(request.actor.role)) throw new AppError(403, 'FORBIDDEN', 'This role cannot perform the operation');
    next();
  };
}

