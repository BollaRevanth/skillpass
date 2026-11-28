import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { CourseRules } from '../http/validation.js';

export function coursesRepository(prisma: PrismaClient) {
  return {
    list: (limit: number, offset: number) => prisma.course.findMany({
      take: limit, skip: offset, orderBy: { code: 'asc' }, include: { ruleVersions: { orderBy: { version: 'desc' }, take: 1 } },
    }),
    create: (tx: Prisma.TransactionClient, code: string, name: string, rules: CourseRules) =>
      tx.course.create({ data: { code, name, ruleVersions: { create: { version: 1, rules } } }, include: { ruleVersions: true } }),
    async latest(tx: Prisma.TransactionClient, id: string, forUpdate = false) {
      const rows = forUpdate
        ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM courses WHERE id = ${id}::uuid FOR UPDATE`
        : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM courses WHERE id = ${id}::uuid FOR SHARE`;
      if (rows.length === 0) return null;
      return tx.courseRuleVersion.findFirst({ where: { courseId: id }, orderBy: { version: 'desc' } });
    },
    createVersion: (tx: Prisma.TransactionClient, courseId: string, version: number, rules: CourseRules) =>
      tx.courseRuleVersion.create({ data: { courseId, version, rules } }),
  };
}
