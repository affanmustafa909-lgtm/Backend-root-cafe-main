-- Keep customer app notes separate from staff decline reasons
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "customerNotes" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "declineReason" TEXT;

-- Backfill: open/completed orders keep notes as customer notes
UPDATE "Order"
SET "customerNotes" = "notes"
WHERE "notes" IS NOT NULL
  AND "customerNotes" IS NULL
  AND "status" <> 'DECLINED';

-- Backfill: declined orders treat existing notes as decline reason when unset
UPDATE "Order"
SET "declineReason" = "notes"
WHERE "notes" IS NOT NULL
  AND "declineReason" IS NULL
  AND "status" = 'DECLINED';
