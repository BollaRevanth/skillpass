-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('centre', 'district_officer', 'quality_officer', 'state_office', 'candidate');

-- CreateEnum
CREATE TYPE "BatchStatus" AS ENUM ('draft', 'submitted', 'district_review', 'quality_review', 'state_review', 'returned', 'rejected', 'approved');

-- CreateEnum
CREATE TYPE "ApprovalStage" AS ENUM ('district_review', 'quality_review', 'state_review');

-- CreateEnum
CREATE TYPE "ApprovalDecision" AS ENUM ('approve', 'return_for_correction', 'reject');

-- CreateEnum
CREATE TYPE "CorrectionStatus" AS ENUM ('open', 'resolved');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courses" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,

    CONSTRAINT "courses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "course_rule_versions" (
    "id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "rules" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "course_rule_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delegations" (
    "id" UUID NOT NULL,
    "from_officer_id" UUID NOT NULL,
    "to_officer_id" UUID NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "delegations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batches" (
    "id" UUID NOT NULL,
    "centre_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "rule_version_id" UUID NOT NULL,
    "status" "BatchStatus" NOT NULL DEFAULT 'draft',
    "sla_deadline" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batch_candidates" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "attendance" DECIMAL(7,2) NOT NULL,
    "marks" DECIMAL(7,2) NOT NULL,
    "practical_marks" DECIMAL(7,2),
    "qualified" BOOLEAN,
    "rule_evaluation_json" JSONB,
    "override_flag" BOOLEAN NOT NULL DEFAULT false,
    "override_reason" TEXT,
    "overridden_by" UUID,

    CONSTRAINT "batch_candidates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_votes" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "officer_id" UUID NOT NULL,
    "stage" "ApprovalStage" NOT NULL,
    "decision" "ApprovalDecision" NOT NULL,
    "comment" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_votes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "correction_requests" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "requested_by" UUID NOT NULL,
    "stage" "ApprovalStage" NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "CorrectionStatus" NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "correction_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor_id" UUID,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "details" JSONB,
    "correlation_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "courses_code_key" ON "courses"("code");

-- CreateIndex
CREATE UNIQUE INDEX "course_rule_versions_course_id_version_key" ON "course_rule_versions"("course_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "course_rule_versions_id_course_id_key" ON "course_rule_versions"("id", "course_id");

-- CreateIndex
CREATE INDEX "delegations_from_officer_id_active_starts_at_ends_at_idx" ON "delegations"("from_officer_id", "active", "starts_at", "ends_at");

-- CreateIndex
CREATE INDEX "batches_status_sla_deadline_idx" ON "batches"("status", "sla_deadline");

-- CreateIndex
CREATE UNIQUE INDEX "batch_candidates_batch_id_candidate_id_key" ON "batch_candidates"("batch_id", "candidate_id");

-- CreateIndex
CREATE UNIQUE INDEX "approval_votes_batch_id_officer_id_stage_key" ON "approval_votes"("batch_id", "officer_id", "stage");

-- CreateIndex
CREATE INDEX "correction_requests_batch_id_status_idx" ON "correction_requests"("batch_id", "status");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_created_at_idx" ON "audit_logs"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_created_at_idx" ON "outbox_events"("published_at", "created_at");

-- AddForeignKey
ALTER TABLE "course_rule_versions" ADD CONSTRAINT "course_rule_versions_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_from_officer_id_fkey" FOREIGN KEY ("from_officer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_to_officer_id_fkey" FOREIGN KEY ("to_officer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_centre_id_fkey" FOREIGN KEY ("centre_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_rule_version_id_course_id_fkey" FOREIGN KEY ("rule_version_id", "course_id") REFERENCES "course_rule_versions"("id", "course_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_overridden_by_fkey" FOREIGN KEY ("overridden_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_votes" ADD CONSTRAINT "approval_votes_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_votes" ADD CONSTRAINT "approval_votes_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "correction_requests" ADD CONSTRAINT "correction_requests_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "correction_requests" ADD CONSTRAINT "correction_requests_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keep the selected rule version pinned for the life of the batch.
CREATE FUNCTION prevent_batch_rule_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.rule_version_id, NEW.course_id) IS DISTINCT FROM (OLD.rule_version_id, OLD.course_id) THEN
        RAISE EXCEPTION 'The batch rule version is locked' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER lock_batch_rule_version
BEFORE UPDATE ON "batches"
FOR EACH ROW EXECUTE FUNCTION prevent_batch_rule_change();

CREATE FUNCTION prevent_rule_version_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Create a new course rule version to change its rules' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER immutable_course_rule_version
BEFORE UPDATE ON "course_rule_versions"
FOR EACH ROW EXECUTE FUNCTION prevent_rule_version_update();

ALTER TABLE "delegations" ADD CONSTRAINT "delegations_valid_period"
    CHECK ("starts_at" < "ends_at" AND "from_officer_id" <> "to_officer_id");

ALTER TABLE "course_rule_versions" ADD CONSTRAINT "course_rule_versions_rules_shape" CHECK (
    jsonb_typeof("rules") = 'object'
    AND "rules" ?& ARRAY['minAttendance', 'minMarks', 'requiresPractical', 'minPracticalMarks']
    AND jsonb_typeof("rules"->'minAttendance') = 'number'
    AND jsonb_typeof("rules"->'minMarks') = 'number'
    AND jsonb_typeof("rules"->'requiresPractical') = 'boolean'
    AND (jsonb_typeof("rules"->'minPracticalMarks') = 'number'
        OR ("rules"->'requiresPractical' = 'false'::jsonb AND "rules"->'minPracticalMarks' = 'null'::jsonb))
);
