/**
 * Print a signed object URL with an arbitrary TTL (default 1 second).
 *
 * Used by verify-phase3.sh to test task 3.4's expiry behaviour without waiting
 * five minutes: the configured TTL is asserted separately, and this proves the
 * signature actually stops working once `exp` passes.
 *
 * Run from the server directory so dotenv picks up server/.env:
 *   cd server && node ../infra/signed-url.mjs <object-key> [ttl-seconds]
 */
import { config } from '../server/dist/config.js';
import { signLocal } from '../server/dist/services/objectStore.js';

const key = process.argv[2];
if (!key) {
  console.error('usage: node signed-url.mjs <object-key> [ttl-seconds]');
  process.exit(2);
}
const ttl = Number(process.argv[3] ?? 1);
const exp = Math.floor(Date.now() / 1000) + (Number.isFinite(ttl) && ttl > 0 ? ttl : 1);
const encoded = key.split('/').map(encodeURIComponent).join('/');

console.log(
  `${config.OBJECT_BASE_URL}/objects/${encoded}?exp=${exp}&sig=${encodeURIComponent(
    signLocal(key, exp),
  )}`,
);
