BEGIN;
ALTER TABLE "verification_records"
  ALTER COLUMN "candidate_name_masked" DROP NOT NULL,
  ALTER COLUMN "course_name" DROP NOT NULL,
  ALTER COLUMN "issued_at" DROP NOT NULL,
  ALTER COLUMN "rule_version" DROP NOT NULL,
  ALTER COLUMN "sha256_hash" DROP NOT NULL;
ALTER TABLE "verification_event_log" ADD COLUMN "raw_envelope" TEXT;
CREATE INDEX "partner_lookups_cert_number_partner_id_idx" ON "partner_lookups" ("cert_number", "partner_id");

CREATE TABLE "verification_projection_state" (
  "id" INTEGER NOT NULL PRIMARY KEY CHECK ("id" = 1),
  "revision" BIGINT NOT NULL DEFAULT 0
);
INSERT INTO "verification_projection_state" ("id") VALUES (1);

CREATE TABLE "outbox_events" (
  "id" UUID NOT NULL PRIMARY KEY,
  "event_type" TEXT NOT NULL,
  "correlation_id" TEXT NOT NULL,
  "envelope" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "published_at" TIMESTAMPTZ(3)
);
CREATE INDEX "outbox_events_published_at_created_at_idx" ON "outbox_events" ("published_at", "created_at");
COMMIT;
