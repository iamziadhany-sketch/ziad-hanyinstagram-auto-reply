import { createHash } from 'node:crypto';
import { db, logEvent, safeJson } from './db.js';
import {
  GRAPH_BASE, API_VERSION, HOURLY_CALL_BUDGET, SEND_STOP_PERCENT, FETCH_STOP_PERCENT,
} from './config.js';

// Error codes Instagram uses for "try again later".
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 32, 613]);
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

export class IgError extends Error {
  constructor({ status, code, subcode, message, temporary, rateLimited, tokenProblem }) {
    super(message);
    Object.assign(this, { status, code, subcode, temporary, rateLimited, tokenProblem });
  }
}

// ---------- access token ----------
// The token saved after a weekly refresh wins over IG_ACCESS_TOKEN, unless you
// paste a brand-new IG_ACCESS_TOKEN into Vercel: then that one wins again.

const fingerprint = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);
let tokenCache = null;

export async function getToken() {
  const env = (process.env.IG_ACCESS_TOKEN || '').trim();
  if (!env) throw new Error('IG_ACCESS_TOKEN is not set in Vercel.');
  if (tokenCache && Date.now() - tokenCache.at < 5 * 60 * 1000) return tokenCache.value;
  const [saved, from] = await db().mget('token', 'token_from');
  const value = saved && from === fingerprint(env) ? saved : env;
  tokenCache = { value, at: Date.now() };
  return value;
}

export function envTokenFingerprint() {
  return fingerprint((process.env.IG_ACCESS_TOKEN || '').trim());
}

export async function saveRefreshedToken(token) {
  await db().mset({ token, token_from: envTokenFingerprint(), token_refreshed_at: String(Date.now()) });
  tokenCache = { value: token, at: Date.now() };
}

// ---------- call budget ----------
// Usage = the higher of (a) what Instagram last told us in its usage headers,
// fading out over an hour since those are rolling-hour numbers, and (b) our
// own count of calls made in the last 60 minutes out of ~200.

function readUsageHeaders(headers) {
  let pct = null;
  let regainMinutes = 0;
  try {
    const app = headers.get('x-app-usage');
    if (app) {
      const j = JSON.parse(app);
      pct = Math.max(Number(j.call_count) || 0, Number(j.total_cputime) || 0, Number(j.total_time) || 0);
    }
  } catch {}
  try {
    const buc = headers.get('x-business-use-case-usage');
    if (buc) {
      for (const arr of Object.values(JSON.parse(buc))) {
        for (const u of arr || []) {
          pct = Math.max(pct ?? 0, Number(u.call_count) || 0, Number(u.total_cputime) || 0, Number(u.total_time) || 0);
          regainMinutes = Math.max(regainMinutes, Number(u.estimated_time_to_regain_access) || 0);
        }
      }
    }
  } catch {}
  return { pct, regainMinutes };
}

async function recordCall(headers) {
  const bucket = 'calls:' + Math.floor(Date.now() / 60000);
  const p = db().pipeline().incr(bucket).expire(bucket, 3700);
  if (headers) {
    const { pct } = readUsageHeaders(headers);
    if (pct != null) p.set('usage', JSON.stringify({ pct, at: Date.now() }), { ex: 7200 });
  }
  try { await p.exec(); } catch (e) { console.error('could not record call:', e.message); }
}

// Call BEFORE spending an API call. purpose: 'send' or 'fetch'.
export async function gate(purpose) {
  const now = Date.now();
  const minute = Math.floor(now / 60000);
  const buckets = Array.from({ length: 60 }, (_, i) => 'calls:' + (minute - i));
  const vals = await db().mget('pause_until', 'usage', 'waiting', ...buckets);
  const pauseUntil = Number(vals[0] || 0);
  const header = safeJson(vals[1]);
  const waiting = vals[2] || null;
  const calls = vals.slice(3).reduce((sum, v) => sum + (Number(v) || 0), 0);

  const ownPct = (calls / HOURLY_CALL_BUDGET) * 100;
  const headerPct = header ? Math.max(0, header.pct * (1 - (now - header.at) / 3600000)) : 0;
  const usage = Math.round(Math.max(ownPct, headerPct));
  const limit = purpose === 'send' ? SEND_STOP_PERCENT : FETCH_STOP_PERCENT;

  if (pauseUntil > now) {
    return { ok: false, usage, calls, waiting, pauseUntil, reason: `Instagram rate-limited us. Waiting until ${new Date(pauseUntil).toISOString()}.` };
  }
  if (usage >= limit) {
    return { ok: false, usage, calls, waiting, reason: `API budget at ${usage}% (limit for ${purpose === 'send' ? 'replies' : 'checks'} is ${limit}%).` };
  }
  return { ok: true, usage, calls, waiting };
}

// Log once when we start waiting on the budget, and once when we resume.
export async function noteWaiting(g) {
  if (g.waiting) return;
  await db().set('waiting', g.reason, { ex: 6 * 3600 });
  await logEvent({ kind: 'system', result: 'paused', error: 'Stopped sending: ' + g.reason + ' Queued replies are safe and will go out automatically.' });
}

export async function noteResumed(g) {
  if (!g.waiting) return;
  await db().del('waiting');
  await logEvent({ kind: 'system', result: 'resumed', error: `Budget back to ${g.usage}%. Sending again.` });
}

async function setPause(headers) {
  const r = db();
  const strikes = await r.incr('pause_strikes');
  await r.expire('pause_strikes', 2 * 3600);
  const { regainMinutes } = headers ? readUsageHeaders(headers) : { regainMinutes: 0 };
  const minutes = Math.min(60, Math.max(regainMinutes, 15 * 2 ** (strikes - 1)));
  await r.set('pause_until', String(Date.now() + minutes * 60000), { ex: minutes * 60 + 60 });
  await logEvent({ kind: 'system', result: 'paused', error: `Instagram says we're sending too fast. Pausing everything for ${minutes} minutes.` });
}

export async function pauseForToken(message) {
  await db().set('pause_until', String(Date.now() + 30 * 60000), { ex: 31 * 60 });
  await logEvent({
    kind: 'system', result: 'ACCESS TOKEN PROBLEM',
    error: `${message} — Generate a new token in the Meta dashboard, paste it into IG_ACCESS_TOKEN in Vercel and redeploy.`,
  });
}

// ---------- the API call itself ----------

export async function ig(method, pathOrUrl, { query, body } = {}) {
  const token = await getToken();
  let url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GRAPH_BASE}/${API_VERSION}${pathOrUrl}`;
  if (query) url += (url.includes('?') ? '&' : '?') + new URLSearchParams(query).toString();

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    await recordCall(null);
    throw new IgError({ status: 0, code: 0, message: `Could not reach Instagram (${e.name}).`, temporary: true });
  }
  await recordCall(res.headers);

  const text = await res.text();
  const data = safeJson(text, {});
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
    if (err.rateLimited) await setPause(res.headers);
    if (err.tokenProblem) await pauseForToken(err.message);
    throw err;
  }
  return data;
}

// ---------- my own account (cached for a day) ----------

let meCache = null;

export async function getCachedMe() {
  if (meCache) return meCache;
  const me = safeJson(await db().get('me'));
  if (me) meCache = me;
  return me;
}

export async function getMe() {
  const cached = await getCachedMe();
  if (cached && Date.now() - cached.at < 24 * 3600 * 1000) return cached;
  try {
    const d = await ig('GET', '/me', { query: { fields: 'user_id,username' } });
    meCache = { id: String(d.id || ''), user_id: String(d.user_id || ''), username: d.username || '', at: Date.now() };
    await db().set('me', JSON.stringify(meCache));
    return meCache;
  } catch (e) {
    if (cached) return cached;
    throw e;
  }
}

export function isMe(me, { fromId, username }) {
  if (!me) return false;
  if (fromId && (String(fromId) === me.user_id || String(fromId) === me.id)) return true;
  return !!(username && me.username && username.toLowerCase() === me.username.toLowerCase());
}
