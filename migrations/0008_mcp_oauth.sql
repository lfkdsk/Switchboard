-- OAuth 2.1 public clients and short-lived MCP credentials.
-- Secrets (authorization codes, access tokens, refresh tokens) are stored only
-- as SHA-256 hashes. Existing app_logins/client_tokens remain valid.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_registration_limits (
  bucket       TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_authorizations (
  id               TEXT PRIMARY KEY,
  client_id        TEXT NOT NULL,
  redirect_uri     TEXT NOT NULL,
  code_challenge   TEXT NOT NULL,
  state            TEXT,
  resource         TEXT NOT NULL,
  requested_scopes TEXT NOT NULL,
  selected_scopes  TEXT,
  nodes            TEXT,
  status           TEXT NOT NULL DEFAULT 'pending',
  account_id       TEXT,
  account_login    TEXT,
  code_hash        TEXT UNIQUE,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_authorizations_client
  ON oauth_authorizations(client_id, created_at);

CREATE TABLE IF NOT EXISTS oauth_grants (
  id                 TEXT PRIMARY KEY,
  client_id          TEXT NOT NULL,
  account_id         TEXT NOT NULL,
  app                TEXT NOT NULL,
  scopes             TEXT NOT NULL,
  nodes              TEXT NOT NULL,
  access_token_hash  TEXT NOT NULL UNIQUE,
  access_expires_at  INTEGER NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  refresh_expires_at INTEGER NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  revoked_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_account
  ON oauth_grants(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_client
  ON oauth_grants(client_id, account_id);
