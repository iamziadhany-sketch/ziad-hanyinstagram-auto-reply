// Meta calls this the moment someone comments on or DMs any connected account.
import { createHmac } from 'node:crypto';
import { sameSecret } from '../lib/http.js';
import { logEvent, warnOnce } from '../lib/db.js';
import { enqueue, drain, toMs } from '../lib/engine.js';
import { getClient } from '../lib/clients.js';

// Meta's one-time check when the callback URL is saved in the dashboard.
export async function GET(request) {
  const q = new URL(request.url).searchParams;
  const expected = (process.env.WEBHOOK_VERIFY_TOKEN || '').trim();
  const given = (q.get('hub.verify_token') || '').trim();
  if (q.get('hub.mode') === 'subscribe' && expected && sameSecret(given, expected)) {
    return new Response(q.get('hub.challenge') || '', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

function signatureIsValid(raw, header) {
  const secret = (process.env.IG_APP_SECRET || '').trim();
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

  const touched = new Map();
  try {
    if (!verified) {
      await warnOnce(null, 'signature', 3600, {
        result: 'warning',
        error: header
          ? 'A webhook arrived with a signature that does not match IG_APP_SECRET. Its contents were ignored; comments are looked up directly instead.'
          : 'A webhook arrived without a signature. Its contents were ignored.',
      });
    }

    for (const entry of body.entry || []) {
      // entry.id is the Instagram account the event belongs to.
      const client = await getClient(entry.id);
      if (!client || client.active === false) continue;
      touched.set(String(client.id), client);

      for (const change of entry.changes || []) {
        if (change.field !== 'comments') continue;
        const v = change.value || {};
        const id = v.id || v.comment_id;
        if (!id) continue;
        if (verified) {
          await enqueue(client, {
            kind: 'comment', id: String(id), text: v.text ?? '', username: v.from?.username,
            fromId: v.from?.id, mediaId: v.media?.id, ts: toMs(entry.time) || Date.now(), verified: true,
          });
        } else {
          // Never trust an unsigned payload: only the id is kept, and the
          // comment is fetched from Instagram before anything is sent.
          await enqueue(client, { kind: 'comment', id: String(id), verified: false });
        }
      }

      if (!verified) continue; // unsigned DMs: the backup check picks them up
      for (const ev of entry.messaging || []) {
        const msg = ev.message;
        if (!msg || msg.is_echo || msg.is_deleted || !msg.mid) continue;
        if (typeof msg.text !== 'string' || !msg.text.trim()) continue;
        await enqueue(client, {
          kind: 'dm', id: String(msg.mid), text: msg.text, fromId: ev.sender?.id,
          ts: toMs(ev.timestamp) || toMs(entry.time) || Date.now(), verified: true,
        });
      }
    }

    // Answer straight away (a few seconds at most; the backup check finishes the rest).
    const deadline = Date.now() + 9000;
    for (const client of touched.values()) await drain(client, deadline);
  } catch (e) {
    console.error('webhook error:', e.message);
    await logEvent(null, { kind: 'system', result: 'webhook error', error: e.message });
  }
  return new Response('EVENT_RECEIVED', { status: 200 });
}
