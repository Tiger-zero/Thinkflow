-- Keep the TOAST values of a confirmed snapshot in place across small edits.
-- The old name projects the latest complete values for every reader. An old
-- binary cannot overwrite either derived column with a stale checkpoint.
ALTER TABLE public.live_documents RENAME TO live_storage;
ALTER TABLE public.live_storage
    ADD COLUMN state_prefix bytea,
    ADD COLUMN tail_bytes integer,
    ADD COLUMN edits jsonb NOT NULL DEFAULT '{}',
    ADD CONSTRAINT live_prefix_shape CHECK (
      (state_prefix IS NULL AND tail_bytes IS NULL AND edits='{}')
      OR (state_prefix IS NOT NULL AND tail_bytes IS NOT NULL
          AND pending IS NOT NULL AND state IS NOT NULL
          AND octet_length(state_prefix) BETWEEN 1 AND 16384
          AND tail_bytes BETWEEN 65536 AND octet_length(state)-1
          AND octet_length(state_prefix)+tail_bytes <= 1048576
          AND jsonb_typeof(edits)='object' AND asset_ids='{}')
    );

CREATE FUNCTION public.live_state(base bytea, head bytea, tail integer)
RETURNS bytea LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN head IS NULL THEN base
            ELSE head || substring(base FROM octet_length(base)-tail+1) END;

-- Only apply checked non-empty text replacements. Never fall back to an
-- older paragraph if the persisted snapshot fails an integrity check.
CREATE FUNCTION public.live_pending(base jsonb, patches jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    entry record;
    path text[];
BEGIN
    IF patches='{}' THEN RETURN base; END IF;
    FOR entry IN SELECT key,value FROM jsonb_each(patches) LOOP
        path := ARRAY['content',entry.key,'content','0','text'];
        IF (base #>> ARRAY['content',entry.key,'attrs','id']) IS DISTINCT FROM entry.value->>0
           OR jsonb_typeof(base #> path) IS DISTINCT FROM 'string'
           OR jsonb_typeof(entry.value->1) IS DISTINCT FROM 'string'
           OR entry.value->>1 = '' THEN
            RAISE EXCEPTION 'Invalid live paragraph projection';
        END IF;
        base := jsonb_set(base,path,entry.value->1,false);
    END LOOP;
    RETURN base;
END $$;

CREATE VIEW public.live_documents AS
    SELECT page_id,generation,seq,
           public.live_state(state,state_prefix,tail_bytes) AS state,
           public.live_pending(pending,edits) AS pending,guest,asset_ids
    FROM public.live_storage;

-- PostgreSQL otherwise allows deletes and updates to the non-derived columns.
-- A legacy writer must never advance seq or retire a room behind the new writer.
CREATE FUNCTION public.reject_legacy_live_write()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'live_documents is read only; upgrade the application';
END $$;

CREATE TRIGGER live_documents_read_only
    INSTEAD OF INSERT OR UPDATE OR DELETE ON public.live_documents
    FOR EACH ROW EXECUTE FUNCTION public.reject_legacy_live_write();
