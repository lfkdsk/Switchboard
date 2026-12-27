-- Frozen: schema.sql as of c66c066, which is what production held when
-- deploy-migrations/0001_baseline.sql started Wrangler's ledger. Never update
-- this file; a schema change belongs in schema.sql and a new migration.
CREATE TABLE IF NOT EXISTS machines (
  machine_id    TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL,
  account_login TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  online        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_seen     INTEGER NOT NULL,
  rtt           INTEGER,
  cpu           REAL,
  mem_used      INTEGER,
  mem_total     INTEGER,
  activity      TEXT,
  peer          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_machines_account ON machines(account_id);
CREATE TABLE IF NOT EXISTS machine_grants (
  machine_id       TEXT NOT NULL,
  grantee_id       TEXT NOT NULL,
  grantee_login    TEXT NOT NULL,
  granted_by_id    TEXT NOT NULL,
  granted_by_login TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER,
  revoked_at       INTEGER,
  PRIMARY KEY (machine_id, grantee_id)
);
CREATE INDEX IF NOT EXISTS idx_machine_grants_grantee ON machine_grants(grantee_id);
CREATE TABLE IF NOT EXISTS machine_share_codes (
  code_hash         TEXT PRIMARY KEY,
  machine_id        TEXT NOT NULL,
  created_by_id     TEXT NOT NULL,
  created_by_login  TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  access_expires_at INTEGER,
  redeemed_at       INTEGER,
  redeemed_by_id    TEXT,
  redeemed_by_login TEXT
);
CREATE INDEX IF NOT EXISTS idx_machine_share_codes_machine ON machine_share_codes(machine_id);
CREATE TABLE IF NOT EXISTS agent_tokens (
  token_hash    TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL,
  account_login TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_account ON agent_tokens(account_id);
CREATE TABLE IF NOT EXISTS cli_logins (
  state         TEXT PRIMARY KEY,
  verifier_hash TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  account_id    TEXT,
  account_login TEXT,
  agent_token   TEXT,
  created_at    INTEGER NOT NULL
);
