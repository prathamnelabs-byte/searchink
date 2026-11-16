/**
 * Record what each API call cost in tokens, not just how long it took.
 *
 * Call counts answer "is it used"; tokens answer "what does it cost", which is
 * the number that matters once a model provider is billing per token.
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE api_calls
      ADD COLUMN IF NOT EXISTS tokens_in  int NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS tokens_out int NOT NULL DEFAULT 0;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE api_calls
      DROP COLUMN IF EXISTS tokens_in,
      DROP COLUMN IF EXISTS tokens_out;
  `);
};
