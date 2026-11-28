BEGIN;
ALTER TABLE "certificates"
  ADD COLUMN "rule_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "delivery_recipient" TEXT;

CREATE UNIQUE INDEX "certificates_one_original_per_batch_candidate"
  ON "certificates" ("batch_id", "candidate_id") WHERE "replaces_cert_number" IS NULL;
CREATE UNIQUE INDEX "certificates_one_replacement_per_predecessor"
  ON "certificates" ("replaces_cert_number") WHERE "replaces_cert_number" IS NOT NULL;

DROP INDEX "delivery_attempts_certificate_id_channel_key";
CREATE UNIQUE INDEX "delivery_attempts_certificate_id_channel_attempt_count_key"
  ON "delivery_attempts" ("certificate_id", "channel", "attempt_count");
COMMIT;
