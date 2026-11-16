/**
 * A messaging connector that is not OAuth has no tokens.
 *
 * `connector_accounts` was modelled on Google's flow, so the three token columns
 * were NOT NULL. WhatsApp arrives over a bridge with no access token, no refresh
 * token and no expiry — and without a row it cannot persist its sync cursor, so
 * every poll re-reads from the beginning and the background pass has no tenant
 * to look up. Allow those columns to be absent rather than storing empty strings
 * that pretend a credential exists.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE connector_accounts ALTER COLUMN access_token_encrypted DROP NOT NULL;
    ALTER TABLE connector_accounts ALTER COLUMN refresh_token_encrypted DROP NOT NULL;
    ALTER TABLE connector_accounts ALTER COLUMN token_expires_at DROP NOT NULL;
  `);
}

export async function down(pgm) {
  pgm.sql(`
    ALTER TABLE connector_accounts ALTER COLUMN token_expires_at SET NOT NULL;
    ALTER TABLE connector_accounts ALTER COLUMN refresh_token_encrypted SET NOT NULL;
    ALTER TABLE connector_accounts ALTER COLUMN access_token_encrypted SET NOT NULL;
  `);
}
