-- Additive, forward-only. Older clients can still create ordinary pages.
ALTER TABLE users ADD COLUMN time_zone text NOT NULL DEFAULT 'Asia/Shanghai';
ALTER TABLE pages
  ADD COLUMN is_template boolean NOT NULL DEFAULT false,
  ADD COLUMN daily_date date;

-- The mapping belongs to the page across renames, moves, trash and restore.
CREATE UNIQUE INDEX pages_daily ON pages(owner_id, daily_date)
  WHERE daily_date IS NOT NULL;

-- Creation receipts are independent of version retention. Restoring a backup
-- changes instance_id, so a request from the old site cannot match a new one.
CREATE TABLE page_create_requests (
  owner_id uuid NOT NULL REFERENCES users,
  instance_id uuid NOT NULL,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL,
  page_id uuid NOT NULL REFERENCES pages,
  PRIMARY KEY (owner_id, instance_id, request_key)
);
CREATE INDEX page_create_requests_page ON page_create_requests(page_id);
