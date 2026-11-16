/**
 * Migration 0013 - platform updates.
 *
 * Schema only; the behaviour lives in the services. One migration rather than
 * ten because these arrived as a single batch of work and the tables are
 * independent of one another.
 *
 * Covers:
 *   1. Role-based access          -> roles, user_roles
 *   7. Shared change document     -> change_documents, change_parties,
 *                                    change_links, change_entries
 *   5. Document scheduler         -> delivery_schedules, delivery_log
 *   3. Meeting notes              -> meetings, meeting_actions
 *  10. Frequency-based refresh    -> file_sources columns + refresh_runs
 *   6. Document generation        -> generated_documents
 *
 * Row-level security is deliberately NOT enabled here: the tables that have it
 * (documents, chunks, acl_entries) were built with policies in 0004, while the
 * newer tables (departments, conversation_turns, file_sources) rely on explicit
 * tenant_id filtering through queryAs, which sets app.tenant_id per
 * transaction. These follow the newer pattern.
 */
export const shorthands = undefined;

export async function up(pgm) {
  // ---------------------------------------------------------------- 1. roles
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS roles (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    uuid NOT NULL,
      name         text NOT NULL,
      slug         text NOT NULL,
      permissions  jsonb NOT NULL DEFAULT '{}'::jsonb,
      is_system    boolean NOT NULL DEFAULT false,
      created_at   timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, slug)
    );
  `);

  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS user_roles (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid NOT NULL,
      user_id     uuid NOT NULL,
      role_id     uuid NOT NULL,
      granted_by  uuid,
      granted_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, user_id, role_id)
    );
  `);

  // ------------------------------------------- 7. shared change document
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS change_documents (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    uuid NOT NULL,
      title        text NOT NULL,
      owner_id     uuid,
      share_token  text UNIQUE,
      note         text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    );
  `);

  // Who may see a change document. 'owner' can edit it, 'party' can read and
  // acknowledge. This is what makes it "accessible to both the parties".
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS change_parties (
      id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id          uuid NOT NULL,
      change_document_id uuid NOT NULL,
      principal          text NOT NULL,
      party_role         text NOT NULL DEFAULT 'party',
      added_at           timestamptz NOT NULL DEFAULT now(),
      UNIQUE (change_document_id, principal)
    );
  `);

  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS change_links (
      id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id          uuid NOT NULL,
      change_document_id uuid NOT NULL,
      document_id        uuid NOT NULL,
      added_at           timestamptz NOT NULL DEFAULT now(),
      UNIQUE (change_document_id, document_id)
    );
  `);

  // One row per detected change to any linked document. This is the single
  // document that "notifies and marks all the changes for multiple documents".
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS change_entries (
      id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id          uuid NOT NULL,
      change_document_id uuid NOT NULL,
      document_id        uuid,
      kind               text NOT NULL,
      field              text,
      old_value          text,
      new_value          text,
      actor              text,
      created_at         timestamptz NOT NULL DEFAULT now(),
      acknowledged_at    timestamptz,
      acknowledged_by    text
    );
  `);

  await pgm.sql(
    'CREATE INDEX IF NOT EXISTS idx_change_entries_doc ON change_entries(change_document_id, created_at DESC);',
  );

  // ------------------------------------------------- 5. delivery schedules
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS delivery_schedules (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id     uuid NOT NULL,
      user_id       uuid,
      document_id   uuid NOT NULL,
      channel       text NOT NULL DEFAULT 'email',
      recipient     text NOT NULL,
      cadence       text NOT NULL DEFAULT 'once',
      scheduled_for timestamptz,
      next_run_at   timestamptz,
      last_run_at   timestamptz,
      status        text NOT NULL DEFAULT 'active',
      note          text,
      created_at    timestamptz NOT NULL DEFAULT now()
    );
  `);

  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS delivery_log (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid NOT NULL,
      schedule_id uuid NOT NULL,
      sent_at     timestamptz NOT NULL DEFAULT now(),
      status      text NOT NULL,
      detail      text
    );
  `);

  // ------------------------------------------------------- 3. meeting notes
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS meetings (
      id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id          uuid NOT NULL,
      title              text NOT NULL,
      occurred_at        timestamptz,
      source_document_id uuid,
      attendees          jsonb NOT NULL DEFAULT '[]'::jsonb,
      summary            text,
      created_by         uuid,
      created_at         timestamptz NOT NULL DEFAULT now()
    );
  `);

  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS meeting_actions (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid NOT NULL,
      meeting_id  uuid NOT NULL,
      text        text NOT NULL,
      owner       text,
      due_at      timestamptz,
      status      text NOT NULL DEFAULT 'open',
      created_at  timestamptz NOT NULL DEFAULT now()
    );
  `);

  // -------------------------------------------------- 10. refresh settings
  await pgm.sql(`
    ALTER TABLE file_sources
      ADD COLUMN IF NOT EXISTS refresh_interval_minutes integer NOT NULL DEFAULT 7,
      ADD COLUMN IF NOT EXISTS last_refresh_at timestamptz,
      ADD COLUMN IF NOT EXISTS refresh_mode text NOT NULL DEFAULT 'scan';
  `);

  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS refresh_runs (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id     uuid NOT NULL,
      source_id     uuid NOT NULL,
      started_at    timestamptz NOT NULL DEFAULT now(),
      finished_at   timestamptz,
      indexed       integer NOT NULL DEFAULT 0,
      skipped       integer NOT NULL DEFAULT 0,
      failed        integer NOT NULL DEFAULT 0,
      status        text NOT NULL DEFAULT 'running',
      detail        text
    );
  `);

  // ------------------------------------------------ 6. generated documents
  await pgm.sql(`
    CREATE TABLE IF NOT EXISTS generated_documents (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id     uuid NOT NULL,
      document_id   uuid,
      prompt        text,
      title         text,
      format        text NOT NULL DEFAULT 'docx',
      bytes         integer,
      created_by    uuid,
      created_at    timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(pgm) {
  await pgm.sql(`
    DROP TABLE IF EXISTS generated_documents;
    DROP TABLE IF EXISTS refresh_runs;
    ALTER TABLE file_sources
      DROP COLUMN IF EXISTS refresh_interval_minutes,
      DROP COLUMN IF EXISTS last_refresh_at,
      DROP COLUMN IF EXISTS refresh_mode;
    DROP TABLE IF EXISTS meeting_actions;
    DROP TABLE IF EXISTS meetings;
    DROP TABLE IF EXISTS delivery_log;
    DROP TABLE IF EXISTS delivery_schedules;
    DROP TABLE IF EXISTS change_entries;
    DROP TABLE IF EXISTS change_links;
    DROP TABLE IF EXISTS change_parties;
    DROP TABLE IF EXISTS change_documents;
    DROP TABLE IF EXISTS user_roles;
    DROP TABLE IF EXISTS roles;
  `);
}
