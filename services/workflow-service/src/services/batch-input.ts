import { CsvError, parse } from 'csv-parse/sync';
import { z } from 'zod';
import { BatchInputError } from '../http/errors.js';
import { email, name, percentage, uuid, type CourseRules } from '../http/validation.js';

const rowSchema = z.strictObject({
  candidateEmail: email,
  candidateName: name,
  attendance: percentage,
  marks: percentage,
  practicalMarks: percentage.nullable().optional(),
});

export type BatchRow = z.output<typeof rowSchema>;
type Issue = BatchInputError['issues'][number];
const requiredFields = ['candidateEmail', 'candidateName', 'attendance', 'marks'];
const fields = [...requiredFields, 'practicalMarks'];

function csvNumber(value: string | undefined): number | string | undefined {
  if (value === undefined || value === '') return undefined;
  return /^[+-]?\d+(?:\.\d{1,2})?$/.test(value) ? Number(value) : value;
}

function parseCsv(csv: string, errors: Issue[]): unknown[] {
  let records: string[][];
  try {
    records = parse(csv, { bom: true, trim: true, relax_column_count: true, max_record_size: 16_384 });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw new BatchInputError([{ row: Math.max(0, Number(error.records ?? 0)), field: 'csv', reason: error.code ?? 'Invalid CSV' }]);
  }
  const [header, ...rows] = records;
  if (!header) return [];
  const seen = new Set<string>();
  for (const field of header) {
    if (!fields.includes(field)) errors.push({ row: 0, field: field || 'csv', reason: 'Unknown column' });
    if (seen.has(field)) errors.push({ row: 0, field, reason: 'Duplicate column' });
    seen.add(field);
  }
  for (const field of requiredFields) {
    if (!seen.has(field)) errors.push({ row: 0, field, reason: 'Missing column' });
  }
  return rows.map((record, index) => {
    if (record.length > header.length) errors.push({ row: index + 1, field: 'csv', reason: 'Unexpected extra column' });
    const value = (field: string) => record[header.indexOf(field)];
    return {
      candidateEmail: value('candidateEmail'),
      candidateName: value('candidateName'),
      attendance: csvNumber(value('attendance')),
      marks: csvNumber(value('marks')),
      practicalMarks: csvNumber(value('practicalMarks')),
    };
  });
}

export function parseBatchInput(input: unknown, csv: string | undefined, needsCourse: boolean) {
  const errors: Issue[] = [];
  const metadata = z.strictObject({ courseId: uuid.optional(), rows: z.unknown().optional() }).safeParse(input);
  if (!metadata.success) throw new BatchInputError(metadata.error.issues.map(issue => ({
    row: 0, field: issue.path.join('.') || 'batch', reason: issue.message,
  })));
  if (needsCourse && !metadata.data.courseId) errors.push({ row: 0, field: 'courseId', reason: 'Course ID is required' });
  const rawRows = csv === undefined ? metadata.data.rows : parseCsv(csv, errors);
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > 2000) {
    throw new BatchInputError([...errors, { row: 0, field: 'rows', reason: 'Provide between 1 and 2000 rows' }]);
  }

  const seen = new Map<string, number>();
  const rows: BatchRow[] = [];
  rawRows.forEach((raw: unknown, index) => {
    const row = index + 1;
    const result = rowSchema.safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) {
        if (issue.code === 'unrecognized_keys') {
          for (const field of issue.keys) errors.push({ row, field, reason: 'Unknown field' });
        } else {
          errors.push({ row, field: issue.path.join('.') || 'row', reason: issue.message });
        }
      }
    } else {
      rows.push(result.data);
    }

    const address = email.safeParse(raw && typeof raw === 'object' && 'candidateEmail' in raw ? raw.candidateEmail : undefined);
    if (address.success) {
      const earlier = seen.get(address.data);
      if (earlier !== undefined) errors.push({ row, field: 'candidateEmail', reason: 'Duplicate candidate email from row ' + earlier });
      else seen.set(address.data, row);
    }
  });
  if (errors.length) throw new BatchInputError(errors.sort((a, b) => a.row - b.row));
  return { courseId: metadata.data.courseId, rows };
}

export function evaluate(rules: CourseRules, row: BatchRow) {
  const attendance = { actual: row.attendance, minimum: rules.minAttendance, passed: row.attendance >= rules.minAttendance };
  const marks = { actual: row.marks, minimum: rules.minMarks, passed: row.marks >= rules.minMarks };
  const actual = row.practicalMarks ?? null;
  const practical = {
    required: rules.requiresPractical,
    actual,
    minimum: rules.minPracticalMarks,
    passed: !rules.requiresPractical || (actual !== null && rules.minPracticalMarks !== null && actual >= rules.minPracticalMarks),
  };
  const failures = [
    ...(!attendance.passed ? ['attendance_below_minimum'] : []),
    ...(!marks.passed ? ['marks_below_minimum'] : []),
    ...(!practical.passed ? [actual === null ? 'practical_marks_missing' : 'practical_marks_below_minimum'] : []),
  ];
  return { qualified: failures.length === 0, attendance, marks, practical, failures };
}
