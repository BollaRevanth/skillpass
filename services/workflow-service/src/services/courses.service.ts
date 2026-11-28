import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../http/errors.js';
import type { CourseRules } from '../http/validation.js';
import { coursesRepository } from '../repositories/courses.repository.js';
import { audit, transaction } from '../repositories/transactions.js';
import type { Actor } from '../repositories/users.repository.js';

export function coursesService(prisma: PrismaClient) {
  const courses = coursesRepository(prisma);
  return {
    list: courses.list,
    create(actor: Actor, input: { code: string; name: string; rules: CourseRules }, correlationId: string) {
      return transaction(prisma, async tx => {
        const course = await courses.create(tx, input.code, input.name, input.rules);
        await audit(tx, actor.id, 'course.created', 'course', course.id, correlationId, { version: 1 });
        return course;
      });
    },
    createVersion(actor: Actor, courseId: string, rules: CourseRules, correlationId: string) {
      return transaction(prisma, async tx => {
        const latest = await courses.latest(tx, courseId, true);
        if (!latest) throw new AppError(404, 'COURSE_NOT_FOUND', 'Course or initial rules not found');
        const revision = await courses.createVersion(tx, courseId, latest.version + 1, rules);
        await audit(tx, actor.id, 'course.rules_created', 'course', courseId, correlationId, {
          ruleVersionId: revision.id, version: revision.version,
        });
        return revision;
      });
    },
  };
}
