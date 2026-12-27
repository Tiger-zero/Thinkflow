-- Constant defaults keep existing pages and history intact. Daily uniqueness
-- and immutable create receipts are already enforced by 002 and 010.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS is_template boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS time_zone text NOT NULL DEFAULT 'Asia/Shanghai';

-- Upgrade the S3 branch's receipt format only if that branch ran here.
-- Match legacyCreationKey in Go. Namespacing keeps arbitrary old keys
-- (including today/date/zone) independent of native UUIDs and restores.
DO $$
BEGIN
  IF to_regclass('public.page_create_requests') IS NOT NULL THEN
    INSERT INTO page_actions (owner_id,request_id,fingerprint,page_id)
      SELECT owner_id, left(encode(sha256(convert_to(instance_id::text || '/' || request_key, 'UTF8')), 'hex'),32)::uuid,
             request_hash,page_id
      FROM public.page_create_requests;
  END IF;
END $$;
