import type { PrismaClient } from '../generated/prisma/client.js';

export const publicUser = {
  id: true, name: true, email: true, role: true, districtId: true,
} as const;

export function usersRepository(prisma: PrismaClient) {
  return {
    byEmail: (email: string) => prisma.user.findUnique({ where: { email }, select: { ...publicUser, passwordHash: true } }),
    byId: (id: string) => prisma.user.findUnique({ where: { id }, select: publicUser }),
    register: (name: string, email: string, passwordHash: string) => prisma.user.create({
      data: { name, email, passwordHash, role: 'candidate' }, select: publicUser,
    }),
  };
}

export type Actor = NonNullable<Awaited<ReturnType<ReturnType<typeof usersRepository>['byId']>>>;
