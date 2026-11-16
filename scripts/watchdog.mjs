#!/usr/bin/env node
/**
 * SearchInk watchdog.
 *
 * Keeps the database and the engine alive. They die independently: PostgreSQL
 * aborts when Windows runs out of memory (0xC0000142), and the Node server then
 * fails every request. Opening the UI in that state shows a connection error
 * instead of a product.
 *
 * Written in Node rather than PowerShell: it is already required here, it can be
 * tested directly, and it has no execution-policy or quoting surprises.
 *
 *   node scripts/watchdog.mjs
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const PG_BIN = join(ROOT, '.data', 'pgvenv', 'Lib', 'site-packages', 'pgserver', 'pginstall', 'bin', 'postgres.exe');
const PG_DATA = join(ROOT, '.data', 'pgdata');
const PG_LOG = join(ROOT, '.data', 'postgres.log');
const SERVER = join(ROOT, 'server');
const API_LOG = 'C:\\Users\\Public\\nelabs-search.log';
const WATCH_LOG = 'C:\\Users\\Public\\searchink-watchdog.log';

const PG_PORT = 5433;
const API_PORT = 8790;
const INTERVAL = 20_000;

function log(msg) {
  const line = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}  ${msg}\n`;
  try { appendFileSync(WATCH_LOG, line); } catch { /* nothing else to do */ }
}

function isUp(port, timeout = 1200) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function track(name, child) {
  child.on('error', (e) => log(`${name} failed to start: ${e.message}`));
  return child;
}

function startPostgres() {
  if (!existsSync(PG_BIN)) { log(`postgres.exe missing at ${PG_BIN}`); return; }
  mkdirSync(join(ROOT, '.data'), { recursive: true });
  // Start through infra/start-db-hidden.vbs, NOT directly. Starting postgres.exe
  // with no console (windowsHide + detached) makes Windows allocate a brand new
  // VISIBLE console window for every backend it forks - one popup per database
  // connection, and closing one kills that backend mid-COMMIT (0xC000013A).
  // The launcher gives the postmaster a single hidden console that every
  // backend inherits, so no window is ever created.
  const launcher = join(ROOT, 'infra', 'start-db-hidden.vbs');
  if (existsSync(launcher)) {
    const child = track('postgres', spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'),
      [launcher], { windowsHide: true, stdio: 'ignore' }));
    child.unref();
    log(`database was down - started postgres on ${PG_PORT} via hidden-console launcher`);
    return;
  }
  const out = openSync(PG_LOG, 'a');
  const child = track('postgres', spawn(PG_BIN, [
    '-D', PG_DATA, '-p', String(PG_PORT), '-c', 'listen_addresses=127.0.0.1',
  ], { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: ROOT }));
  child.unref();
  log(`database was down - started postgres on ${PG_PORT} (fallback, no launcher)`);
}

function startApi() {
  if (!existsSync(join(SERVER, 'dist', 'index.js'))) { log('dist/index.js missing'); return; }
  const out = openSync(API_LOG, 'a');
  const child = track('api', spawn(process.execPath, ['dist/index.js'], {
    cwd: SERVER, detached: true, stdio: ['ignore', out, out], windowsHide: true,
  }));
  child.unref();
  log(`engine was down - started node on ${API_PORT}`);
}

log(`watchdog started (pid ${process.pid})`);

// Single instance. The login launcher and a manual start must not race, or two
// watchdogs can both see a service down and try to start it at the same moment.
const LOCK = join(ROOT, '.data', 'watchdog.pid');
try {
  if (existsSync(LOCK)) {
    const other = Number(readFileSync(LOCK, 'utf8').trim());
    if (other && other !== process.pid) {
      try {
        process.kill(other, 0);           // throws if that pid is gone
        log(`another watchdog is running (pid ${other}) - exiting`);
        process.exit(0);
      } catch { /* stale lock, take over */ }
    }
  }
} catch { /* unreadable lock, take over */ }
writeFileSync(LOCK, String(process.pid));
const release = () => { try { if (Number(readFileSync(LOCK, 'utf8').trim()) === process.pid) unlinkSync(LOCK); } catch {} };
process.on('exit', release);
process.on('SIGINT', () => { release(); process.exit(0); });

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    if (!(await isUp(PG_PORT))) {
      startPostgres();
      for (let i = 0; i < 30 && !(await isUp(PG_PORT)); i++) await new Promise(r => setTimeout(r, 500));
      log(`database ${(await isUp(PG_PORT)) ? 'is up' : 'STILL DOWN'}`);
    }
    if (!(await isUp(API_PORT))) {
      startApi();
      for (let i = 0; i < 30 && !(await isUp(API_PORT)); i++) await new Promise(r => setTimeout(r, 500));
      log(`engine ${(await isUp(API_PORT)) ? 'is up' : 'STILL DOWN'}`);
    }
  } catch (e) {
    log(`tick error: ${e.message}`);
  } finally {
    running = false;
  }
}

await tick();
setInterval(tick, INTERVAL);
