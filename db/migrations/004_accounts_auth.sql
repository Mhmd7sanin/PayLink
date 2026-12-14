-- Accounts authentication support.
-- The Phase 1 ERD modelled identity (app_user/account) but had no credential
-- storage. Passwords are stored only as scrypt hashes (salt:derived-key),
-- never in plain text. Existing rows (none in coursework data) keep NULL
-- until they set a password through the accounts module.

ALTER TABLE app_user
    ADD COLUMN IF NOT EXISTS password_hash TEXT;
