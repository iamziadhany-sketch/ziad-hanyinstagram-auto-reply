import { db, ck, logEvent, safeJson } from './db.js';
import {
  GRAPH_BASE, API_VERSION, HOURLY_CALL_BUDGET, SEND_STOP_PERCENT, FETCH_STOP_PERCENT,
} from './config.js';
import { getTokenRecord } from './clients.js';

// Error codes Instagram uses for "try again later".
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 32, 613]);
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

export class IgError extends Error {
  constructor({ status, code, subcode, message, temporary, rateLimited, tokenProblem }) {
    super(message);
    Object.assign(this, { status, code, subcode, temporary, rateLimited, tokenProblem });
  }
}

// ctx = { cid, token } for one client.
export async function contextFor(client) {
  const rec = await getTokenRecord(client.id);
  if (!rec?.token) throw new Error('This client has no Instagram connection. Send them a new Connect link.');
  return { cid: String(client.id), token: rec.token };
}

// ---------- call budget (per client) ----------
// Usage = the highest of: our own count of this client's calls in the last
// 60 minutes out of ~200, Instagram's per-account usage header, and the
// app-wide usage header (both fade out over an hour since they are rolling).

function readUsageHeaders(headers) {
  let app = null;
  let account = null;
  let regainMinutes = 0;
  try {
    const a = headers.get('x-app-usage');
    if (a) {
      const j = JSON.parse(a);
      app = Math.max(Number(j.call_count) || 0, Number(j.total_cputime) || 0, Number(j.total_time) || 0);
    }
  } catch {}
  try {
    const buc = headers.get('x-business-use-case-usage');
    if (buc) {
      for (const arr of Object.values(JSON.parse(buc))) {
        for (const u of arr || []) {
          account = Math.max(account ?? 0, Number(u.call_count) || 0, Number(u.total_cputime) || 0, Number(u.total_time) || 0);
          regainMinutes = Math.max(regainMinutes, Number(u.estimated_time_to_regain_access) || 0);
        }
      }
    }
  } catch {}
  return { app, account, regainMinutes };
}

async function recordCall(cid, headers) {
  const bucket = ck(cid, 'calls:' + Math.floor(Date.now() / 60000));
  const p = db().pipeline().incr(bucket).expire(bucket, 3700);
  if (headers) {
    const { app, account } = readUsageHeaders(headers);
    if (app != null) p.set('app_usage', JSON.stringify({ pct: app, at: Date.now() }), { ex: 7200 });
    if (account != null) p.set(ck(cid, 'usage'), JSON.stringify({ pct: account, at: Date.now() }), { ex: 7200 });
  }
  try { await p.exec(); } catch (e) { console.error('could not record call:', e.message); }
}

const fade = (h, now) => (h ? Math.max(0, h.pct * (1 - (now - h.at) / 3600000)) : 0);

// Call BEFORE spending an API call. purpose: 'send' or 'fetch'.
export async function gate(cid, purpose) {
  const now = Date.now();
  const minute = Math.floor(now / 60000);
  const buckets = Array.from({ length: 60 }, (_, i) => ck(cid, 'calls:' + (minute - i)));
  const vals = await db().mget(ck(cid, 'pause_until'), ck(cid, 'usage'), 'app_usage', ck(cid, 'waiting'), ...buckets);
  const pauseUntil = Number(vals[0] || 0);
  const waiting = vals[3] || null;
  const calls = vals.slice(4).reduce((sum, v) => sum + (Number(v) || 0), 0);
  const usage = Math.round(Math.max((calls / HOURLY_CALL_BUDGET) * 100, fade(safeJson(vals[1]), now), fade(safeJson(vals[2]), now)));
  const limit = purpose === 'send' ? SEND_STOP_PERCENT : FETCH_STOP_PERCENT;

  if (pauseUntil > now) {
    return { ok: false, usage, calls, waiting, pauseUntil, reason: `Instagram rate-limited this account. Waiting until ${new Date(pauseUntil).toISOString()}.` };
  }
  if (usage >= limit) {
    return { ok: false, usage, calls, waiting, reason: `API budget at ${usage}% (limit for ${purpose === 'send' ? 'replies' : 'checks'} is ${limit}%).` };
  }
  return { ok: true, usage, calls, waiting };
}

export async function noteWaiting(cid, g) {
  if (g.waiting) return;
  await db().set(ck(cid, 'waiting'), g.reason, { ex: 6 * 3600 });
  await logEvent(cid, { kind: 'system', result: 'paused', error: 'Stopped sending: ' + g.reason + ' Queued replies are safe and will go out automatically.' });
}

export async function noteResumed(cid, g) {
  if (!g.waiting) return;
  await db().del(ck(cid, 'waiting'));
  await logEvent(cid, { kind: 'system', result: 'resumed', error: `Budget back to ${g.usage}%. Sending again.` });
}

async function setPause(cid, headers) {
  const r = db();
  const strikes = await r.incr(ck(cid, 'pause_strikes'));
  await r.expire(ck(cid, 'pause_strikes'), 2 * 3600);
  const { regainMinutes } = headers ? readUsageHeaders(headers) : { regainMinutes: 0 };
  const minutes = Math.min(60, Math.max(regainMinutes, 15 * 2 ** (strikes - 1)));
  await r.set(ck(cid, 'pause_until'), String(Date.now() + minutes * 60000), { ex: minutes * 60 + 60 });
  await logEvent(cid, { kind: 'system', result: 'paused', error: `Instagram says we're sending too fast. Pausing this account for ${minutes} minutes.` });
}

async function pauseForToken(cid, message) {
  await db().set(ck(cid, 'pause_until'), String(Date.now() + 30 * 60000), { ex: 31 * 60 });
  await logEvent(cid, {
    kind: 'system', result: 'CONNECTION PROBLEM',
    error: `${message} — The Instagram connection stopped working. Send the client a new Connect link from the admin panel.`,
  });
}

// ---------- the API call itself ----------

export async function ig(ctx, method, pathOrUrl, { query, body } = {}) {
  let url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GRAPH_BASE}/${API_VERSION}${pathOrUrl}`;
  if (query) url += (url.includes('?') ? '&' : '?') + new URLSearchParams(query).toString();

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${ctx.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    await recordCall(ctx.cid, null);
    throw new IgError({ status: 0, code: 0, message: `Could not reach Instagram (${e.name}).`, temporary: true });
  }
  await recordCall(ctx.cid, res.headers);

  const data = safeJson(await res.text(), {});
  if (!res.ok || data.error) {
    const e = data.error || {};
    const code = Number(e.code) || 0;
    const err = new IgError({
      status: res.status,
      code,
      subcode: e.error_subcode,
      message: `${e.message || 'HTTP ' + res.status}${code ? ` (code ${code}${e.error_subcode ? '/' + e.error_subcode : ''})` : ''}`,
      temporary: TEMPORARY_CODES.has(code) || res.status >= 500 || res.status === 429,
      rateLimited: RATE_LIMIT_CODES.has(code) || res.status === 429,
      tokenProblem: code === 190,
    });
    if (err.rateLimited) await setPause(ctx.cid, res.headers);
    if (err.tokenProblem) await pauseForToken(ctx.cid, err.message);
    throw err;
  }
  return data;
}

export function isOwn(client, { fromId, username }) {
  if (fromId && (String(fromId) === String(client.id) || String(fromId) === String(client.app_id || ''))) return true;
  return !!(username && client.username && username.toLowerCase() === client.username.toLowerCase());
}
