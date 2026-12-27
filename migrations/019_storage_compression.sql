-- Restores deliberately omit source-host compression settings. Reapply
-- both policies on the destination, using the physical table names in 018.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_settings
             WHERE name='default_toast_compression' AND 'lz4'=ANY(enumvals)) THEN
    ALTER TABLE public.page_versions ALTER COLUMN doc SET COMPRESSION lz4;
    ALTER TABLE public.live_storage
      ALTER COLUMN state SET COMPRESSION lz4,
      ALTER COLUMN pending SET COMPRESSION lz4;
  END IF;
END $$;
