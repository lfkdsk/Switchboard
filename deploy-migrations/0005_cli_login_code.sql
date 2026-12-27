-- The code a CLI shows in its terminal for the person approving its sign-in to
-- compare. NULL for a CLI that shows none.
ALTER TABLE cli_logins ADD COLUMN user_code TEXT;
