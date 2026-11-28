import { z } from 'zod';

export const uuid = z.uuid();
export const email = z.string().trim().max(254).toLowerCase().pipe(z.email());
export const name = z.string().trim().min(1).max(160);
export const reason = z.string().trim().min(1).max(1500);
export const certNumber = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const password = z.string().min(10).max(128);
export const percentage = z.number().min(0).max(100).refine(
  value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8,
  'Use at most two decimal places',
);

export const rulesSchema = z.strictObject({
  minAttendance: percentage,
  minMarks: percentage,
  requiresPractical: z.boolean(),
  minPracticalMarks: percentage.nullable().optional(),
}).refine(rules => !rules.requiresPractical || rules.minPracticalMarks != null, {
  path: ['minPracticalMarks'], message: 'Required when practical marks are required',
}).transform(rules => ({ ...rules, minPracticalMarks: rules.minPracticalMarks ?? null }));

export type CourseRules = z.output<typeof rulesSchema>;
export const stages = ['district_review', 'quality_review', 'state_review'] as const;
export const decisionSchema = z.strictObject({
  decision: z.enum(['approve', 'reject', 'return']),
  reason: reason.optional(),
  stage: z.enum(stages).optional(),
}).refine(input => input.decision === 'approve' || input.reason !== undefined, {
  path: ['reason'], message: 'A reason is required for rejection or return',
});

export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().nonnegative().max(10000).default(0),
});
