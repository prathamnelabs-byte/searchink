/**
 * Migration 0009 - media layer (images + videos).
 *
 * A media file is still a row in `documents`: the same permissions, the same
 * open-the-original path, the same pinning. What it needs beyond that is
 * (a) technical metadata and (b) a visual fingerprint, because no text extractor
 * can read a photograph. Media frames hold CLIP vectors, so a query can be
 * matched against *what is in the picture* rather than only its filename.
 *
 * CLIP ViT-B/32 projects to 512 dimensions - deliberately a separate table from
 * `chunks.embedding vector(768)`, which is the text model's space. Mixing the two
 * would produce meaningless distances.
 */
export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE media_items (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,                  -- 'image' | 'video'
      width INT,
      height INT,
      duration_s REAL,
      codec TEXT,
      fps REAL,
      file_bytes BIGINT,
      taken_at TIMESTAMPTZ,                -- EXIF DateTimeOriginal when present
      camera TEXT,                         -- EXIF Make + Model
      gps TEXT,                            -- EXIF GPS as "lat,lon"
      thumb_key TEXT,                      -- object-store key of the thumbnail
      frames INT NOT NULL DEFAULT 0,       -- how many CLIP vectors exist
      probe_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (document_id)
    );
  `);
  pgm.sql('CREATE INDEX media_items_tenant_idx ON media_items (tenant_id, kind);');

  pgm.sql(`
    CREATE TABLE media_frames (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      media_item_id BIGINT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
      frame_index INT NOT NULL,
      t_seconds REAL,                      -- NULL for a still image
      embedding vector(512),               -- CLIP ViT-B/32, L2-normalised
      UNIQUE (media_item_id, frame_index)
    );
  `);
  pgm.sql('CREATE INDEX media_frames_tenant_idx ON media_frames (tenant_id, media_item_id);');
  pgm.sql('CREATE INDEX media_frames_embedding_idx ON media_frames USING ivfflat (embedding vector_cosine_ops) WITH (lists = 20);');
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS media_frames;');
  pgm.sql('DROP TABLE IF EXISTS media_items;');
}
