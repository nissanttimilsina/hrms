-- Two-step verification (authenticator app). The secret column already existed (mfa_secret_enc);
-- this adds when it was turned on and the hashed one-time recovery codes.
ALTER TABLE users ADD COLUMN mfa_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN mfa_recovery_hashes text[] NOT NULL DEFAULT '{}';
ALTER TABLE platform_users ADD COLUMN mfa_enabled_at timestamptz;
ALTER TABLE platform_users ADD COLUMN mfa_recovery_hashes text[] NOT NULL DEFAULT '{}';
-- The company policy (who must use it) is the tenant setting 'security.require_mfa': 'off' | 'admins' | 'everyone'.
