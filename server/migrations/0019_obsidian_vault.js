/**
 * Obsidian vault structure.
 *
 * The documents themselves still live in `documents` — a note is a file, and
 * duplicating it here would mean two sources of truth for its content. These
 * tables hold only what a vault has *beyond* a folder:
 *
 *   obsidian_vaults  where the vault is, and when it was last indexed
 *   obsidian_notes   note identity: path, title, aliases, frontmatter
 *   obsidian_links   [[wiki links]], resolved to a document when possible
 *   obsidian_tags    inline and frontmatter tags
 *
 * `obsidian_links.to_document_id` is nullable on purpose: a link to a note that
 * does not exist yet is a real fact about the vault ("broken link"), and it
 * becomes resolvable on the next index without rewriting history.
 */
export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS obsidian_vaults (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      root_path    text NOT NULL,
      label        text NOT NULL,
      source_id    uuid,
      note_count   integer NOT NULL DEFAULT 0,
      link_count   integer NOT NULL DEFAULT 0,
      indexed_at   timestamptz,
      last_error   text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, root_path)
    );

    CREATE TABLE IF NOT EXISTS obsidian_notes (
      document_id  uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      vault_id     uuid NOT NULL REFERENCES obsidian_vaults(id) ON DELETE CASCADE,
      rel_path     text NOT NULL,
      title        text NOT NULL,
      aliases      text[] NOT NULL DEFAULT '{}',
      frontmatter  jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS obsidian_notes_vault_idx ON obsidian_notes (vault_id);
    CREATE INDEX IF NOT EXISTS obsidian_notes_title_idx ON obsidian_notes (tenant_id, lower(title));

    CREATE TABLE IF NOT EXISTS obsidian_links (
      id                bigserial PRIMARY KEY,
      tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      from_document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      to_document_id    uuid REFERENCES documents(id) ON DELETE SET NULL,
      to_title          text NOT NULL,
      target_key        text NOT NULL,
      alias             text,
      heading           text
    );
    CREATE INDEX IF NOT EXISTS obsidian_links_from_idx ON obsidian_links (tenant_id, from_document_id);
    CREATE INDEX IF NOT EXISTS obsidian_links_to_idx ON obsidian_links (tenant_id, to_document_id);
    CREATE INDEX IF NOT EXISTS obsidian_links_target_idx ON obsidian_links (tenant_id, target_key);

    CREATE TABLE IF NOT EXISTS obsidian_tags (
      tenant_id    uuid NOT NULL,
      document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      tag          text NOT NULL,
      PRIMARY KEY (document_id, tag)
    );
    CREATE INDEX IF NOT EXISTS obsidian_tags_tag_idx ON obsidian_tags (tenant_id, tag);
  `);
}

export async function down(pgm) {
  pgm.sql(`
    DROP TABLE IF EXISTS obsidian_tags;
    DROP TABLE IF EXISTS obsidian_links;
    DROP TABLE IF EXISTS obsidian_notes;
    DROP TABLE IF EXISTS obsidian_vaults;
  `);
}
