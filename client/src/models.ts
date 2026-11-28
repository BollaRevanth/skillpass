import type { Role, Session } from './api';

export type ScreenProps = { session: Session; revision: number; refresh: () => void };
export type WorkflowStatus = 'draft' | 'submitted' | 'district_review' | 'quality_review' | 'state_review' | 'returned' | 'rejected' | 'approved';
export const reviewStageFor: Partial<Record<Role, WorkflowStatus>> = {
  district_officer: 'district_review', quality_officer: 'quality_review', state_office: 'state_review',
};
export type Rules = { minAttendance: number; minMarks: number; requiresPractical: boolean; minPracticalMarks: number | null };
export type CourseVersion = { id: string; version: number; rules: Rules };
export type Course = { id: string; name: string; code: string; ruleVersions: CourseVersion[] };
export type Batch = {
  id: string; courseId: string; ruleVersionId: string; status: WorkflowStatus; slaDeadline: string | null;
  assignedOfficerId: string | null;
  _count: { candidates: number };
};
export type BatchCandidate = {
  id: string; candidateId: string; candidate: { name: string; email: string };
  attendance: string | number; marks: string | number; practicalMarks: string | number | null;
  qualified: boolean; overrideFlag: boolean; overrideReason: string | null;
  ruleEvaluationJson: { failures: string[] } | null;
};
export type BatchDetail = Omit<Batch, '_count'> & {
  ruleVersion: CourseVersion & { course: { name: string; code: string } };
  candidates: BatchCandidate[];
  votes: { id: string; officerId: string; stage: WorkflowStatus; decision: string; comment: string | null }[];
  correctionRequests: { id: string; status: 'open' | 'resolved'; reason: string }[];
};
export type Officer = { id: string; name: string; role: Role };
export type Delegation = { id: string; fromOfficerId: string; toOfficerId: string; active: boolean; startsAt: string; endsAt: string };
export type Certificate = {
  certNumber: string; candidateName: string; courseName: string; status: 'active' | 'revoked' | 'replaced';
  issuedAt: string; ruleVersion: number; replacedByCertNumber: string | null;
};
export type Correction = {
  id: string; certNumber: string; correctedName: string; reason: string; status: 'pending' | 'approved' | 'rejected';
  decisionReason: string | null;
};
export type Verification = {
  certNumber: string; status: 'VALID' | 'REVOKED' | 'REPLACED' | 'NOT_FOUND'; valid: boolean;
  candidateNameMasked?: string; courseName?: string; issuedAt?: string | null; revokedAt?: string | null;
  replacedByCertNumber?: string | null; ruleVersion?: number | null; sha256Hash?: string | null;
};

export const label = (value: string) => value.replaceAll('_', ' ');
export const shortId = (value: string) => value.slice(0, 8);
export const localDate = (value: string | null) => value ? new Date(value).toLocaleString() : '—';
