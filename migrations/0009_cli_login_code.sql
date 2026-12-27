-- The code a CLI shows in its terminal for the person approving its sign-in to
-- compare. Apply once, before deploying the Worker that writes it, with:
--   npx wrangler d1 execute switchboard_db --local  --file migrations/0009_cli_login_code.sql
--   npx wrangler d1 execute switchboard_db --remote --file migrations/0009_cli_login_code.sql
--
-- Not idempotent: a duplicate-column error means this migration was already run.
ALTER TABLE cli_logins ADD COLUMN user_code TEXT;
