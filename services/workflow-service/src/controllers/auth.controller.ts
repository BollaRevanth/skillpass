import type { RequestHandler } from 'express';
import { z } from 'zod';
import { validate } from '../http/errors.js';
import { email, name, password } from '../http/validation.js';
import type { authService } from '../services/auth.service.js';

const loginSchema = z.strictObject({ email, password: z.string().min(1).max(128) });
const registerSchema = z.strictObject({ name, email, password, role: z.literal('candidate').optional() });

export function authController(auth: ReturnType<typeof authService>) {
  const login: RequestHandler = async (request, response) => {
    const input = validate(loginSchema, request.body);
    response.json(await auth.login(input.email, input.password));
  };
  const register: RequestHandler = async (request, response) => {
    const input = validate(registerSchema, request.body);
    response.status(201).json(await auth.register(input.name, input.email, input.password));
  };
  return { login, register };
}
