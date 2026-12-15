// The backup check for one client: looks through their Instagram for
// comments and DMs the webhook might have missed. Every call is checked
// against that client's budget first.
import { db, ck, toObj, safeJson, logEvent } from './db.js';
import { GRAPH_BASE, TOKEN_REFRESH_EVERY_MS, MAX_POSTS_CHECKED } from './config.js';

const POSTS_PAGE = 25;
import { ig, gate, noteWaiting, isOwn } from './instagram.js';
import { enqueue, parseTime } from './engine.js';
import { getTokenRecord, saveTokenRecord } from './clients.js';

const OVERLAP_MS = 2 * 60 * 1000;
const GRACE_MS = 60 * 1000;

async function budgetOk(cid) {
  const g = await gate(cid, 'fetch');
  if (!g.ok) await noteWaiting(cid, g);
  return g.ok;
}

export async function fullCheck(client, ctx, deadline) {
  const out = { posts: 0, postsChanged: 0, comments: 0, conversations: 0, messages: 0, stopped: null };
  const fail = async (part, e) => {
    out.stopped = 'error: ' + e.message;
    if (!e.rateLimited && !e.tokenProblem) await logEvent(ctx.cid, { kind: 'system', result: 'backup check error', error: `${part}: ${e.message}` });
  };
  // DMs first (they matter most), then recent posts. One part failing
  // doesn't stop the other.
  if (!(await db().get(ck(ctx.cid, 'no_conv_scan')))) {
    try {
      await checkConversations(client, ctx, deadline, out);
    } catch (e) {
      if (e.temporary || e.tokenProblem || e.rateLimited) await fail('DMs', e);
      else {
        // Some accounts don't allow reading the DM list this way. DMs still
        // arrive instantly through the webhook; just skip this part for a day.
        await db().set(ck(ctx.cid, 'no_conv_scan'), e.message, { ex: 24 * 3600 });
        out.conversationsSkipped = e.message;
      }
    }
  }
  if (!out.stopped || !out.stopped.startsWith('budget')) {
    const before = out.stopped;
    out.stopped = null;
    try { await checkPosts(client, ctx, deadline, out); } catch (e) { await fail('Posts', e); }
    if (!out.stopped) out.stopped = before;
  }
  return out;
}

async function checkPosts(client, ctx, deadline, out) {
  const r = db();
  const cid = ctx.cid;
  const startedAt = client.startedAt || 0;
  const scanStart = Date.now();
  const stored = toObj(await r.hgetall(ck(cid, 'posts')));
  const changed = [];
  const updates = {};

  let next = null;
  let first = true;
  while (first || next) {
    if (out.posts >= MAX_POSTS_CHECKED) break; // only the newest posts
    if (Date.now() > deadline) { out.stopped = 'out of time'; break; }
    if (!(await budgetOk(cid))) { out.stopped = 'budget'; return; }
    const page = first
      ? await ig(ctx, 'GET', `/${cid}/media`, { query: { fields: 'id,permalink,comments_count,timestamp', limit: String(POSTS_PAGE) } })
      : await ig(ctx, 'GET', next);
    first = false;
    next = page.paging?.next || null;

    for (const p of page.data || []) {
      out.posts++;
      const count = Number(p.comments_count) || 0;
      const rec = safeJson(stored[p.id]);
      if (!rec || typeof rec.c !== 'number') {
        const isNew = (parseTime(p.timestamp) || 0) >= startedAt;
        updates[p.id] = JSON.stringify({ c: isNew ? 0 : count, t: startedAt, p: p.permalink });
        if (isNew && count > 0) changed.push({ p, count, since: startedAt });
      } else {
        if (rec.p !== p.permalink) { rec.p = p.permalink; updates[p.id] = JSON.stringify(rec); }
        if (rec.c !== count) changed.push({ p, count, since: rec.t || startedAt });
      }
    }
  }
  if (Object.keys(updates).length) await r.hset(ck(cid, 'posts'), updates);
  out.postsChanged = changed.length;

  for (const { p, count, since } of changed) {
    if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
    const floor = Math.max(since - OVERLAP_MS, startedAt - GRACE_MS);
    let url = null;
    let firstPage = true;
    let finished = true;
    while (firstPage || url) {
      if (Date.now() > deadline) { out.stopped = 'out of time'; finished = false; break; }
      if (!(await budgetOk(cid))) { out.stopped = 'budget'; return; }
      const page = firstPage
        ? await ig(ctx, 'GET', `/${p.id}/comments`, { query: { fields: 'id,text,username,timestamp,from', limit: '50' } })
        : await ig(ctx, 'GET', url);
      firstPage = false;
      url = page.paging?.next || null;
      let newestOnPage = 0;
      for (const c of page.data || []) {
        const ts = parseTime(c.timestamp) || 0;
        newestOnPage = Math.max(newestOnPage, ts);
        if (ts < floor) continue;
        out.comments++;
        await enqueue(client, {
          kind: 'comment', id: c.id, text: c.text ?? '', username: c.username || c.from?.username,
          fromId: c.from?.id, mediaId: p.id, permalink: p.permalink, ts, verified: true,
        });
      }
      if (newestOnPage < floor) break; // newest first: everything after is older
    }
    if (finished) await r.hset(ck(cid, 'posts'), { [p.id]: JSON.stringify({ c: count, t: scanStart, p: p.permalink }) });
  }
}

async function checkConversations(client, ctx, deadline, out) {
  const r = db();
  const cid = ctx.cid;
  const startedAt = client.startedAt || 0;
  const scanStart = Date.now();
  const lastScan = Number(await r.get(ck(cid, 'conv_scan'))) || startedAt;
  const floor = Math.max(lastScan - OVERLAP_MS, startedAt - GRACE_MS);

  let next = null;
  let first = true;
  let reachedOld = false;
  while ((first || next) && !reachedOld) {
    if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
    if (!(await budgetOk(cid))) { out.stopped = 'budget'; return; }
    const page = first
      ? await ig(ctx, 'GET', `/${cid}/conversations`, { query: { platform: 'instagram', fields: 'id,updated_time' } })
      : await ig(ctx, 'GET', next);
    first = false;
    next = page.paging?.next || null;

    const convs = page.data || [];
    const seen = convs.length ? await r.hmget(ck(cid, 'convs'), ...convs.map((c) => c.id)) : [];
    const seenList = Array.isArray(seen) ? seen : convs.map((c) => seen?.[c.id]);

    for (let i = 0; i < convs.length; i++) {
      const conv = convs[i];
      const updated = parseTime(conv.updated_time) || 0;
      if (updated < floor) { reachedOld = true; break; }
      if (seenList[i] === conv.updated_time) continue;

      if (Date.now() > deadline) { out.stopped = 'out of time'; return; }
      if (!(await budgetOk(cid))) { out.stopped = 'budget'; return; }
      const d = await ig(ctx, 'GET', `/${conv.id}`, { query: { fields: 'messages.limit(10){id,message,from,created_time}' } });
      out.conversations++;
      for (const msg of d.messages?.data || []) {
        if (typeof msg.message !== 'string' || !msg.message) continue;
        if (isOwn(client, { fromId: msg.from?.id, username: msg.from?.username })) continue;
        const ts = parseTime(msg.created_time) || 0;
        if (ts < floor) continue;
        out.messages++;
        await enqueue(client, { kind: 'dm', id: msg.id, text: msg.message, fromId: msg.from?.id, username: msg.from?.username, ts, verified: true });
      }
      await r.hset(ck(cid, 'convs'), { [conv.id]: conv.updated_time });
    }
  }
  await r.set(ck(cid, 'conv_scan'), String(scanStart));
}

// ---------- weekly token renewal (per client) ----------

export async function maybeRefreshToken(client) {
  const cid = String(client.id);
  const rec = await getTokenRecord(cid);
  if (!rec?.token) return 'no token';
  if (rec.neverExpires) return 'never expires';
  const now = Date.now();
  if (now < (rec.nextTry || 0)) return 'not due';
  if (!(await budgetOk(cid))) return 'waiting for budget';
  try {
    // The token has to go in the address for this one call. It is never logged.
    const url = `${GRAPH_BASE}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(rec.token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const data = safeJson(await res.text(), {});
    if (!res.ok || !data.access_token) throw new Error(data.error?.message || 'HTTP ' + res.status);
    await saveTokenRecord(cid, {
      token: data.access_token, refreshedAt: now, nextTry: now + TOKEN_REFRESH_EVERY_MS,
      expiresAt: now + (Number(data.expires_in) || 5184000) * 1000,
    });
    await logEvent(cid, { kind: 'system', result: 'connection renewed', error: 'Instagram connection renewed for another ~60 days.' });
    return 'refreshed';
  } catch (e) {
    await saveTokenRecord(cid, { ...rec, nextTry: now + 24 * 3600 * 1000 });
    await logEvent(cid, { kind: 'system', result: 'renewal failed', error: e.message + ' (will try again in a day)' });
    return 'failed';
  }
}
