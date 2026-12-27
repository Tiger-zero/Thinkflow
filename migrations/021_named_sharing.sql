-- Readers authenticate using the existing password and session policy. They
-- cannot own a workspace. Only the dedicated viewer endpoints accept them.
ALTER TABLE users
  ADD COLUMN is_reader boolean NOT NULL DEFAULT false,
  ADD COLUMN sharing_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT reader_cannot_share CHECK (NOT is_reader OR NOT sharing_enabled);

-- Ownership comes from pages. A grant ID is a locator, never a credential.
CREATE TABLE page_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL REFERENCES pages,
  reader_id uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (reader_id IS NOT NULL OR revoked_at IS NOT NULL)
);
CREATE INDEX page_shares_page ON page_shares(page_id,reader_id) WHERE revoked_at IS NULL;
CREATE INDEX page_shares_reader ON page_shares(reader_id,expires_at) WHERE revoked_at IS NULL;

-- One predicate for sign-in, polling, the document, and every asset request.
CREATE VIEW active_page_shares AS
  SELECT s.id,s.page_id,s.reader_id,s.expires_at,p.owner_id,p.head_version,p.title
  FROM page_shares s JOIN pages p ON p.id=s.page_id JOIN users u ON u.id=p.owner_id
  WHERE u.sharing_enabled AND p.deleted_at IS NULL AND s.revoked_at IS NULL
    AND s.expires_at > statement_timestamp();

-- IDs are retained for auditing after guest accounts are invalidated by restore.
-- Never store credentials, document text, titles or request bodies here.
CREATE TABLE share_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  share_id uuid NOT NULL REFERENCES page_shares,
  actor_id uuid,
  reader_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('grant','read','asset','revoke','disable','trash','restore')),
  occurred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((action='restore') = (actor_id IS NULL))
);
CREATE INDEX share_events_read ON share_events(share_id,occurred_at DESC) WHERE action='read';
