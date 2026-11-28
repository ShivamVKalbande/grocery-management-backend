-- Accounts the owner (or platform admin) creates get a one-time temporary password, different for each person.
-- Until the person sets their own, signing in only lets them choose a new password. Unused temporary passwords expire.
ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN temp_password_expires_at TIMESTAMPTZ;
