// Clients live in the database:
//   clients  (hash)  id -> settings: username, rules, dry run, active...
//   tokens   (hash)  id -> the client's Instagram access token (kept apart so
//                         the admin panel never shows or overwrites it)
import { randomBytes } from 'node:crypto';
import { db, ck, toObj, safeJson } from './db.js';
import { INVITE_TTL_S } from './config.js';

export async function listClients() {
  const all = toObj(await db().hgetall('clients'));
  return Object.values(all).map((s) => safeJson(s)).filter(Boolean)
    .sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0));
}

export async function getClient(id) {
  return safeJson(await db().hget('clients', String(id)));
}

export async function saveClient(c) {
  await db().hset('clients', { [String(c.id)]: JSON.stringify(c) });
  return c;
}

// Change some fields without overwriting others (read-modify-write).
export async function updateClient(id, changes) {
  const c = await getClient(id);
  if (!c) return null;
  Object.assign(c, typeof changes === 'function' ? changes(c) : changes);
  return saveClient(c);
}

export async function getTokenRecord(id) {
  return safeJson(await db().hget('tokens', String(id)));
}

export async function saveTokenRecord(id, rec) {
  await db().hset('tokens', { [String(id)]: JSON.stringify(rec) });
}

// Removes a client and everything stored about them.
export async function deleteClientData(id) {
  const r = db();
  const cid = String(id);
  const fixed = ['log', 'queue', 'items', 'posts', 'convs', 'conv_scan', 'users', 'usage', 'pause_until',
    'pause_strikes', 'waiting', 'lock', 'last_full'];
  await r.pipeline().hdel('clients', cid).hdel('tokens', cid).srem('active_queues', cid).hdel('last_full', cid)
    .del(...fixed.map((n) => ck(cid, n))).exec();
  // done:/cd:/calls: keys expire on their own within 30 days.
}

// ---------- invite links ----------

export async function createInvite(note) {
  const code = randomBytes(12).toString('base64url');
  await db().set('invite:' + code, JSON.stringify({ note: note || '', createdAt: Date.now() }), { ex: INVITE_TTL_S });
  return code;
}

export async function readInvite(code) {
  if (!code || !/^[A-Za-z0-9_-]{10,40}$/.test(code)) return null;
  return safeJson(await db().get('invite:' + code));
}

export async function useInvite(code) {
  await db().del('invite:' + code);
}

export async function listInvites() {
  // Small numbers only (a handful of open invites); SCAN keeps it simple.
  const r = db();
  const out = [];
  let cursor = '0';
  do {
    const [next, keys] = await r.scan(cursor, { match: 'invite:*', count: 100 });
    cursor = String(next);
    for (const k of keys) {
      const v = safeJson(await r.get(k));
      if (v) out.push({ code: k.slice(7), ...v });
    }
  } while (cursor !== '0');
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteInvite(code) {
  await db().del('invite:' + code);
}
