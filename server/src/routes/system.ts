/**
 * Engine lifecycle, so the UI can apply a configuration change without asking the
 * user to find a terminal.
 *
 * The restart is deliberately "exit and let a detached helper bring us back":
 * a process cannot reliably restart its own port, and the helper also covers the
 * case where this process refuses to die.
 */
import type { FastifyInstance } from 'fastify';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { requireSession, requireAdmin } from '../middleware/requestContext.js';
import { driveSetup } from '../services/driveSetup.js';
import { config } from '../config.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Resolved next to the code, not from a fixed absolute path: an install on
// another laptop lives somewhere else entirely. process.execPath is whichever
// node is running this server (bundled or installed), so no runtime is assumed.
const HERE = dirname(fileURLToPath(import.meta.url));
const RESTART_HELPER = join(HERE, '..', '..', 'scripts', 'restart.js');

let restartRequestedAt: number | null = null;

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/system/status', { preHandler: requireSession }, async () => ({
    version: '0.1.0',
    uptime_s: Math.round(process.uptime()),
    started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    pid: process.pid,
    drive: { configured: driveSetup().configured, is_stub: driveSetup().is_stub },
  }));

  app.post('/api/v1/system/restart', { preHandler: requireAdmin }, async (req, reply) => {
    if (!existsSync(RESTART_HELPER)) {
      return reply.code(501).send({ error: 'no_restart_helper', detail: 'Restart helper missing at ' + RESTART_HELPER });
    }
    if (restartRequestedAt && Date.now() - restartRequestedAt < 30_000) {
      return { ok: true, already_restarting: true };
    }
    restartRequestedAt = Date.now();
    req.log.info('restart requested from the UI');

    const child = spawn(process.execPath, [RESTART_HELPER, join(HERE, '..'), String(process.pid), String(config.PORT)], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();

    reply.send({ ok: true, note: 'Restarting the engine - the window will reconnect in a few seconds.' });
    // give the response time to leave before the port goes away
    setTimeout(() => process.exit(0), 900);
  });
}
