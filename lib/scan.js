// The backup check: looks through Instagram for comments and DMs the webhook
// might have missed. Every call is checked against the budget first.

import { db, toObj, safeJson, logEvent } from './db.js';
import { GRAPH_BASE, TOKEN_REFRESH_EVERY_MS } from './config.js';
import {
  ig, gate, noteWaiting, getMe, isMe, getToken, saveRefreshedToken, envTokenFingerprint,
} from './instagram.js';
import { enqueue, parseTime } from './engine.js';

const OVERLAP_MS = 2 * 60 * 1000; // re-read a little behind, duplicates are filtered anyway
const GRACE_MS = 60 * 1000;       // same 1-minute slack as the webhook (times are whole seconds)

async function budgetOk() {
  const g = await gate('fetch');
  if (!g.ok) await noteWaiting(g);
  return g.ok;
}

export async function fullCheck(deadline, startedAt) {
  const out = { posts: 0, postsChanged: 0, comments: 0, conversations: 0, messages: 0, stopped: null };
  try {
    const me = await getMe();
    await checkPosts(deadline, startedAt, out);
    if (!out.stopped) await checkConversations(deadline, startedAt, me, out);
  } catch (e) {
    out.stopped = 'error: ' + e.message;
    if (!e.rateLimited && !e.tokenProblem) {
      await logEvent({ kind: 'system', result: 'backup check error', error: e.message });
    }
  }
  return out;
}

async function checkPosts(deadline, startedAt, out) {
  const r = db();
  const scanStart = Date.now();
  const stored = toObj(await r.hgetall('posts'));
  const changed = [];
  const updates = {};

  // 1) All posts with their comment counts (100 per call).
  let next = null;
  let first = true;
  while (first || next) {
    if (Date.now() > deadline) { out.stopped = 'out of time'; break; }
    if (!(await budgetOk())) { out.stopped = 'budget'; return; }
    const page = first
      ? await ig('GET', '/me/media', { query: { fields: 'id,permalink,comments_count,timestamp', limit: '100' } })
      : await ig('GET', next);
    first = false;
    next = page.paging?.next || null;

    for (const p of page.data || []) {
      out.posts++;
      const count = Number(p.comments_count) || 0;
      const rec = safeJson(stored[p.id]);
      if (!rec || typeof rec.c !== 'number') {
        // First time we see this post. Old post: just remember its count.
        // Post made after switch-on: read its comments since switch-on.
        const isNew = (parseTime(p.timestamp) || 0) >= startedAt;
        updates[p.id] = JSON.stringify({ c: isNew ? 0 : count, t: startedAt, p: p.permalink });
        if (isNew && count > 0) changed.push({ p, count, since: startedAt });
      } else {
        if (rec.p !== p.permalink) { rec.p = p.permalink; updates[p.id] = JSON.stringify(rec); }
        if (rec.c !== count) changed.push({ p, count, since: rec.t || startedAt });
      }
    }
  }
  if (Object.keys(updates).length) await r.hset('posts', updates);
  out.postsChanged = changed.length;

  // 2) Only the posts whose count changed: read their newest comments back
  //    to the last check.
  for (const { p, count, since } of changed) {
    if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
    const floor = Math.max(since - OVERLAP_MS, startedAt - GRACE_MS);
    let url = null;
    let firstPage = true;
    let finished = true;
    while (firstPage || url) {
      if (Date.now() > deadline) { out.stopped = 'out of time'; finished = false; break; }
      if (!(await budgetOk())) { out.stopped = 'budget'; return; }
      const page = firstPage
        ? await ig('GET', `/${p.id}/comments`, { query: { fields: 'id,text,username,timestamp,from', limit: '50' } })
        : await ig('GET', url);
      firstPage = false;
      url = page.paging?.next || null;
      let newestOnPage = 0;
      for (const c of page.data || []) {
        const ts = parseTime(c.timestamp) || 0;
        newestOnPage = Math.max(newestOnPage, ts);
        if (ts < floor) continue;
        out.comments++;
        await enqueue({
          kind: 'comment', id: c.id, text: c.text ?? '', username: c.username || c.from?.username,
          fromId: c.from?.id, mediaId: p.id, permalink: p.permalink, ts, verified: true,
        }, startedAt);
      }
      if (newestOnPage < floor) break; // newest first: everything after is older
    }
    if (finished) await r.hset('posts', { [p.id]: JSON.stringify({ c: count, t: scanStart, p: p.permalink }) });
  }
}

async function checkConversations(deadline, startedAt, me, out) {
  const r = db();
  const scanStart = Date.now();
  const lastScan = Number(await r.get('conv_scan')) || startedAt;
  const floor = Math.max(lastScan - OVERLAP_MS, startedAt - GRACE_MS);

  let next = null;
  let first = true;
  let reachedOld = false;
  while ((first || next) && !reachedOld) {
    if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
    if (!(await budgetOk())) { out.stopped = 'budget'; return; }
    const page = first
      ? await ig('GET', '/me/conversations', { query: { platform: 'instagram', fields: 'id,updated_time' } })
      : await ig('GET', next);
    first = false;
    next = page.paging?.next || null;

    const convs = page.data || [];
    const seen = convs.length ? await r.hmget('convs', ...convs.map((c) => c.id)) : [];
    const seenList = Array.isArray(seen) ? seen : convs.map((c) => seen?.[c.id]);

    for (let i = 0; i < convs.length; i++) {
      const conv = convs[i];
      const updated = parseTime(conv.updated_time) || 0;
      if (updated < floor) { reachedOld = true; break; }
      if (seenList[i] === conv.updated_time) continue;

      if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
      if (!(await budgetOk())) { out.stopped = 'budget'; return; }
      const d = await ig('GET', `/${conv.id}`, { query: { fields: 'messages.limit(10){id,message,from,created_time}' } });
      out.conversations++;
      for (const msg of d.messages?.data || []) {
        if (typeof msg.message !== 'string' || !msg.message) continue;
        if (isMe(me, { fromId: msg.from?.id, username: msg.from?.username })) continue;
        const ts = parseTime(msg.created_time) || 0;
        if (ts < floor) continue;
        out.messages++;
        await enqueue({
          kind: 'dm', id: msg.id, text: msg.message, fromId: msg.from?.id,
          username: msg.from?.username, ts, verified: true,
        }, startedAt);
      }
      await r.hset('convs', { [conv.id]: conv.updated_time });
    }
  }
  await r.set('conv_scan', String(scanStart));
}

// ---------- weekly token refresh ----------

export async function maybeRefreshToken() {
  const r = db();
  const [nextTry, from] = await r.mget('token_next_try', 'token_from');
  const fp = envTokenFingerprint();
  const now = Date.now();
  const oneDay = 24 * 3600 * 1000;

  // No record yet (or you pasted a new token into Vercel): a token must be at
  // least 24h old before it can be renewed, so the first try is in a day.
  if (!nextTry || from !== fp) {
    await r.mset({ token_next_try: String(now + oneDay), token_from: fp });
    if (from && from !== fp) await r.del('token', 'token_refreshed_at');
    return 'scheduled';
  }
  if (now < Number(nextTry)) return 'not due';
  if (!(await budgetOk())) return 'waiting for budget';

  try {
    const token = await getToken();
    // The token has to go in the address for this one call. It is never logged.
    const url = `${GRAPH_BASE}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const data = safeJson(await res.text(), {});
    if (!res.ok || !data.access_token) throw new Error(data.error?.message || 'HTTP ' + res.status);
    await saveRefreshedToken(data.access_token);
    await r.set('token_next_try', String(now + TOKEN_REFRESH_EVERY_MS));
    const days = data.expires_in ? Math.round(data.expires_in / 86400) : 60;
    await logEvent({ kind: 'system', result: 'token refreshed', error: `Access token renewed, good for about ${days} more days.` });
    return 'refreshed';
  } catch (e) {
    await r.set('token_next_try', String(now + oneDay));
    await logEvent({ kind: 'system', result: 'token refresh failed', error: e.message + ' (will try again in a day)' });
    return 'failed';
  }
}
