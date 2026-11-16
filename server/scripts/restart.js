/**
 * Restart helper.
 *
 * The server cannot restart itself: the process that would run the new code is
 * the one being replaced. So a small detached copy of Node waits for the old
 * process to exit, then starts a fresh one.
 *
 * This replaces a Python script at a hardcoded C:\Users\Public path, which only
 * existed on the machine the engine was built on — on any other laptop the
 * restart button returned 501.
 *
 * Spawned with process.execPath, so it needs no installed runtime of its own.
 *
 *   node scripts/restart.js <serverDir> <oldPid> <port>
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [serverDir, oldPidRaw, portRaw] = process.argv.slice(2);
const port = Number(portRaw || 8790);
const oldPid = Number(oldPidRaw || 0);

if (!serverDir || !existsSync(join(serverDir, 'dist', 'index.js'))) {
  console.error('restart: server directory not usable:', serverDir);
  process.exit(1);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Wait for the old process to actually release the port. Starting too early
// means the new process dies with EADDRINUSE and the engine stays down.
for (let i = 0; i < 120; i++) {
  if (!oldPid || !alive(oldPid)) break;
  await sleep(250);
}

const logPath = join(serverDir, '..', 'searchink.log');
const out = existsSync(logPath) ? openSync(logPath, 'a') : 'ignore';

const child = spawn(process.execPath, [join(serverDir, 'dist', 'index.js')], {
  cwd: serverDir,
  detached: true,
  stdio: ['ignore', out, out],
  windowsHide: true,
  env: { ...process.env, PORT: String(port) },
});
child.unref();

console.log('restart: started pid', child.pid);
