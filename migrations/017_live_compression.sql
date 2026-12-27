-- A paragraph edit writes both the full Yjs state and an updated JSON tree.
-- Change the codec for new values without rewriting existing rooms.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_settings
             WHERE name='default_toast_compression' AND 'lz4'=ANY(enumvals)) THEN
    ALTER TABLE public.live_documents
      ALTER COLUMN state SET COMPRESSION lz4,
      ALTER COLUMN pending SET COMPRESSION lz4;
  END IF;
END $$;
