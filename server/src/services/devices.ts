/**
 * Device registration and the per-account device limit.
 *
 * Identity of a "device" is the `ns_device` cookie: one browser profile on one
 * machine. That is the only definition that survives reality — IP addresses
 * change, user agents are shared, and hardware fingerprints are a privacy
 * hazard. A cookie is honest about what it identifies.
 *
 * The limit is enforced at sign-in, not at request time. Refusing a request
 * would leave a signed-in session that silently half-works; refusing the sign-in
 * tells the person exactly what to do.
 */
import { query } from '../db.js';

export const MAX_DEVICES = Math.max(1, Number(process.env.MAX_DEVICES_PER_USER ?? 5));

export interface DeviceRow {
  id: string;
  device_key: string;
  label: string;
  ip: string | null;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

/** Turns a user agent into something a person recognises. */
export function deviceLabel(ua: string | undefined): string {
  if (!ua) return 'Unknown device';
  const browser =
    /Edg\//.test(ua) ? 'Edge' :
    /OPR\/|Opera/.test(ua) ? 'Opera' :
    /Chrome\//.test(ua) && !/Chromium/.test(ua) ? 'Chrome' :
    /Firefox\//.test(ua) ? 'Firefox' :
    /Safari\//.test(ua) ? 'Safari' :
    /curl|node|python|Postman/i.test(ua) ? 'API client' :
    'Browser';
  const os =
    /Windows NT/.test(ua) ? 'Windows' :
    /Mac OS X/.test(ua) ? 'macOS' :
    /Android/.test(ua) ? 'Android' :
    /iPhone|iPad/.test(ua) ? 'iOS' :
    /Linux/.test(ua) ? 'Linux' :
    '';
  return os ? `${browser} on ${os}` : browser;
}

export async function listDevices(userId: string): Promise<DeviceRow[]> {
  const r = await query<DeviceRow>(
    `SELECT id, device_key, label, ip, created_at::text, last_seen_at::text, revoked_at::text
       FROM devices
      WHERE user_id = $1
      ORDER BY revoked_at NULLS FIRST, last_seen_at DESC`,
    [userId],
  );
  return r.rows;
}

export async function activeDeviceCount(userId: string): Promise<number> {
  const r = await query<{ n: string }>(
    'SELECT count(*)::text AS n FROM devices WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * A person's device is a browser. Command-line clients are not devices: they
 * authenticate with a key, they never appear in "Access & Roles" as something a
 * human can recognise, and letting scripted sign-ins consume the browser cap
 * locks the real user out of their own application. They get a session without
 * a device row; the session works, the cap is untouched.
 */
export function isScriptClient(ua: string | undefined): boolean {
  if (!ua) return true;
  if (/Mozilla\/5\.0/i.test(ua)) return false;      // a real browser
  return /curl|wget|node|python|postman|insomnia|axios|undici|go-http-client|okhttp|powershell|java\//i.test(ua);
}

/**
 * Release devices that have not been seen for a month before judging the limit.
 * Without this a cap of five becomes a permanent lockout: old rows from another
 * laptop sit there forever and the person cannot sign in to remove them.
 */
const STALE_AFTER_DAYS = Math.max(1, Number(process.env.DEVICE_STALE_DAYS ?? 30));

async function pruneStaleDevices(userId: string, keepDeviceKey: string): Promise<number> {
  const r = await query(
    `UPDATE devices SET revoked_at = now()
      WHERE user_id = $1
        AND revoked_at IS NULL
        AND device_key <> $2
        AND last_seen_at < now() - ($3 || ' days')::interval`,
    [userId, keepDeviceKey, String(STALE_AFTER_DAYS)],
  );
  return r.rowCount ?? 0;
}

export interface RegisterResult {
  ok: boolean;
  deviceId: string | null;
  active: number;
  limit: number;
  devices: DeviceRow[];
}

/**
 * Register (or refresh) this device for the user, enforcing the limit.
 *
 * An already-known device never counts twice — signing in again from the same
 * laptop must not consume a second slot. A revoked device that signs in again is
 * treated as new, and therefore subject to the limit like anything else.
 */
export async function registerDevice(input: {
  tenantId: string;
  userId: string;
  deviceKey: string;
  userAgent?: string;
  ip?: string;
}): Promise<RegisterResult> {
  const label = deviceLabel(input.userAgent);

  /* A scripted client is not a device and must not take a browser slot. */
  if (isScriptClient(input.userAgent)) {
    return {
      ok: true,
      deviceId: null,
      active: await activeDeviceCount(input.userId),
      limit: MAX_DEVICES,
      devices: await listDevices(input.userId),
    };
  }

  /* Free anything dormant before deciding whether this person is at their cap. */
  const pruned = await pruneStaleDevices(input.userId, input.deviceKey);
  if (pruned > 0) {
    // nothing to log to the user; the count below reflects the new reality
  }

  const existing = await query<{ id: string; revoked_at: string | null }>(
    'SELECT id, revoked_at::text FROM devices WHERE user_id = $1 AND device_key = $2',
    [input.userId, input.deviceKey],
  );

  if (existing.rows.length && !existing.rows[0]!.revoked_at) {
    await query(
      `UPDATE devices SET last_seen_at = now(), ip = $3, label = $4
        WHERE user_id = $1 AND device_key = $2`,
      [input.userId, input.deviceKey, input.ip ?? null, label],
    );
    return {
      ok: true,
      deviceId: existing.rows[0]!.id,
      active: await activeDeviceCount(input.userId),
      limit: MAX_DEVICES,
      devices: await listDevices(input.userId),
    };
  }

  const active = await activeDeviceCount(input.userId);
  if (active >= MAX_DEVICES) {
    return {
      ok: false,
      deviceId: null,
      active,
      limit: MAX_DEVICES,
      devices: await listDevices(input.userId),
    };
  }

  const r = await query<{ id: string }>(
    `INSERT INTO devices (tenant_id, user_id, device_key, label, user_agent, ip)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, device_key)
     DO UPDATE SET revoked_at = NULL, last_seen_at = now(), ip = EXCLUDED.ip, label = EXCLUDED.label
     RETURNING id`,
    [input.tenantId, input.userId, input.deviceKey, label, input.userAgent ?? null, input.ip ?? null],
  );

  return {
    ok: true,
    deviceId: r.rows[0]!.id,
    active: active + 1,
    limit: MAX_DEVICES,
    devices: await listDevices(input.userId),
  };
}

export async function revokeDevice(userId: string, deviceId: string): Promise<boolean> {
  const r = await query(
    `UPDATE devices SET revoked_at = now()
      WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [userId, deviceId],
  );
  const changed = (r.rowCount ?? 0) > 0;
  if (changed) forgetDeviceStatus(deviceId);
  return changed;
}

/** Touch on use, so "last seen" means something. Fire-and-forget. */
export function touchDevice(userId: string, deviceKey: string): void {
  void query(
    'UPDATE devices SET last_seen_at = now() WHERE user_id = $1 AND device_key = $2',
    [userId, deviceKey],
  ).catch(() => {});
}

/**
 * Is this device still allowed to hold a session?
 *
 * Revoking a row must actually sign the device out. Sessions are signed cookies
 * with no server state, so without this check a removed device would keep
 * working for the full thirty days.
 *
 * Answers are cached for thirty seconds: a database read on every request would
 * cost more than the feature is worth, and half a minute is a fair delay for a
 * revocation to take effect.
 */
const statusCache = new Map<string, { active: boolean; at: number }>();
const STATUS_TTL_MS = 30_000;

export async function isDeviceActive(deviceId: string): Promise<boolean> {
  const hit = statusCache.get(deviceId);
  const now = Date.now();
  if (hit && now - hit.at < STATUS_TTL_MS) return hit.active;

  const r = await query<{ revoked_at: string | null }>(
    'SELECT revoked_at::text FROM devices WHERE id = $1',
    [deviceId],
  );
  // A session whose device row has vanished is treated as revoked.
  const active = r.rows.length > 0 && !r.rows[0]!.revoked_at;
  statusCache.set(deviceId, { active, at: now });
  return active;
}

/** Called when a device is revoked so the change is immediate, not delayed. */
export function forgetDeviceStatus(deviceId: string): void {
  statusCache.delete(deviceId);
}
