-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('active', 'revoked', 'replaced');

-- CreateEnum
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('pending', 'succeeded', 'failed');

-- CreateTable
CREATE TABLE "verification_records" (
    "cert_number" TEXT NOT NULL,
    "status" "VerificationStatus" NOT NULL,
    "candidate_name_masked" TEXT NOT NULL,
    "course_name" TEXT NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "replaced_by_cert_number" TEXT,
    "rule_version" INTEGER NOT NULL,
    "sha256_hash" VARCHAR(64) NOT NULL,

    CONSTRAINT "verification_records_pkey" PRIMARY KEY ("cert_number")
);

-- CreateTable
CREATE TABLE "verification_event_log" (
    "sequence" BIGSERIAL NOT NULL,
    "event_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_event_log_pkey" PRIMARY KEY ("sequence")
);

-- CreateTable
CREATE TABLE "partner_api_keys" (
    "partner_id" UUID NOT NULL,
    "key_hash" TEXT NOT NULL,
    "rate_limit_per_minute" INTEGER NOT NULL,
    "webhook_url" TEXT,
    "webhook_secret" TEXT,

    CONSTRAINT "partner_api_keys_pkey" PRIMARY KEY ("partner_id")
);

-- CreateTable
CREATE TABLE "partner_lookups" (
    "id" BIGSERIAL NOT NULL,
    "partner_id" UUID NOT NULL,
    "cert_number" TEXT NOT NULL,
    "looked_up_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "partner_lookups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "partner_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "cert_number" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateIndex
CREATE INDEX "verification_event_log_event_id_idx" ON "verification_event_log"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "partner_api_keys_key_hash_key" ON "partner_api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "partner_lookups_partner_id_looked_up_at_idx" ON "partner_lookups"("partner_id", "looked_up_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_updated_at_idx" ON "webhook_deliveries"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_partner_id_event_id_key" ON "webhook_deliveries"("partner_id", "event_id");

-- AddForeignKey
ALTER TABLE "partner_lookups" ADD CONSTRAINT "partner_lookups_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "partner_api_keys"("partner_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "partner_api_keys"("partner_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Protect the rebuild source from SQL writes other than INSERT.
CREATE FUNCTION prevent_verification_event_log_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'verification_event_log is append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER verification_event_log_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON "verification_event_log"
FOR EACH STATEMENT EXECUTE FUNCTION prevent_verification_event_log_mutation();

ALTER TABLE "partner_api_keys" ADD CONSTRAINT "partner_api_keys_positive_limit"
    CHECK ("rate_limit_per_minute" > 0);
