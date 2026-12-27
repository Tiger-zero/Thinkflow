-- Only the source page owns a link. Targets can be absent or restored later,
-- and either block can be temporarily absent during a full reindex.
CREATE TABLE page_links (
  source_page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  source_block_id uuid NOT NULL,
  target_page_id uuid NOT NULL,
  target_block_id uuid,
  CHECK (source_page_id <> target_page_id),
  UNIQUE NULLS NOT DISTINCT (source_page_id,source_block_id,target_page_id,target_block_id)
);
CREATE INDEX page_links_target ON page_links(target_page_id,target_block_id);

-- A NULL (legacy page) or outdated version requires a resumable backfill.
ALTER TABLE pages ADD COLUMN link_index_version integer;
CREATE INDEX pages_pending_links ON pages(owner_id,id)
  WHERE link_index_version IS DISTINCT FROM head_version;
