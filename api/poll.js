// The backup check. cron-job.org calls this every minute:
//   - every minute: answers anything waiting in any client's queue
//   - every 10 minutes per client: looks for missed comments and DMs
//   - once a week per client: renews their Instagram connection
import { checkKey } from '../lib/http.js';
import { db, toObj, logEvent } from '../lib/db.js';
import { drain } from '../lib/engine.js';
import { fullCheck, maybeRefreshToken } from '../lib/scan.js';
import { listClients } from '../lib/clients.js';
import { contextFor } from '../lib/instagram.js';
import { FULL_CHECK_EVERY_MS } from '../lib/config.js';

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  const t0 = Date.now();
  const out = { clients: {} };
  try {
    const r = db();
    const [clients, waiting, lastFull] = await Promise.all([
      listClients(),
      r.smembers('active_queues'),
      r.hgetall('last_full').then(toObj),
    ]);
    await r.set('last_poll', String(t0));
    const active = clients.filter((c) => c.active !== false);
    const waitingSet = new Set((waiting || []).map(String));

    // 1) Queued replies first, for every client that has any.
    for (const c of active) {
      if (waitingSet.has(String(c.id))) out.clients[c.username || c.id] = { queue: await drain(c, Math.min(t0 + 20000, Date.now() + 10000)) };
    }

    // 2) The safety-net scan, for clients that are due (oldest first, one
    //    after another, sharing the time that's left).
    const due = active
      .filter((c) => t0 - Number(lastFull[c.id] || 0) >= FULL_CHECK_EVERY_MS)
      .sort((a, b) => Number(lastFull[a.id] || 0) - Number(lastFull[b.id] || 0));
    for (const c of due) {
      if (Date.now() > t0 + 35000) break;
      await r.hset('last_full', { [c.id]: String(Date.now()) });
      let ctx;
      try { ctx = await contextFor(c); } catch { continue; }
      const res = (out.clients[c.username || c.id] ||= {});
      res.check = await fullCheck(c, ctx, Math.min(Date.now() + 15000, t0 + 40000));
      res.token = await maybeRefreshToken(c);
      if (res.check.comments || res.check.messages) res.queue2 = await drain(c, t0 + 50000);
    }
  } catch (e) {
    out.error = e.message;
    console.error('poll error:', e.message);
    try { await logEvent(null, { kind: 'system', result: 'backup check error', error: e.message }); } catch {}
  }
  out.ms = Date.now() - t0;
  return Response.json(out, { headers: { 'cache-control': 'no-store' } });
}
