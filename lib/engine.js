import { db, ck, logEvent, safeJson } from './db.js';
import {
  MAX_TEMP_ATTEMPTS, COMMENT_COOLDOWN_S, DM_COOLDOWN_S, HANDLED_TTL_S,
  PRIVATE_REPLY_WINDOW_MS, DM_REPLY_WINDOW_MS,
} from './config.js';
import { ig, gate, noteWaiting, noteResumed, isOwn, contextFor } from './instagram.js';
import { findRule, couldMatch, fill, pick } from './rules.js';

// ---------- time helpers ----------

// Webhooks send seconds for comments and milliseconds for DMs. Handle both.
export function toMs(t) {
  const n = Number(t);
  if (!n) return null;
  return n < 1e12 ? n * 1000 : n;
}

// Instagram writes "2026-12-14T10:00:00+0000".
export function parseTime(s) {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return toMs(s);
  const ms = Date.parse(String(s).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(ms) ? null : ms;
}

// Everything from before a client was connected is ignored. Webhook times
// are whole seconds, so allow a minute of slack.
export const beforeStart = (ts, client) => !!ts && ts < (client.startedAt || 0) - 60000;

const dry = (client) => client.dryRun !== false;

// ---------- the queue (one per client) ----------
// Saved to the database before anything is sent. DMs sort ahead of comments
// (a DM reply expires after 24h, a comment's private reply after 7 days).

const itemKey = (item) => (item.kind === 'dm' ? 'm:' : 'c:') + item.id;
const COMMENTS_AFTER = 1e13;

export async function enqueue(client, item) {
  const r = db();
  const cid = String(client.id);
  const key = itemKey(item);
  if (beforeStart(item.ts, client)) return 'old';
  if (isOwn(client, item)) return 'own';
  if (await r.exists(ck(cid, 'done:' + key))) return 'duplicate';

  // Text known and no keyword in it: finish here, no API calls spent.
  if (item.text != null && !couldMatch(client.rules, item.text, item.kind === 'dm' ? 'dms' : 'comments')) {
    const first = await r.set(ck(cid, 'done:' + key), 'no-match', { nx: true, ex: HANDLED_TTL_S });
    if (first === 'OK') await logEvent(cid, { kind: item.kind, user: who(item), text: item.text, result: 'ignored', error: 'no keyword' });
    return 'no-match';
  }

  const score = (item.kind === 'dm' ? 0 : COMMENTS_AFTER) + (item.ts || Date.now());
  await r.pipeline()
    .hsetnx(ck(cid, 'items'), key, JSON.stringify({ ...item, attempts: 0 }))
    .zadd(ck(cid, 'queue'), { nx: true }, { score, member: key })
    .sadd('active_queues', cid)
    .exec();
  return 'queued';
}

async function removeItem(cid, key) {
  await db().pipeline().zrem(ck(cid, 'queue'), key).hdel(ck(cid, 'items'), key).exec();
}

// Work through one client's queue until time runs out or the budget says stop.
// One run per client at a time, so nobody gets the same message twice.
export async function drain(client, deadline) {
  const r = db();
  const cid = String(client.id);
  const lockId = Math.random().toString(36).slice(2);
  if ((await r.set(ck(cid, 'lock'), lockId, { nx: true, ex: 70 })) !== 'OK') return { skipped: 'busy' };

  const tried = new Set();
  let handled = 0;
  let stopReason = null;
  let ctx = null;
  try {
    while (Date.now() < deadline - 3000) {
      const heads = await r.zrange(ck(cid, 'queue'), 0, 49);
      if (!heads || !heads.length) {
        await r.srem('active_queues', cid);
        if (await r.zcard(ck(cid, 'queue'))) await r.sadd('active_queues', cid); // something arrived meanwhile
        break;
      }
      const key = heads.find((k) => !tried.has(k));
      if (!key) break;
      tried.add(key);

      const item = safeJson(await r.hget(ck(cid, 'items'), key));
      if (!item) { await removeItem(cid, key); continue; }
      if (item.retryAt && item.retryAt > Date.now()) continue;

      const g = await gate(cid, 'send');
      if (!g.ok) { await noteWaiting(cid, g); stopReason = g.reason; break; }
      await noteResumed(cid, g);

      // Claim it BEFORE sending so nothing can send it twice.
      if ((await r.set(ck(cid, 'done:' + key), 'claimed', { nx: true, ex: HANDLED_TTL_S })) !== 'OK') {
        await removeItem(cid, key);
        continue;
      }

      let out;
      try {
        if (!ctx) ctx = await contextFor(client);
        out = item.kind === 'dm' ? await handleDm(client, ctx, item) : await handleComment(client, ctx, item);
      } catch (e) {
        out = { retry: true, countAttempt: true, stop: true };
        await logEvent(cid, { kind: item.kind, user: who(item), text: item.text, result: 'error', error: e.message });
      }
      handled++;

      if (out.retry) {
        await r.del(ck(cid, 'done:' + key)); // release the claim so it's tried again
        if (out.countAttempt) {
          item.attempts = (item.attempts || 0) + 1;
          item.retryAt = Date.now() + item.attempts * 2 * 60000;
          await r.hset(ck(cid, 'items'), { [key]: JSON.stringify(item) });
        } else if (out.save) {
          await r.hset(ck(cid, 'items'), { [key]: JSON.stringify(item) });
        }
      } else {
        await removeItem(cid, key);
      }
      if (out.stop) { stopReason = 'Instagram asked us to stop for now'; break; }
    }
  } finally {
    if ((await r.get(ck(cid, 'lock'))) === lockId) await r.del(ck(cid, 'lock'));
  }
  return { handled, stopReason };
}

// ---------- helpers ----------

const who = (item) => (item.username ? '@' + item.username : item.fromId ? 'id ' + item.fromId : 'unknown');

function cannotReachPerson(e) {
  return e.code === 10 || e.code === 551 || e.subcode === 2018001 || e.subcode === 2534014;
}

function temporaryOutcome(e, item) {
  if (e.rateLimited || e.tokenProblem) return { retry: true, stop: true, countAttempt: false, save: true };
  if ((item.attempts || 0) + 1 < MAX_TEMP_ATTEMPTS) return { retry: true, countAttempt: true };
  return null;
}

function plainWithLink(text, url) {
  const i = text.indexOf('\n');
  let first = i < 0 ? text : text.slice(0, i);
  const rest = i < 0 ? '' : text.slice(i + 1);
  if (first.length + url.length > 950) first = first.slice(0, 950 - url.length) + '…';
  let out = first + '\n' + url + (rest ? '\n' + rest : '');
  if (out.length > 1000) out = out.slice(0, 999) + '…';
  return out;
}

async function sendMessage(client, ctx, recipient, text, rule) {
  if (dry(client)) return { dry: true };
  const url = rule.button_url;
  const title = (rule.button_title || 'Open link').slice(0, 20);
  if (url && text.length <= 640) {
    try {
      return await ig(ctx, 'POST', `/${ctx.cid}/messages`, {
        body: {
          recipient,
          message: { attachment: { type: 'template', payload: { template_type: 'button', text, buttons: [{ type: 'web_url', url, title }] } } },
        },
      });
    } catch (e) {
      if (e.temporary || e.tokenProblem || cannotReachPerson(e)) throw e;
      // Instagram didn't like the button: fall through to plain text.
    }
  }
  const plain = url ? plainWithLink(text, url) : text.slice(0, 1000);
  return ig(ctx, 'POST', `/${ctx.cid}/messages`, { body: { recipient, message: { text: plain } } });
}

async function publicReply(client, ctx, item, text) {
  if (dry(client)) return { dry: true };
  const res = await ig(ctx, 'POST', `/${item.id}/replies`, { body: { message: text } });
  if (item.mediaId) await bumpStoredCount(ctx.cid, item.mediaId);
  return res;
}

async function bumpStoredCount(cid, mediaId) {
  const r = db();
  const rec = safeJson(await r.hget(ck(cid, 'posts'), mediaId));
  if (rec && typeof rec.c === 'number') { rec.c += 1; await r.hset(ck(cid, 'posts'), { [mediaId]: JSON.stringify(rec) }); }
}

async function rememberPermalink(cid, mediaId, permalink) {
  if (!mediaId || !permalink) return;
  const r = db();
  const rec = safeJson(await r.hget(ck(cid, 'posts'), mediaId)) || { c: null, t: null };
  if (rec.p !== permalink) { rec.p = permalink; await r.hset(ck(cid, 'posts'), { [mediaId]: JSON.stringify(rec) }); }
}

async function lookupPermalink(cid, mediaId) {
  if (!mediaId) return undefined;
  const rec = safeJson(await db().hget(ck(cid, 'posts'), mediaId));
  return rec?.p || undefined;
}

async function fetchComment(ctx, item) {
  const d = await ig(ctx, 'GET', `/${item.id}`, { query: { fields: 'id,text,username,timestamp,from,media{id,permalink}' } });
  item.text = d.text ?? '';
  item.username = d.username || d.from?.username || item.username;
  item.fromId = d.from?.id || item.fromId;
  item.ts = parseTime(d.timestamp) ?? item.ts;
  if (d.media) {
    item.mediaId = d.media.id;
    item.permalink = d.media.permalink;
    await rememberPermalink(ctx.cid, d.media.id, d.media.permalink);
  }
  item.verified = true;
}

// ---------- a comment ----------

async function handleComment(client, ctx, item) {
  const r = db();
  const cid = ctx.cid;
  const base = () => ({ kind: 'comment', user: who(item), text: item.text, post: item.permalink });

  if (item.permalink === undefined && item.mediaId) item.permalink = await lookupPermalink(cid, item.mediaId);

  if (!item.verified) {
    const g = await gate(cid, 'fetch');
    if (!g.ok) return { retry: true, stop: true, countAttempt: false };
    try { await fetchComment(ctx, item); } catch (e) {
      if (e.temporary || e.tokenProblem) return temporaryOutcome(e, item) || { done: true };
      return { done: true };
    }
  }

  if (isOwn(client, item)) return { done: true };
  if (beforeStart(item.ts, client)) return { done: true };

  let m = findRule(client.rules, item.text, 'comments', item.permalink);
  if (m.needPermalink) {
    const g = await gate(cid, 'fetch');
    if (!g.ok) return { retry: true, stop: true, countAttempt: false, save: true };
    try { await fetchComment(ctx, item); } catch (e) {
      if (e.temporary || e.tokenProblem) return temporaryOutcome(e, item) || { done: true };
      return { done: true };
    }
    m = findRule(client.rules, item.text, 'comments', item.permalink ?? null);
  }
  if (!m.rule) {
    await logEvent(cid, { ...base(), result: 'ignored', error: 'no rule for this post' });
    return { done: true };
  }

  const { rule, keyword } = m;
  const vars = { username: item.username || '', keyword };
  if (item.fromId && item.username) await r.hset(ck(cid, 'users'), { [item.fromId]: item.username });

  const cdKey = ck(cid, `cd:c:${item.fromId || item.username}:${rule.name}`);
  if (await r.exists(cdKey)) {
    await logEvent(cid, { ...base(), rule: rule.name, result: 'skipped', error: 'already got this in the last 24h' });
    return { done: true };
  }

  // 1) Private reply: one message only, so message + follow-up go together.
  let dmError = null;
  const age = Date.now() - (item.ts || Date.now());
  const dmText = [fill(rule.message, vars), fill(rule.follow_up, vars)].filter((s) => s.trim()).join('\n\n');

  if (age > PRIVATE_REPLY_WINDOW_MS - 60000) {
    dmError = 'comment is older than 7 days, Instagram no longer allows a DM';
  } else {
    try {
      await sendMessage(client, ctx, { comment_id: item.id }, dmText, rule);
    } catch (e) {
      if (e.temporary || e.tokenProblem) {
        const t = temporaryOutcome(e, item);
        if (t) {
          if (!e.rateLimited && !e.tokenProblem) await logEvent(cid, { ...base(), rule: rule.name, result: 'will retry', error: e.message });
          return t;
        }
        dmError = `gave up after ${MAX_TEMP_ATTEMPTS} tries: ${e.message}`;
      } else {
        dmError = e.message;
      }
    }
  }

  // 2a) DM worked: cooldown (not in test mode) + "Sent 📩" public reply.
  if (!dmError) {
    if (!dry(client)) await r.set(cdKey, '1', { ex: COMMENT_COOLDOWN_S });
    let note = '';
    let stop = false;
    if (rule.success_replies.length) {
      const reply = fill(pick(rule.success_replies), vars);
      try {
        await publicReply(client, ctx, item, reply);
        note = ` + replied "${reply}"`;
      } catch (e) {
        note = ` (public reply failed: ${e.message})`;
        stop = !!(e.rateLimited || e.tokenProblem);
      }
    }
    await logEvent(cid, { ...base(), rule: rule.name, result: (dry(client) ? 'TEST, would DM' : 'DM sent') + note, sent: dmText.slice(0, 200) });
    return { done: true, stop };
  }

  // 2b) DM failed: public fallback reply asking them to DM the keyword.
  if (!rule.fallback_replies.length) {
    await logEvent(cid, { ...base(), rule: rule.name, result: 'DM failed', error: dmError });
    return { done: true };
  }
  const reply = fill(pick(rule.fallback_replies), vars);
  try {
    await publicReply(client, ctx, item, reply);
    if (!dry(client)) await r.set(cdKey, '1', { ex: COMMENT_COOLDOWN_S });
    await logEvent(cid, { ...base(), rule: rule.name, result: `${dry(client) ? 'TEST, would reply' : 'DM failed, replied'} "${reply}"`, error: dmError });
    return { done: true };
  } catch (e) {
    await logEvent(cid, { ...base(), rule: rule.name, result: 'DM and public reply both failed', error: `${dmError} / ${e.message}` });
    return { done: true, stop: !!(e.rateLimited || e.tokenProblem) };
  }
}

// ---------- a DM ----------

async function handleDm(client, ctx, item) {
  const r = db();
  const cid = ctx.cid;
  if (!item.username && item.fromId) item.username = (await r.hget(ck(cid, 'users'), item.fromId)) || undefined;
  const base = () => ({ kind: 'dm', user: who(item), text: item.text });

  if (isOwn(client, item)) return { done: true };
  if (beforeStart(item.ts, client)) return { done: true };
  if (item.ts && Date.now() - item.ts > DM_REPLY_WINDOW_MS - 60000) {
    await logEvent(cid, { ...base(), result: 'expired', error: 'more than 24h old, Instagram no longer allows a reply' });
    return { done: true };
  }

  const m = findRule(client.rules, item.text, 'dms');
  if (!m.rule) return { done: true };
  const { rule, keyword } = m;
  const vars = { username: item.username || '', keyword };

  const cdKey = ck(cid, `cd:d:${item.fromId}:${rule.name}`);
  if (await r.exists(cdKey)) {
    await logEvent(cid, { ...base(), rule: rule.name, result: 'skipped', error: 'already sent in the last 10 minutes' });
    return { done: true };
  }

  const text = fill(rule.message, vars);
  try {
    await sendMessage(client, ctx, { id: item.fromId }, text, rule);
  } catch (e) {
    if (e.temporary || e.tokenProblem) {
      const t = temporaryOutcome(e, item);
      if (t) {
        if (!e.rateLimited && !e.tokenProblem) await logEvent(cid, { ...base(), rule: rule.name, result: 'will retry', error: e.message });
        return t;
      }
    }
    await logEvent(cid, { ...base(), rule: rule.name, result: 'DM failed', error: e.message });
    return { done: true };
  }
  if (!dry(client)) await r.set(cdKey, '1', { ex: DM_COOLDOWN_S });

  let note = '';
  let stop = false;
  const follow = fill(rule.follow_up, vars);
  if (follow.trim()) {
    if (dry(client)) {
      note = ' + follow-up';
    } else {
      try {
        await ig(ctx, 'POST', `/${ctx.cid}/messages`, { body: { recipient: { id: item.fromId }, message: { text: follow.slice(0, 1000) } } });
        note = ' + follow-up';
      } catch (e) {
        note = ` (follow-up failed: ${e.message})`;
        stop = !!(e.rateLimited || e.tokenProblem);
      }
    }
  }
  await logEvent(cid, { ...base(), rule: rule.name, result: (dry(client) ? 'TEST, would reply' : 'replied') + note, sent: text.slice(0, 200) });
  return { done: true, stop };
}
