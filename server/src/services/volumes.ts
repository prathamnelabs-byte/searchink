/**
 * Removable and external storage.
 *
 * A pen drive is identified by its VOLUME SERIAL, never by its drive letter.
 * Windows assigns letters on connect and reassigns them freely - a drive that is
 * E: today is F: tomorrow, and the same stick can be G: on a different machine.
 * If the letter were the identity, plugging the drive back in would index the
 * whole device a second time under a new source name, and search would return
 * every file twice.
 *
 * The second problem this solves is unplugging. The existing scan treats a file
 * it cannot see as gone: markMissingExcept moves it to status 'deleted'. For an
 * internal folder that is correct - a deleted file is deleted. For a pen drive
 * it is wrong and destructive-looking: pulling the stick out would mark hundreds
 * of documents deleted, and search would go empty until it was plugged back in
 * and fully re-indexed. So a document on a disconnected volume becomes
 * 'offline': still present, still shown in search (labelled), and restored with
 * no re-index the moment the device returns.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { queryAs } from '../db.js';

const run = promisify(execFile);

export interface Volume {
  /** Stable identity. Serial when available, else a label+size fingerprint. */
  device_serial: string;
  letter: string;
  mount_path: string;
  label: string | null;
  /** 'removable' | 'fixed' | 'network' | 'cdrom' | 'unknown' */
  drive_type: string;
  capacity_bytes: number | null;
  free_bytes: number | null;
  file_system: string | null;
}

const DRIVE_TYPES: Record<number, string> = {
  2: 'removable',
  3: 'fixed',
  4: 'network',
  5: 'cdrom',
  6: 'ram',
};

/**
 * Enumerate mounted volumes.
 *
 * Goes through Win32_LogicalDisk rather than assuming drive letters exist,
 * because a network share or a mounted image has no letter of its own. Any
 * failure returns an empty list rather than throwing: a machine where volume
 * detection is unavailable should still serve search, and an empty list reads
 * as "nothing to connect" instead of breaking the Sources page.
 */
export async function detectVolumes(): Promise<{ volumes: Volume[]; ok: boolean }> {
  const ps = `Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,VolumeSerialNumber,Size,FreeSpace,FileSystem | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
    const parsed = JSON.parse(stdout.trim() || '[]');
    const rows = Array.isArray(parsed) ? parsed : [parsed];

    const volumes = rows
      .map((r: Record<string, unknown>): Volume | null => {
        // DeviceID arrives as "C:" - strip both the colon and the slash so the
        // letter is a bare "C". Keeping the colon made every letter comparison
        // in the UI and in the tests fail silently against "C".
        const letter = String(r.DeviceID ?? '').replace(/[:\\]+$/, '');
        if (!letter) return null;
        const driveType = DRIVE_TYPES[Number(r.DriveType)] ?? 'unknown';
        const size = r.Size == null ? null : Number(r.Size);
        const serial = r.VolumeSerialNumber ? String(r.VolumeSerialNumber).trim() : '';
        // Fall back to a fingerprint when Windows reports no serial (some
        // network shares and virtual mounts do not).
        const identity = serial
          ? serial.toUpperCase()
          : createHash('sha1')
              .update(`${r.VolumeName ?? ''}|${size ?? 0}`)
              .digest('hex')
              .slice(0, 16);
        return {
          device_serial: identity,
          letter,
          mount_path: `${letter}\\`,
          label: r.VolumeName ? String(r.VolumeName) : null,
          drive_type: driveType,
          capacity_bytes: size,
          free_bytes: r.FreeSpace == null ? null : Number(r.FreeSpace),
          file_system: r.FileSystem ? String(r.FileSystem) : null,
        };
      })
      .filter((v: Volume | null): v is Volume => v !== null);

    return { volumes, ok: true };
  } catch {
    // `ok: false` is load-bearing. An empty list and a FAILED query mean
    // different things, and treating them the same would mark every connected
    // device offline - a detection glitch would empty search.
    return { volumes: [], ok: false };
  }
}

export interface VolumeRow extends Volume {
  id: string;
  status: string;
  file_source_id: number | null;
  source_connector: string | null;
  source_status: string | null;
  document_count: number;
  indexed_count: number;
  offline_count: number;
  last_seen_at: string;
}

/**
 * Bring the stored volume list in line with what is actually mounted.
 *
 * Volumes that have vanished are marked 'offline', never removed - their
 * documents stay searchable and the record is what lets a replug be recognised.
 */
export async function syncVolumes(tenantId: string): Promise<Volume[]> {
  const { volumes: all, ok } = await detectVolumes();

  // The disk Windows itself runs from is not an "external device". Registering it
  // made the OS drive (C:) appear under "Pen drives and external disks" with a
  // "Connect as source" button — reported as the existing drive being treated as
  // an external one. A fixed disk that is NOT the system/app disk is still
  // registrable, because many external SSDs report DriveType=3.
  const letterOf = (v: Volume): string => String(v.letter ?? '').replace(/[:\/]/g, '').toUpperCase();
  const sysLetter = String(process.env.SystemDrive ?? 'C:').replace(/[:\/]/g, '').toUpperCase();
  const appLetter = (process.cwd().slice(0, 2) || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  const isSystemVolume = (v: Volume): boolean => {
    const l = letterOf(v);
    if (!l) return false;
    if (l === sysLetter) return true;
    return l === appLetter && v.drive_type === 'fixed';
  };

  const mounted = all.filter((v) => !isSystemVolume(v));
  const seen = mounted.map((v) => v.device_serial);

  // Drop any system-disk row left over from before this rule, but only when it
  // never became a source — a source must not be silently deleted.
  const sysSerials = all.filter(isSystemVolume).map((v) => v.device_serial);
  if (sysSerials.length) {
    await queryAs(
      tenantId,
      `DELETE FROM storage_volumes
        WHERE tenant_id = $1 AND device_serial = ANY($2::text[])
          AND file_source_id IS NULL`,
      [tenantId, sysSerials],
    ).catch(() => undefined);
  }

  for (const v of mounted) {
    await queryAs(
      tenantId,
      `INSERT INTO storage_volumes
         (tenant_id, device_serial, label, drive_type, current_letter, mount_path,
          capacity_bytes, free_bytes, status, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'online',now())
       ON CONFLICT (tenant_id, device_serial) DO UPDATE
         SET label = EXCLUDED.label,
             drive_type = EXCLUDED.drive_type,
             -- The letter is recorded, not trusted: it is what the UI shows,
             -- while device_serial remains the identity.
             current_letter = EXCLUDED.current_letter,
             mount_path = EXCLUDED.mount_path,
             capacity_bytes = EXCLUDED.capacity_bytes,
             free_bytes = EXCLUDED.free_bytes,
             status = 'online',
             last_seen_at = now()`,
      [tenantId, v.device_serial, v.label, v.drive_type, v.letter, v.mount_path,
       v.capacity_bytes, v.free_bytes],
    );
  }

  // Only reconcile when detection actually succeeded. See detectVolumes().
  const gone = ok
    ? await queryAs<{ id: string; device_serial: string; file_source_id: number | null }>(
        tenantId,
        `UPDATE storage_volumes
            SET status = 'offline'
          WHERE tenant_id = $1
            AND status = 'online'
            AND NOT (device_serial = ANY($2::text[]))
          RETURNING id::text, device_serial, file_source_id`,
        [tenantId, seen],
      )
    : { rows: [] as { id: string; device_serial: string; file_source_id: number | null }[] };

  // A volume that went away takes its source offline, and its documents with it.
  for (const g of gone.rows) {
    if (!g.file_source_id) continue;
    await takeSourceOffline(tenantId, String(g.file_source_id));
  }

  return mounted;
}

/** Every known volume with its live counts. */
export async function listVolumes(tenantId: string): Promise<VolumeRow[]> {
  const r = await queryAs<VolumeRow>(
    tenantId,
    `SELECT v.id::text, v.device_serial, v.label, v.drive_type, v.current_letter,
            COALESCE(v.mount_path, v.current_letter || '\\') AS mount_path,
            v.capacity_bytes, v.free_bytes, NULL::text AS file_system,
            v.status, v.file_source_id, v.last_seen_at,
            s.connector AS source_connector, s.status AS source_status,
            COALESCE((
              SELECT count(*) FROM documents d
               WHERE d.tenant_id = v.tenant_id AND d.connector = s.connector
                 AND d.status <> 'deleted'
            ), 0)::int AS document_count,
            COALESCE((
              SELECT count(*) FROM documents d
               WHERE d.tenant_id = v.tenant_id AND d.connector = s.connector
                 AND d.status = 'indexed'
            ), 0)::int AS indexed_count,
            COALESCE((
              SELECT count(*) FROM documents d
               WHERE d.tenant_id = v.tenant_id AND d.connector = s.connector
                 AND d.status = 'offline'
            ), 0)::int AS offline_count
       FROM storage_volumes v
       LEFT JOIN file_sources s ON s.tenant_id = v.tenant_id AND s.id = v.file_source_id
      WHERE v.tenant_id = $1
      ORDER BY v.status = 'online' DESC, v.last_seen_at DESC`,
    [tenantId],
  );
  return r.rows.map((v) => ({
    ...v,
    capacity_bytes: v.capacity_bytes == null ? null : Number(v.capacity_bytes),
    free_bytes: v.free_bytes == null ? null : Number(v.free_bytes),
    document_count: Number(v.document_count),
    indexed_count: Number(v.indexed_count),
    offline_count: Number(v.offline_count),
  }));
}

function slugFor(v: { label: string | null; device_serial: string }): string {
  const raw = (v.label || `volume-${v.device_serial.slice(0, 6)}`).toLowerCase();
  return raw.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'volume';
}

/**
 * Connect a volume as a searchable source.
 *
 * If this volume was connected before at a different letter, the EXISTING source
 * is repointed rather than a new one created. That is the whole point of
 * tracking the serial: the documents keep their identity, so nothing is
 * re-indexed and nothing is duplicated.
 */
export async function connectVolume(tenantId: string, volumeId: string, ownerId?: string | null) {
  const vol = await queryAs<{
    id: string; device_serial: string; label: string | null; drive_type: string;
    current_letter: string | null; mount_path: string | null;
    status: string; file_source_id: number | null;
  }>(
    tenantId,
    `SELECT id::text, device_serial, label, drive_type, current_letter, mount_path,
            status, file_source_id
       FROM storage_volumes WHERE tenant_id = $1 AND id = $2`,
    [tenantId, volumeId],
  );
  const v = vol.rows[0];
  if (!v) throw Object.assign(new Error('volume not found'), { statusCode: 404 });
  if (v.status !== 'online') {
    throw Object.assign(
      new Error('that device is not connected right now — plug it in and rescan'),
      { statusCode: 409 },
    );
  }
  const rootPath = v.mount_path || `${v.current_letter}\\`;

  let sourceId = v.file_source_id;
  if (sourceId) {
    // Repoint the existing source at wherever the device is mounted now.
    await queryAs(
      tenantId,
      `UPDATE file_sources
          SET root_path = $3, status = 'active', last_error = NULL
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, sourceId, rootPath],
    );
    // Its documents were offline; the device is back, so bring them back.
    await bringSourceOnline(tenantId, String(sourceId));
  } else {
    const label = v.label || `Volume ${v.device_serial.slice(0, 6)}`;
    const connector = `local-${slugFor({ device_serial: v.device_serial, label: v.label ?? null })}`;

    // file_sources is UNIQUE (tenant_id, connector). The volume row and the
    // source row can get out of step - a volume record recreated after a reset,
    // or a source whose volume link was lost - and a blind INSERT then fails the
    // whole connect. Adopt the existing source instead, so connecting the same
    // device is idempotent rather than a 500.
    const existing = await queryAs<{ id: number }>(
      tenantId,
      'SELECT id FROM file_sources WHERE tenant_id = $1 AND connector = $2',
      [tenantId, connector],
    );

    if (existing.rows[0]) {
      sourceId = existing.rows[0].id;
      await queryAs(
        tenantId,
        `UPDATE file_sources
            SET root_path = $3, label = $4, status = 'active', last_error = NULL
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, sourceId, rootPath, label],
      );
    } else {
      const ins = await queryAs<{ id: number }>(
        tenantId,
        `INSERT INTO file_sources
           (tenant_id, owner_id, kind, label, root_path, connector, status)
         VALUES ($1,$2,'local',$3,$4,$5,'active')
         RETURNING id`,
        [tenantId, ownerId ?? null, label, rootPath, connector],
      );
      sourceId = ins.rows[0]!.id;
    }

    await queryAs(
      tenantId,
      'UPDATE storage_volumes SET file_source_id = $3 WHERE tenant_id = $1 AND id = $2',
      [tenantId, volumeId, sourceId],
    );
  }

  return { source_id: sourceId, root_path: rootPath, connector: await connectorOf(tenantId, sourceId) };
}

async function connectorOf(tenantId: string, sourceId: number): Promise<string | null> {
  const r = await queryAs<{ connector: string }>(
    tenantId,
    'SELECT connector FROM file_sources WHERE tenant_id = $1 AND id = $2',
    [tenantId, sourceId],
  );
  return r.rows[0]?.connector ?? null;
}

/**
 * Mark a source's documents offline.
 *
 * Deliberately NOT markMissingExcept, which sets 'deleted'. A disconnected
 * volume is temporarily unreachable, not destroyed.
 */
export async function takeSourceOffline(tenantId: string, sourceId: string): Promise<number> {
  const connector = await connectorOf(tenantId, Number(sourceId));
  if (!connector) return 0;
  const r = await queryAs(
    tenantId,
    `UPDATE documents SET status = 'offline', updated_at = now()
      WHERE tenant_id = $1 AND connector = $2 AND status = 'indexed'`,
    [tenantId, connector],
  );
  await queryAs(
    tenantId,
    `UPDATE file_sources SET status = 'offline' WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId],
  );
  return r.rowCount ?? 0;
}

/** Bring a source's documents back when the device returns. */
export async function bringSourceOnline(tenantId: string, sourceId: string): Promise<number> {
  const connector = await connectorOf(tenantId, Number(sourceId));
  if (!connector) return 0;
  const r = await queryAs(
    tenantId,
    `UPDATE documents SET status = 'indexed', updated_at = now()
      WHERE tenant_id = $1 AND connector = $2 AND status = 'offline'`,
    [tenantId, connector],
  );
  await queryAs(
    tenantId,
    `UPDATE file_sources SET status = 'active' WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId],
  );
  return r.rowCount ?? 0;
}
