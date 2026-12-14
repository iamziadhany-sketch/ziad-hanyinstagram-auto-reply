import { db, logEvent, safeJson } from './db.js';
import {
  isDryRun, MAX_TEMP_ATTEMPTS, COMMENT_COOLDOWN_S, DM_COOLDOWN_S, HANDLED_TTL_S,
  PRIVATE_REPLY_WINDOW_MS, DM_REPLY_WINDOW_MS,
} from './config.js';
import { ig, gate, noteWaiting, noteResumed, getMe, getCachedMe, isMe } from './instagram.js';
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

// ---------- first switch-on ----------

// Webhook times are whole seconds, so allow a minute of slack.
const beforeStart = (ts, startedAt) => !!ts && ts < startedAt - 60000;

let startedAtCache = null;

export async function getStartedAt() {
  if (startedAtCache) return startedAtCache;
  const now = Date.now();
  const first = await db().set('started_at', String(now), { nx: true });
  if (first === 'OK') {
    startedAtCache = now;
    await logEvent({ kind: 'system', result: 'switched on', error: 'First run. Everything from before this moment is ignored.' });
    return now;
  }
  startedAtCache = Number(await db().get('started_at'));
  return startedAtCache;
}

// ---------- the queue ----------
// Every comment/DM is saved to the database before anything is sent.
// DMs sort ahead of comments (they expire after 24h, comments after 7 days).

const itemKey = (item) => (item.kind === 'dm' ? 'm:' : 'c:') + item.id;
const DM_FIRST = 0;
const COMMENTS_AFTER = 1e13;

export async function enqueue(item, startedAt) {
  const r = db();
  const key = itemKey(item);
  if (beforeStart(item.ts, startedAt)) return 'old';
  if (item.ownId && item.fromId && String(item.fromId) === String(item.ownId)) return 'own';
  if (isMe(await getCachedMe(), item)) return 'own';
  if (await r.exists('done:' + key)) return 'duplicate';

  // Text known and no keyword in it: finish here, no API calls spent.
  if (item.text != null && !couldMatch(item.text, item.kind === 'dm' ? 'dms' : 'comments')) {
    const first = await r.set('done:' + key, 'no-match', { nx: true, ex: HANDLED_TTL_S });
    if (first === 'OK') {
      await logEvent({ kind: item.kind, user: who(item), text: item.text, result: 'ignored', error: 'no keyword' });
    }
    return 'no-match';
  }

  const score = (item.kind === 'dm' ? DM_FIRST : COMMENTS_AFTER) + (item.ts || Date.now());
  await r.pipeline()
    .hsetnx('items', key, JSON.stringify({ ...item, attempts: 0 }))
    .zadd('queue', { nx: true }, { score, member: key })
    .exec();
  return 'queued';
}

async function removeItem(key) {
  await db().pipeline().zrem('queue', key).hdel('items', key).exec();
}

// Work through the queue until time runs out or the budget says stop.
// Only one run at a time, so two webhooks never answer the same person.
export async function drain(deadline) {
  const r = db();
  const lockId = Math.random().toString(36).slice(2);
  if ((await r.set('lock:runner', lockId, { nx: true, ex: 70 })) !== 'OK') return { skipped: 'another run is busy' };

  const tried = new Set();
  let handled = 0;
  let stopReason = null;
  try {
    const startedAt = await getStartedAt();
    while (Date.now() < deadline - 3000) {
      const heads = await r.zrange('queue', 0, 49);
      const key = (heads || []).find((k) => !tried.has(k));
      if (!key) break;

      tried.add(key);
      const item = safeJson(await r.hget('items', key));
      if (!item) { await removeItem(key); continue; }
      if (item.retryAt && item.retryAt > Date.now()) continue; // failed recently, try again later

      const g = await gate('send');
      if (!g.ok) { await noteWaiting(g); stopReason = g.reason; break; }
      await noteResumed(g);

      // Claim it BEFORE sending so nothing can send it twice.
      if ((await r.set('done:' + key, 'claimed', { nx: true, ex: HANDLED_TTL_S })) !== 'OK') {
        await removeItem(key);
        continue;
      }

      let out;
      try {
        out = item.kind === 'dm' ? await handleDm(item, startedAt) : await handleComment(item, startedAt);
      } catch (e) {
        out = { retry: true, countAttempt: true, stop: !!(e.rateLimited || e.tokenProblem) };
        await logEvent({ kind: item.kind, user: who(item), text: item.text, result: 'error', error: e.message });
      }
      handled++;

      if (out.retry) {
        await r.del('done:' + key); // release the claim so it's tried again
        if (out.countAttempt) {
          item.attempts = (item.attempts || 0) + 1;
          item.retryAt = Date.now() + item.attempts * 2 * 60000; // 2 min, then 4 min
          await r.hset('items', { [key]: JSON.stringify(item) });
        } else if (out.save) {
          await r.hset('items', { [key]: JSON.stringify(item) });
        }
      } else {
        await removeItem(key);
      }
      if (out.stop) { stopReason = 'Instagram asked us to stop for now'; break; }
    }
  } finally {
    if ((await r.get('lock:runner')) === lockId) await r.del('lock:runner');
  }
  return { handled, stopReason };
}

// ---------- helpers ----------

const who = (item) => (item.username ? '@' + item.username : item.fromId ? 'id ' + item.fromId : 'unknown');

// Errors meaning "this person can't be messaged" — don't bother retrying as plain text.
function cannotReachPerson(e) {
  return e.code === 10 || e.code === 551 || e.subcode === 2018001 || e.subcode === 2534014;
}

function temporaryOutcome(e, item) {
  // rate limits don't count as a try; we just wait
  if (e.rateLimited || e.tokenProblem) return { retry: true, stop: true, countAttempt: false, save: true };
  if ((item.attempts || 0) + 1 < MAX_TEMP_ATTEMPTS) return { retry: true, countAttempt: true };
  return null; // out of tries
}

// Instagram message with the link. Never loses the link.
function plainWithLink(text, url) {
  const i = text.indexOf('\n');
  let first = i < 0 ? text : text.slice(0, i);
  const rest = i < 0 ? '' : text.slice(i + 1);
  if (first.length + url.length > 950) first = first.slice(0, 950 - url.length) + '…';
  let out = first + '\n' + url + (rest ? '\n' + rest : '');
  if (out.length > 1000) out = out.slice(0, 999) + '…';
  return out;
}

// recipient: { comment_id } (private reply) or { id } (normal DM)
async function sendMessage(recipient, text, rule) {
  const url = rule.button_url;
  const title = (rule.button_title || 'Open link').slice(0, 20);
  if (isDryRun()) return { dry: true };

  if (url && text.length <= 640) {
    try {
      return await ig('POST', '/me/messages', {
        body: {
          recipient,
          message: {
            attachment: {
              type: 'template',
              payload: { template_type: 'button', text, buttons: [{ type: 'web_url', url, title }] },
            },
          },
        },
      });
    } catch (e) {
      if (e.temporary || e.tokenProblem || cannotReachPerson(e)) throw e;
      // Instagram didn't like the button: fall through to plain text.
    }
  }
  const plain = url ? plainWithLink(text, url) : text.slice(0, 1000);
  return ig('POST', '/me/messages', { body: { recipient, message: { text: plain } } });
}

async function publicReply(item, text) {
  if (isDryRun()) return { dry: true };
  const res = await ig('POST', `/${item.id}/replies`, { body: { message: text } });
  // Our own reply bumps the post's comment count; tell the backup check so it
  // doesn't spend a call re-reading the post because of it.
  if (item.mediaId) await bumpStoredCount(item.mediaId);
  return res;
}

async function bumpStoredCount(mediaId) {
  const r = db();
  const rec = safeJson(await r.hget('posts', mediaId));
  if (rec && typeof rec.c === 'number') { rec.c += 1; await r.hset('posts', { [mediaId]: JSON.stringify(rec) }); }
}

export async function rememberPermalink(mediaId, permalink) {
  if (!mediaId || !permalink) return;
  const r = db();
  const rec = safeJson(await r.hget('posts', mediaId)) || { c: null, t: null };
  if (rec.p !== permalink) { rec.p = permalink; await r.hset('posts', { [mediaId]: JSON.stringify(rec) }); }
}

async function lookupPermalink(mediaId) {
  if (!mediaId) return undefined;
  const rec = safeJson(await db().hget('posts', mediaId));
  return rec?.p || undefined;
}

// One call: GET the comment by id. Fills text, author, time and the post link.
async function fetchComment(item) {
  const d = await ig('GET', `/${item.id}`, { query: { fields: 'id,text,username,timestamp,from,media{id,permalink}' } });
  item.text = d.text ?? '';
  item.username = d.username || d.from?.username || item.username;
  item.fromId = d.from?.id || item.fromId;
  item.ts = parseTime(d.timestamp) ?? item.ts;
  if (d.media) {
    item.mediaId = d.media.id;
    item.permalink = d.media.permalink;
    await rememberPermalink(d.media.id, d.media.permalink);
  }
  item.verified = true;
}

// ---------- a comment ----------

async function handleComment(item, startedAt) {
  const r = db();
  const base = () => ({ kind: 'comment', user: who(item), text: item.text, post: item.permalink });

  if (item.permalink === undefined && item.mediaId) item.permalink = await lookupPermalink(item.mediaId);

  // Unverified webhook (or missing details): look the comment up first.
  if (!item.verified) {
    const g = await gate('fetch');
    if (!g.ok) return { retry: true, stop: true, countAttempt: false };
    try {
      await fetchComment(item);
    } catch (e) {
      if (e.temporary || e.tokenProblem) return temporaryOutcome(e, item) || { done: true };
      return { done: true }; // deleted or not ours: nothing to do
    }
  }

  const me = await getMe();
  if (isMe(me, item)) return { done: true };
  if (beforeStart(item.ts, startedAt)) return { done: true };

  let m = findRule(item.text, 'comments', item.permalink);
  if (m.needPermalink) {
    const g = await gate('fetch');
    if (!g.ok) return { retry: true, stop: true, countAttempt: false, save: true };
    try {
      await fetchComment(item);
    } catch (e) {
      if (e.temporary || e.tokenProblem) return temporaryOutcome(e, item) || { done: true };
      return { done: true };
    }
    m = findRule(item.text, 'comments', item.permalink ?? null);
  }
  if (!m.rule) {
    await logEvent({ ...base(), result: 'ignored', error: 'no rule for this post' });
    return { done: true };
  }

  const { rule, keyword } = m;
  const vars = { username: item.username || '', keyword };
  if (item.fromId && item.username) await r.hset('users', { [item.fromId]: item.username });

  const cdKey = `cd:c:${item.fromId || item.username}:${rule.name}`;
  if (await r.exists(cdKey)) {
    await logEvent({ ...base(), rule: rule.name, result: 'skipped', error: 'already got this in the last 24h' });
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
      await sendMessage({ comment_id: item.id }, dmText, rule);
    } catch (e) {
      if (e.temporary || e.tokenProblem) {
        const t = temporaryOutcome(e, item);
        if (t) {
          if (!e.rateLimited && !e.tokenProblem) {
            await logEvent({ ...base(), rule: rule.name, result: 'will retry', error: e.message });
          }
          return t;
        }
        dmError = `gave up after ${MAX_TEMP_ATTEMPTS} tries: ${e.message}`;
      } else {
        dmError = e.message;
      }
    }
  }

  // 2a) DM worked: cooldown (not in dry run, so it can't block your live test) + "Sent 📩" public reply.
  if (!dmError) {
    if (!isDryRun()) await r.set(cdKey, '1', { ex: COMMENT_COOLDOWN_S });
    let note = '';
    let stop = false;
    if (rule.success_replies.length) {
      const reply = fill(pick(rule.success_replies), vars);
      try {
        await publicReply(item, reply);
        note = ` + replied "${reply}"`;
      } catch (e) {
        note = ` (public reply failed: ${e.message})`;
        stop = !!(e.rateLimited || e.tokenProblem);
      }
    }
    await logEvent({
      ...base(), rule: rule.name,
      result: (isDryRun() ? 'DRY RUN, would DM' : 'DM sent') + note,
      sent: dmText.slice(0, 200),
    });
    return { done: true, stop };
  }

  // 2b) DM failed: public fallback reply asking them to DM the keyword.
  if (!rule.fallback_replies.length) {
    await logEvent({ ...base(), rule: rule.name, result: 'DM failed', error: dmError });
    return { done: true };
  }
  const reply = fill(pick(rule.fallback_replies), vars);
  try {
    await publicReply(item, reply);
    if (!isDryRun()) await r.set(cdKey, '1', { ex: COMMENT_COOLDOWN_S });
    await logEvent({
      ...base(), rule: rule.name,
      result: `${isDryRun() ? 'DRY RUN, would reply' : 'DM failed, replied'} "${reply}"`,
      error: dmError,
    });
    return { done: true };
  } catch (e) {
    await logEvent({ ...base(), rule: rule.name, result: 'DM and public reply both failed', error: `${dmError} / ${e.message}` });
    return { done: true, stop: !!(e.rateLimited || e.tokenProblem) };
  }
}

// ---------- a DM ----------

async function handleDm(item, startedAt) {
  const r = db();
  if (!item.username && item.fromId) item.username = (await r.hget('users', item.fromId)) || undefined;
  const base = () => ({ kind: 'dm', user: who(item), text: item.text });

  const me = await getMe();
  if (isMe(me, item)) return { done: true };
  if (beforeStart(item.ts, startedAt)) return { done: true };
  if (item.ts && Date.now() - item.ts > DM_REPLY_WINDOW_MS - 60000) {
    await logEvent({ ...base(), result: 'expired', error: 'more than 24h old, Instagram no longer allows a reply' });
    return { done: true };
  }

  const m = findRule(item.text, 'dms');
  if (!m.rule) return { done: true };
  const { rule, keyword } = m;
  const vars = { username: item.username || '', keyword };

  const cdKey = `cd:d:${item.fromId}:${rule.name}`;
  if (await r.exists(cdKey)) {
    await logEvent({ ...base(), rule: rule.name, result: 'skipped', error: 'already sent in the last 10 minutes' });
    return { done: true };
  }

  const text = fill(rule.message, vars);
  try {
    await sendMessage({ id: item.fromId }, text, rule);
  } catch (e) {
    if (e.temporary || e.tokenProblem) {
      const t = temporaryOutcome(e, item);
      if (t) {
        if (!e.rateLimited && !e.tokenProblem) await logEvent({ ...base(), rule: rule.name, result: 'will retry', error: e.message });
        return t;
      }
    }
    await logEvent({ ...base(), rule: rule.name, result: 'DM failed', error: e.message });
    return { done: true };
  }
  if (!isDryRun()) await r.set(cdKey, '1', { ex: DM_COOLDOWN_S });

  // Follow-up goes as its own second message.
  let note = '';
  let stop = false;
  const follow = fill(rule.follow_up, vars);
  if (follow.trim()) {
    if (isDryRun()) {
      note = ' + follow-up';
    } else {
      try {
        await ig('POST', '/me/messages', { body: { recipient: { id: item.fromId }, message: { text: follow.slice(0, 1000) } } });
        note = ' + follow-up';
      } catch (e) {
        note = ` (follow-up failed: ${e.message})`;
        stop = !!(e.rateLimited || e.tokenProblem);
      }
    }
  }
  await logEvent({ ...base(), rule: rule.name, result: (isDryRun() ? 'DRY RUN, would reply' : 'replied') + note, sent: text.slice(0, 200) });
  return { done: true, stop };
}
