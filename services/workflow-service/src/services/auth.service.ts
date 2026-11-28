import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { AppError } from '../http/errors.js';
import type { Actor, usersRepository } from '../repositories/users.repository.js';

const deriveKey = promisify(scrypt);
const issuer = 'skillpass-workflow';
const audience = 'skillpass';
const dummyHash = '0'.repeat(32) + ':' + '0'.repeat(128);

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const digest = await deriveKey(password, salt, 64) as Buffer;
  return salt + ':' + digest.toString('hex');
}

async function passwordMatches(password: string, hash: string) {
  const [salt, encoded] = hash.split(':');
  if (!salt || !encoded || !/^[0-9a-f]{128}$/.test(encoded)) return false;
  const actual = await deriveKey(password, salt, 64) as Buffer;
  return timingSafeEqual(actual, Buffer.from(encoded, 'hex'));
}

export function authService(users: ReturnType<typeof usersRepository>, secret: string) {
  if (Buffer.byteLength(secret) < 32) throw new Error('JWT_SECRET must be at least 32 bytes');

  function session(user: Actor) {
    const token = jwt.sign({ role: user.role }, secret, {
      algorithm: 'HS256', expiresIn: '1h', issuer, audience, subject: user.id,
    });
    return { token, user };
  }

  return {
    async login(email: string, password: string) {
      const account = await users.byEmail(email);
      const match = await passwordMatches(password, account?.passwordHash ?? dummyHash);
      if (!account?.passwordHash || !match) throw new AppError(401, 'BAD_CREDENTIALS', 'Invalid email or password');
      const { passwordHash: _passwordHash, ...user } = account;
      return session(user);
    },
    async register(name: string, email: string, password: string) {
      return session(await users.register(name, email, await hashPassword(password)));
    },
    async authenticate(token: string | undefined) {
      let claims: { sub: string; exp: number };
      try {
        claims = z.object({ sub: z.uuid(), exp: z.number() }).parse(jwt.verify(token ?? '', secret, {
          algorithms: ['HS256'], issuer, audience,
        }));
      } catch {
        throw new AppError(401, 'INVALID_TOKEN', 'A valid bearer token is required');
      }
      const actor = await users.byId(claims.sub);
      if (!actor) throw new AppError(401, 'INVALID_TOKEN', 'A valid bearer token is required');
      return { actor, expiresAt: claims.exp * 1000 };
    },
  };
}
