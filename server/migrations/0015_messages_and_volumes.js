/**
 * Messages, threads and removable storage.
 *
 * Three related additions:
 *
 * 1. Conversation indexing. Email and chat messages become first-class indexed
 *    content, so the assistant can answer questions *about* an exchange rather
 *    than only about files that arrived through it. The same schema serves
 *    every platform - a connector difference is a row value, not a new table -
 *    so the conversation surface is written once.
 *
 * 2. Threads. A message is rarely useful alone; the thread is the unit a person
 *    recognises. Threads carry the participants and the ordering used by the
 *    conversation view.
 *
 * 3. Removable volumes. A pen drive is identified by its volume serial, not its
 *    drive letter, because the letter is assigned by Windows and changes. The
 *    serial is what lets a reconnected drive be recognised as the same device
 *    instead of being indexed a second time.
 *
 * Messages are ALSO ingested as documents (documents.connector = the platform,
 * external_id = the message id). That is deliberate: it means messages inherit
 * search, embeddings, permission filtering, de-duplication and assistant
 * grounding without any of those subsystems needing to know messages exist.
 * messages.document_id points back at that row so the conversation view and the
 * search index cannot drift apart.
 */

export const shorthands = undefined;

export async function up(pgm) {
  // ---------------------------------------------------------------- volumes
  pgm.createTable('storage_volumes', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true },
    /** Volume serial number: stable across unplug/replug and letter changes. */
    device_serial: { type: 'text', notNull: true },
    label: { type: 'text' },
    /** 'removable' | 'fixed' | 'network' | 'cdrom' | 'unknown' */
    drive_type: { type: 'text', notNull: true, default: 'unknown' },
    current_letter: { type: 'text' },
    mount_path: { type: 'text' },
    file_source_id: { type: 'integer' },
    capacity_bytes: { type: 'bigint' },
    free_bytes: { type: 'bigint' },
    /** 'online' when mounted, 'offline' when unplugged. Never deleted. */
    status: { type: 'text', notNull: true, default: 'online' },
    first_seen_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    last_seen_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });
  pgm.addConstraint('storage_volumes', 'storage_volumes_serial_unique', {
    unique: ['tenant_id', 'device_serial'],
  });
  pgm.createIndex('storage_volumes', ['tenant_id', 'status']);

  // ---------------------------------------------------------------- threads
  pgm.createTable('message_threads', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true },
    /** 'gmail' | 'whatsapp' | ... - the connector that produced this thread. */
    connector: { type: 'text', notNull: true },
    /** The platform's own thread id, so re-syncs update instead of duplicate. */
    external_thread_id: { type: 'text', notNull: true },
    title: { type: 'text' },
    /** [{ name, address }] - everyone on the thread, for the people filter. */
    participants: { type: 'jsonb', notNull: true, default: pgm.func("'[]'::jsonb") },
    /** Denormalised for fast filtering: addresses and names, lowercased. */
    participant_keys: { type: 'text[]', notNull: true, default: pgm.func("'{}'::text[]") },
    last_message_at: { type: 'timestamptz' },
    message_count: { type: 'integer', notNull: true, default: 0 },
    source_id: { type: 'integer' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });
  pgm.addConstraint('message_threads', 'message_threads_external_unique', {
    unique: ['tenant_id', 'connector', 'external_thread_id'],
  });
  // The conversation list is ordered by recency, always within one tenant.
  pgm.createIndex('message_threads', ['tenant_id', 'last_message_at']);
  // People filter: "show me threads with this person".
  // GIN cannot index a plain uuid column - it has no default operator class for
  // uuid, so a multi-column GIN over (tenant_id, participant_keys) fails to
  // resolve. Index the array alone; tenant_id is covered by the btree above.
  pgm.sql(`
    CREATE INDEX message_threads_participants_gin
      ON message_threads USING gin (participant_keys)
  `);

  // ---------------------------------------------------------------- messages
  pgm.createTable('messages', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true },
    thread_id: {
      type: 'uuid',
      notNull: true,
      references: 'message_threads',
      onDelete: 'CASCADE',
    },
    connector: { type: 'text', notNull: true },
    external_id: { type: 'text', notNull: true },
    /** 'in' = received, 'out' = sent by the account holder. */
    direction: { type: 'text', notNull: true, default: 'in' },
    sender_name: { type: 'text' },
    sender_address: { type: 'text' },
    recipients: { type: 'jsonb', notNull: true, default: pgm.func("'[]'::jsonb") },
    occurred_at: { type: 'timestamptz' },
    subject: { type: 'text' },
    /** First line or two, for the list view without loading whole bodies. */
    snippet: { type: 'text' },
    body_text: { type: 'text' },
    has_attachments: { type: 'boolean', notNull: true, default: false },
    attachment_count: { type: 'integer', notNull: true, default: 0 },
    attachment_names: { type: 'text[]', notNull: true, default: pgm.func("'{}'::text[]") },
    /** The indexed documents row for this message. */
    document_id: { type: 'uuid' },
    content_hash: { type: 'text' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });
  pgm.addConstraint('messages', 'messages_external_unique', {
    unique: ['tenant_id', 'connector', 'external_id'],
  });
  pgm.createIndex('messages', ['tenant_id', 'thread_id', 'occurred_at']);
  pgm.createIndex('messages', ['tenant_id', 'occurred_at']);

  // Full-text search over message bodies, so "what did we agree about the
  // delivery date" is answerable from the conversation itself.
  pgm.sql(`
    CREATE INDEX messages_fts ON messages
      USING gin (to_tsvector('english', coalesce(subject,'') || ' ' || coalesce(body_text,'')))
  `);

  // ------------------------------------------- documents: offline + message
  // A document whose source is currently unplugged is 'offline', NOT 'deleted'.
  // The distinction matters: 'deleted' means the file is gone for good, and the
  // reaper is free to purge it. 'offline' means the bytes are merely unreachable
  // right now, so search can still show the document (marked as offline) and
  // reconnecting the device brings it back with no re-index.
  // documents.status has no CHECK constraint, so 'offline' is accepted as-is.
  pgm.createIndex('documents', ['connector', 'status']);
}

export async function down(pgm) {
  pgm.dropIndex('documents', ['connector', 'status']);
  pgm.dropTable('messages');
  pgm.dropTable('message_threads');
  pgm.dropTable('storage_volumes');
}
