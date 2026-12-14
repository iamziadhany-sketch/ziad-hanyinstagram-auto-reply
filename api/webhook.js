// Meta calls this the moment someone comments or DMs.
import { createHmac } from 'node:crypto';
import { sameSecret } from '../lib/http.js';
import { logEvent, warnOnce } from '../lib/db.js';
import { enqueue, drain, getStartedAt, toMs } from '../lib/engine.js';

// Meta's one-time check when you paste the callback URL into the dashboard.
export async function GET(request) {
  const q = new URL(request.url).searchParams;
  const expected = process.env.WEBHOOK_VERIFY_TOKEN;
  if (q.get('hub.mode') === 'subscribe' && expected && sameSecret(q.get('hub.verify_token'), expected)) {
    return new Response(q.get('hub.challenge') || '', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

function signatureIsValid(raw, header) {
  const secret = process.env.IG_APP_SECRET;
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
  return sameSecret(header, expected);
}

export async function POST(request) {
  const raw = await request.text();
  const header = request.headers.get('x-hub-signature-256');
  const verified = signatureIsValid(raw, header);

  let body;
  try { body = JSON.parse(raw); } catch { return new Response('ok', { status: 200 }); }

  try {
    const startedAt = await getStartedAt();
    if (!verified) {
      await warnOnce('signature', 3600, {
        result: 'warning',
        error: header
          ? 'A webhook arrived with a signature that does not match IG_APP_SECRET. Its contents were ignored; comments are looked up directly instead. Check that IG_APP_SECRET is the Instagram app secret.'
          : 'A webhook arrived without a signature. Its contents were ignored.',
      });
    }

    for (const entry of body.entry || []) {
      // Comments
      for (const change of entry.changes || []) {
        if (change.field !== 'comments') continue;
        const v = change.value || {};
        const id = v.id || v.comment_id;
        if (!id) continue;
        if (verified) {
          await enqueue({
            kind: 'comment', id: String(id), text: v.text ?? '', username: v.from?.username,
            fromId: v.from?.id, mediaId: v.media?.id, ts: toMs(entry.time) || Date.now(),
            verified: true, ownId: entry.id,
          }, startedAt);
        } else {
          // Never trust an unsigned payload: only keep the id, the comment
          // will be fetched from Instagram before anything is sent.
          await enqueue({ kind: 'comment', id: String(id), verified: false }, startedAt);
        }
      }

      // DMs (unsigned ones are skipped; the backup check picks them up)
      if (!verified) continue;
      for (const ev of entry.messaging || []) {
        const msg = ev.message;
        if (!msg || msg.is_echo || msg.is_deleted || !msg.mid) continue;
        if (typeof msg.text !== 'string' || !msg.text.trim()) continue;
        await enqueue({
          kind: 'dm', id: String(msg.mid), text: msg.text, fromId: ev.sender?.id,
          ts: toMs(ev.timestamp) || toMs(entry.time) || Date.now(), verified: true, ownId: entry.id,
        }, startedAt);
      }
    }

    // Answer straight away (a few seconds max; the backup check finishes the rest).
    await drain(Date.now() + 9000);
  } catch (e) {
    console.error('webhook error:', e.message);
    await logEvent({ kind: 'system', result: 'webhook error', error: e.message });
  }
  return new Response('EVENT_RECEIVED', { status: 200 });
}
