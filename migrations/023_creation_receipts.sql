-- Committed with the corresponding page (including its first version) or asset.
-- Restores rotate instance_id. An old installation cannot acknowledge new work.
CREATE TABLE IF NOT EXISTS creation_receipts (
  owner_id uuid NOT NULL REFERENCES users,
  instance_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('page', 'copy', 'import', 'asset')),
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  result_id uuid NOT NULL,
  PRIMARY KEY (owner_id, instance_id, kind, request_key)
);
