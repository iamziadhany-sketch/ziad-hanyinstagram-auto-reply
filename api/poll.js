// The backup check. cron-job.org calls this every minute:
//   - every minute: answers anything waiting in the queue
//   - every 5 minutes: looks through Instagram for missed comments and DMs
//   - once a week: renews the access token
import { checkKey } from '../lib/http.js';
import { db, logEvent } from '../lib/db.js';
import { drain, getStartedAt } from '../lib/engine.js';
import { fullCheck, maybeRefreshToken } from '../lib/scan.js';
import { FULL_CHECK_EVERY_MS } from '../lib/config.js';

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  const t0 = Date.now();
  const out = {};
  try {
    const r = db();
    const startedAt = await getStartedAt();
    const lastFull = Number(await r.get('last_full_check')) || 0;
    await r.set('last_poll', String(t0));

    // Queued replies first (DMs before comments).
    out.queue = await drain(t0 + 15000);

    if (t0 - lastFull >= FULL_CHECK_EVERY_MS) {
      await r.set('last_full_check', String(t0));
      out.check = await fullCheck(t0 + 35000, startedAt);
    }

    out.token = await maybeRefreshToken();

    // Anything the check just found. Finishes well inside 60 seconds.
    out.queue2 = await drain(t0 + 50000);
  } catch (e) {
    out.error = e.message;
    console.error('poll error:', e.message);
    try { await logEvent({ kind: 'system', result: 'backup check error', error: e.message }); } catch {}
  }
  out.ms = Date.now() - t0;
  return Response.json(out, { headers: { 'cache-control': 'no-store' } });
}
