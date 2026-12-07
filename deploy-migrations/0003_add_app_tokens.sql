-- Separate client credentials; never accepted by agent-token authentication.
CREATE TABLE IF NOT EXISTS app_logins (
 state TEXT PRIMARY KEY, verifier_hash TEXT NOT NULL, app TEXT NOT NULL,
 return_to TEXT NOT NULL, scopes TEXT NOT NULL, nodes TEXT,
 status TEXT NOT NULL DEFAULT 'pending', account_id TEXT, account_login TEXT,
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS client_tokens (
 id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL,
 app TEXT NOT NULL, scopes TEXT NOT NULL, nodes TEXT, created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_client_tokens_account ON client_tokens(account_id);
CREATE TABLE IF NOT EXISTS app_audit (
 id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, account_id TEXT, app TEXT,
 machine_id TEXT, operation TEXT NOT NULL, summary TEXT NOT NULL,
 result TEXT NOT NULL, duration_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_audit_account ON app_audit(account_id, created_at);
