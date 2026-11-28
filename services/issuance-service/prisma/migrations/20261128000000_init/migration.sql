-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CertificateStatus" AS ENUM ('active', 'revoked', 'replaced');

-- CreateEnum
CREATE TYPE "DeliveryChannel" AS ENUM ('whatsapp', 'sms');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('pending', 'succeeded', 'failed');

-- CreateTable
CREATE TABLE "certificates" (
    "id" UUID NOT NULL,
    "cert_number" TEXT NOT NULL,
    "status" "CertificateStatus" NOT NULL DEFAULT 'active',
    "batch_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "candidate_name" TEXT NOT NULL,
    "course_name" TEXT NOT NULL,
    "rule_version_id" UUID NOT NULL,
    "pdf_path" TEXT NOT NULL,
    "sha256_hash" VARCHAR(64) NOT NULL,
    "replaces_cert_number" TEXT,
    "replaced_by_cert_number" TEXT,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "certificates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_attempts" (
    "id" UUID NOT NULL,
    "certificate_id" UUID NOT NULL,
    "channel" "DeliveryChannel" NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'pending',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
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
CREATE UNIQUE INDEX "certificates_cert_number_key" ON "certificates"("cert_number");

-- CreateIndex
CREATE INDEX "certificates_batch_id_idx" ON "certificates"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_attempts_certificate_id_channel_key" ON "delivery_attempts"("certificate_id", "channel");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_created_at_idx" ON "outbox_events"("published_at", "created_at");

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_certificate_id_fkey" FOREIGN KEY ("certificate_id") REFERENCES "certificates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL arbitrates concurrent issuance for the same candidate and course.
CREATE UNIQUE INDEX "certificates_one_active_per_candidate_course"
ON "certificates" ("candidate_id", "course_id")
WHERE "status" = 'active';
