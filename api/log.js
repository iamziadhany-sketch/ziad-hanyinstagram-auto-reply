// Your dashboard: /api/log?key=YOUR_CRON_SECRET
import { checkKey, esc, html } from '../lib/http.js';
import { db, safeJson } from '../lib/db.js';
import { isDryRun, HOURLY_CALL_BUDGET } from '../lib/config.js';
import { gate } from '../lib/instagram.js';
import { loadRules } from '../lib/rules.js';

const when = (ms) => (ms ? `<time data-t="${new Date(Number(ms)).toISOString()}">${new Date(Number(ms)).toISOString()}</time>` : '—');

export async function GET(request) {
  const denied = checkKey(request);
  if (denied) return denied;

  const r = db();
  const [rows, status, queueTotal, queueDms, g] = await Promise.all([
    r.lrange('log', 0, 99),
    r.mget('started_at', 'last_poll', 'last_full_check', 'token_refreshed_at', 'pause_until', 'me'),
    r.zcard('queue'),
    r.zcount('queue', 0, 1e13 - 1),
    gate('send'),
  ]);
  const [startedAt, lastPoll, lastFull, tokenAt, pauseUntil, meRaw] = status;
  const me = safeJson(meRaw);

  let rulesNote;
  try { rulesNote = `${loadRules().length} loaded`; } catch (e) { rulesNote = `<b class="bad">${esc(e.message)}</b>`; }

  const now = Date.now();
  const warnings = [];
  if (!lastPoll || now - Number(lastPoll) > 3 * 60000) warnings.push('The backup check has not run in the last 3 minutes. Check your cron-job.org job.');
  if (Number(pauseUntil) > now) warnings.push(`Paused by Instagram until ${when(pauseUntil)}.`);
  else if (!g.ok) warnings.push(esc(g.reason));
  if (!startedAt) warnings.push('Not switched on yet: no webhook or backup check has run.');

  const usageClass = g.usage >= 90 ? 'bad' : g.usage >= 70 ? 'warn' : 'ok';
  const events = rows.map((x) => safeJson(x)).filter(Boolean);

  const tableRows = events.map((e) => {
    const res = String(e.result || '');
    const cls = /fail|error|problem|both failed/i.test(res) ? 'bad' : /paused|retry|skipped|expired|warning/i.test(res) ? 'warn' : /sent|replied|refreshed|resumed/i.test(res) ? 'ok' : '';
    return `<tr>
      <td class="nowrap">${when(Date.parse(e.t))}</td>
      <td>${esc(e.kind || '')}</td>
      <td>${e.user ? esc(e.user) : ''}${e.post ? `<br><a href="${esc(e.post)}" target="_blank" rel="noopener">post</a>` : ''}</td>
      <td>${esc(e.text || '')}</td>
      <td>${esc(e.rule || '')}</td>
      <td class="${cls}">${esc(res)}${e.sent ? `<div class="muted">${esc(e.sent)}</div>` : ''}</td>
      <td class="muted">${esc(e.error || '')}</td>
    </tr>`;
  }).join('');

  return html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>Auto-reply log</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#e5e5ea;--card:#f5f5f7;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--muted:#9a9a9f;--line:#2c2c2e;--card:#1c1c1e;--ok:#3fb950;--warn:#d29922;--bad:#f85149}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
main{max-width:1200px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 14px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;margin-bottom:14px}
.card{background:var(--card);border-radius:10px;padding:10px 12px}
.card b{display:block;font-size:12px;color:var(--muted);font-weight:500}
.card span{font-size:15px}
.alert{background:var(--card);border-left:4px solid var(--warn);padding:8px 12px;margin-bottom:8px;border-radius:6px}
.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;min-width:800px}
th,td{text-align:left;vertical-align:top;padding:7px 8px;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--muted);font-weight:600}
.nowrap{white-space:nowrap}.muted{color:var(--muted);font-size:12.5px}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
a{color:inherit}
</style></head><body><main>
<h1>Instagram auto-reply${me?.username ? ' · @' + esc(me.username) : ''}</h1>
${warnings.map((w) => `<div class="alert">${w}</div>`).join('')}
<div class="cards">
  <div class="card"><b>Mode</b><span class="${isDryRun() ? 'warn' : 'ok'}">${isDryRun() ? 'DRY RUN (nothing is sent)' : 'LIVE'}</span></div>
  <div class="card"><b>API budget used (last hour)</b><span class="${usageClass}">${g.usage}%</span> <span class="muted">${g.calls}/${HOURLY_CALL_BUDGET} calls</span></div>
  <div class="card"><b>Waiting in queue</b><span>${queueTotal}</span> <span class="muted">${queueDms} DMs</span></div>
  <div class="card"><b>Switched on</b><span>${when(startedAt)}</span></div>
  <div class="card"><b>Last backup check</b><span>${when(lastPoll)}</span></div>
  <div class="card"><b>Last full scan</b><span>${when(lastFull)}</span></div>
  <div class="card"><b>Token last renewed</b><span>${tokenAt ? when(tokenAt) : 'not yet'}</span></div>
  <div class="card"><b>Rules</b><span>${rulesNote}</span></div>
</div>
<div class="wrap"><table>
<thead><tr><th>Time</th><th>Type</th><th>Who</th><th>What they said</th><th>Rule</th><th>Result</th><th>Details</th></tr></thead>
<tbody>${tableRows || '<tr><td colspan="7" class="muted">Nothing yet.</td></tr>'}</tbody>
</table></div>
<p class="muted">Last 100 events, newest first. Refreshes every 30 seconds. Times are in your timezone.</p>
</main>
<script>
document.querySelectorAll('time[data-t]').forEach(function(t){
  var d=new Date(t.dataset.t); t.textContent=d.toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
});
</script>
</body></html>`);
}
