BEGIN;

ALTER TABLE "users" ADD COLUMN "password_hash" TEXT, ADD COLUMN "district_id" TEXT;
ALTER TABLE "batches" ADD COLUMN "assigned_officer_id" UUID,
    ADD COLUMN "sla_reassignments" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "batches" ADD CONSTRAINT "batches_assigned_officer_id_fkey"
    FOREIGN KEY ("assigned_officer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "batches_assigned_officer_id_status_idx" ON "batches" ("assigned_officer_id", "status");

ALTER TABLE "approval_votes" ADD COLUMN "represented_officer_id" UUID;
UPDATE "approval_votes" SET "represented_officer_id" = "officer_id";
CREATE UNIQUE INDEX "approval_votes_batch_id_represented_officer_id_stage_key"
    ON "approval_votes" ("batch_id", "represented_officer_id", "stage");

ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_qualification_has_evidence"
    CHECK ("qualified" IS DISTINCT FROM TRUE OR ("rule_evaluation_json"->>'qualified' = 'true') IS TRUE
        OR ("override_flag" AND "overridden_by" IS NOT NULL AND COALESCE(btrim("override_reason"), '') <> '')) NOT VALID;
ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_override_has_details"
    CHECK (NOT "override_flag" OR ("qualified" IS TRUE AND "overridden_by" IS NOT NULL
        AND COALESCE(btrim("override_reason"), '') <> '')) NOT VALID;

CREATE TYPE "WorkflowCertificateStatus" AS ENUM ('active', 'revocation_requested', 'replaced');
CREATE TYPE "CertificateCorrectionStatus" AS ENUM ('pending', 'approved', 'rejected');

CREATE TABLE "workflow_certificates" (
    "cert_number" TEXT NOT NULL PRIMARY KEY,
    "candidate_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "status" "WorkflowCertificateStatus" NOT NULL DEFAULT 'active'
);
CREATE INDEX "workflow_certificates_candidate_id_idx" ON "workflow_certificates" ("candidate_id");

CREATE TABLE "certificate_corrections" (
    "id" UUID NOT NULL PRIMARY KEY,
    "cert_number" TEXT NOT NULL,
    "candidate_id" UUID NOT NULL,
    "corrected_name" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "CertificateCorrectionStatus" NOT NULL DEFAULT 'pending',
    "decision_reason" TEXT,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "certificate_corrections_cert_number_fkey"
        FOREIGN KEY ("cert_number") REFERENCES "workflow_certificates"("cert_number") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "certificate_corrections_candidate_id_created_at_idx" ON "certificate_corrections" ("candidate_id", "created_at");
CREATE UNIQUE INDEX "certificate_corrections_one_pending_per_certificate"
    ON "certificate_corrections" ("cert_number") WHERE "status" = 'pending';

CREATE TABLE "workflow_inbox_events" (
    "id" UUID NOT NULL PRIMARY KEY,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMIT;
