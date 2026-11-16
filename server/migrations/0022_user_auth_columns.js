/**
 * Authentication columns on `users`.
 *
 * These existed only in the development database — added by hand while building
 * the login flow, never captured as a migration. `0001_init` creates `users`
 * with five columns, so a fresh install came up with a schema that could not
 * authenticate anybody:
 *
 *   column "password_hash" of relation "users" does not exist
 *
 * Every column here is added conditionally so this is a no-op on databases that
 * already have them (including the one they were hand-added to).
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
  `);

  // password_hash is set for every account that can sign in with a password.
  // OIDC-only accounts leave it null, so it stays nullable on purpose.
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email));
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS users_email_lower_idx;
    ALTER TABLE users DROP COLUMN IF EXISTS last_login_at;
    ALTER TABLE users DROP COLUMN IF EXISTS email_verified_at;
    ALTER TABLE users DROP COLUMN IF EXISTS password_hash;
  `);
};
