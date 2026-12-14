// /admin — your control panel. Password = ADMIN_PASSWORD in Vercel.
import { esc } from '../lib/http.js';
import { page, when, redirect } from '../lib/page.js';
import { db, ck, safeJson } from '../lib/db.js';
import { isAdmin, passwordOk, loginCookie, logoutCookie, baseUrl } from '../lib/auth.js';
import {
  listClients, getClient, updateClient, deleteClientData, getTokenRecord,
  createInvite, listInvites, deleteInvite,
} from '../lib/clients.js';
import { cleanRules, EXAMPLE_RULE } from '../lib/rules.js';
import { gate } from '../lib/instagram.js';
import { HOURLY_CALL_BUDGET } from '../lib/config.js';

const ADMIN = '/admin';

// ---------- GET ----------

export async function GET(request) {
  if (!process.env.ADMIN_PASSWORD) {
    return page('Setup needed', '<h1>Almost there</h1><p>Add <code>ADMIN_PASSWORD</code> in Vercel → Settings → Environment Variables, then redeploy.</p>', 500);
  }
  if (!isAdmin(request)) return loginPage();
  const url = new URL(request.url);
  const cid = url.searchParams.get('c');
  const flash = url.searchParams.get('ok');
  const error = url.searchParams.get('err');
  if (cid) {
    const client = await getClient(cid);
    if (!client) return redirect(`${ADMIN}?err=${encodeURIComponent('That client no longer exists.')}`);
    return clientPage(request, client, { flash, error });
  }
  return homePage(request, { flash, error, newInvite: url.searchParams.get('invite') });
}

function loginPage(error) {
  return page('Admin login', `
    <div style="max-width:360px;margin:60px auto">
      <h1>ZAZA Auto Reply</h1>
      <p class="muted">Admin login</p>
      ${error ? `<div class="alert bad">${esc(error)}</div>` : ''}
      <form method="post" action="${ADMIN}">
        <input type="hidden" name="action" value="login">
        <label>Password</label><input type="password" name="password" autofocus required>
        <p><button class="primary" type="submit">Log in</button></p>
      </form>
    </div>`, error ? 401 : 200);
}

async function clientStatus(c) {
  const r = db();
  const [queue, last, g, tok] = await Promise.all([
    r.zcard(ck(c.id, 'queue')),
    r.lrange(ck(c.id, 'log'), 0, 0),
    gate(c.id, 'send'),
    getTokenRecord(c.id),
  ]);
  return { queue, last: safeJson(last?.[0]), g, connected: !!tok?.token, expiresAt: tok?.expiresAt, neverExpires: !!tok?.neverExpires };
}

async function homePage(request, { flash, error, newInvite }) {
  const r = db();
  const base = baseUrl(request);
  const [clients, invites, lastPoll, syslog] = await Promise.all([
    listClients(), listInvites(), r.get('last_poll'), r.lrange('syslog', 0, 19),
  ]);
  const statuses = await Promise.all(clients.map(clientStatus));

  const warnings = [];
  if (!lastPoll || Date.now() - Number(lastPoll) > 3 * 60000) warnings.push('The backup check has not run in the last 3 minutes. Check the cron-job.org job.');
  for (const name of ['IG_APP_ID', 'IG_APP_SECRET', 'IG_CONFIG_ID', 'WEBHOOK_VERIFY_TOKEN', 'CRON_SECRET']) {
    if (!process.env[name]) warnings.push(`<code>${name}</code> is not set in Vercel.`);
  }

  const clientRows = clients.map((c, i) => {
    const s = statuses[i];
    const mode = c.active === false ? '<span class="pill">OFF</span>'
      : c.dryRun !== false ? '<span class="pill warn">TEST</span>' : '<span class="pill ok">LIVE</span>';
    const usageCls = s.g.usage >= 90 ? 'bad' : s.g.usage >= 70 ? 'warn' : 'muted';
    return `<div class="client">
      <div>
        <h3 style="margin:0">@${esc(c.username)} ${mode} ${s.connected ? '' : '<span class="pill bad">disconnected</span>'}</h3>
        <div class="muted">${esc(c.name || '')} · ${c.rules?.length || 0} rule(s) · queue ${s.queue} ·
        <span class="${usageCls}">budget ${s.g.usage}%</span>${s.g.ok ? '' : ` · <span class="warn">${esc(s.g.reason)}</span>`}</div>
        ${s.last ? `<div class="muted">Last: ${when(Date.parse(s.last.t))} — ${esc(s.last.result || '')} ${s.last.user ? esc(s.last.user) : ''}</div>` : ''}
      </div>
      <a class="btn" href="${ADMIN}?c=${encodeURIComponent(c.id)}">Open</a>
    </div>`;
  }).join('') || '<p class="muted">No clients yet. Create a connection link below and open it yourself to connect your own account first.</p>';

  const inviteRows = invites.map((inv) => {
    const link = `${base}/connect?i=${inv.code}`;
    return `<div class="client"><div><b>${esc(inv.note || 'Unnamed')}</b><div class="muted">${when(inv.createdAt)} · expires after 7 days</div>
      <div class="code" style="margin-top:6px">${esc(link)}</div></div>
      <div class="row"><button type="button" data-copy="${esc(link)}">Copy link</button>
      <form class="inline" method="post" action="${ADMIN}"><input type="hidden" name="action" value="cancel_invite"><input type="hidden" name="code" value="${esc(inv.code)}"><button type="submit">Cancel</button></form></div></div>`;
  }).join('');

  const sysRows = syslog.map((x) => safeJson(x)).filter(Boolean)
    .map((e) => `<tr><td class="nowrap">${when(Date.parse(e.t))}</td><td>${esc(e.result || '')}</td><td class="muted">${esc(e.error || '')}</td></tr>`).join('');

  return page('ZAZA Auto Reply', `
    <div class="top"><div><h1>ZAZA Auto Reply</h1><div class="muted">Last backup check: ${when(lastPoll)}</div></div>
    <form method="post" action="${ADMIN}"><input type="hidden" name="action" value="logout"><button type="submit">Log out</button></form></div>
    ${flash ? `<div class="alert good">${esc(flash)}</div>` : ''}
    ${error ? `<div class="alert bad">${esc(error)}</div>` : ''}
    ${warnings.map((w) => `<div class="alert">${w}</div>`).join('')}
    ${newInvite ? `<div class="alert good"><b>New connection link ready.</b> Send it to the client (or open it yourself for your own account):
      <div class="code" style="margin:8px 0">${esc(`${base}/connect?i=${newInvite}`)}</div>
      <button type="button" data-copy="${esc(`${base}/connect?i=${newInvite}`)}">Copy link</button></div>` : ''}

    <h2>Clients</h2>
    ${clientRows}

    <h2>Add a client</h2>
    <form method="post" action="${ADMIN}" class="row">
      <input type="hidden" name="action" value="create_invite">
      <input type="text" name="note" placeholder="Client name (just for you), e.g. Dr Omar" style="max-width:360px">
      <button class="primary" type="submit">Create connection link</button>
    </form>
    <p class="muted">The client opens the link, logs in to Instagram and approves. They appear above in TEST mode.</p>
    ${inviteRows ? `<h3 style="margin-top:16px">Open links</h3>${inviteRows}` : ''}

    <h2>Setup addresses (for the Meta dashboard)</h2>
    <div class="cards">
      <div class="card"><b>Webhook callback URL</b><span class="code">${esc(base)}/api/webhook</span></div>
      <div class="card"><b>OAuth redirect URI</b><span class="code">${esc(base)}/api/callback</span></div>
      <div class="card"><b>Deauthorize callback URL</b><span class="code">${esc(base)}/api/deauth</span></div>
      <div class="card"><b>Data deletion request URL</b><span class="code">${esc(base)}/api/delete-data</span></div>
      <div class="card"><b>Privacy policy URL</b><span class="code">${esc(base)}/privacy</span></div>
    </div>

    <h2>System log</h2>
    <div class="wrap"><table><thead><tr><th>Time</th><th>What</th><th>Details</th></tr></thead>
    <tbody>${sysRows || '<tr><td colspan="3" class="muted">Nothing yet.</td></tr>'}</tbody></table></div>
  `);
}

function ruleForm(rule, i) {
  const v = (x) => esc(Array.isArray(x) ? x.join('\n') : x ?? '');
  const kw = esc(Array.isArray(rule.keywords) ? rule.keywords.join(', ') : rule.keywords ?? '');
  const p = `r${i}_`;
  return `<div class="rule">
    <div class="row" style="justify-content:space-between"><h3>Rule ${i + 1}</h3>
      <label style="margin:0;color:var(--bad)"><input type="checkbox" name="${p}delete"> Delete this rule</label></div>
    <div class="grid2">
      <div><label>Name</label><input type="text" name="${p}name" value="${esc(rule.name || '')}"></div>
      <div><label>Keywords (separate with commas)</label><input type="text" name="${p}keywords" value="${kw}" placeholder="GUIDE, دليل"></div>
    </div>
    <div class="checks">
      <label><input type="radio" name="${p}match" value="contains" ${rule.match !== 'exact' ? 'checked' : ''}> Keyword anywhere in the comment</label>
      <label><input type="radio" name="${p}match" value="exact" ${rule.match === 'exact' ? 'checked' : ''}> Comment is exactly the keyword</label>
    </div>
    <div class="checks">
      <label><input type="checkbox" name="${p}comments" ${rule.comments !== false ? 'checked' : ''}> React to comments</label>
      <label><input type="checkbox" name="${p}dms" ${rule.dms !== false ? 'checked' : ''}> React to DMs</label>
    </div>
    <label>DM message ({username} and {keyword} work)</label><textarea name="${p}message">${v(rule.message)}</textarea>
    <div class="grid2">
      <div><label>Button text (max 20 characters, optional)</label><input type="text" name="${p}button_title" maxlength="20" value="${v(rule.button_title)}"></div>
      <div><label>Button link (optional)</label><input type="url" name="${p}button_url" value="${v(rule.button_url)}" placeholder="https://"></div>
    </div>
    <label>Follow-up line (optional)</label><textarea name="${p}follow_up" style="min-height:44px">${v(rule.follow_up)}</textarea>
    <div class="grid2">
      <div><label>Public replies after the DM is sent (one per line, picked at random)</label><textarea name="${p}success_replies">${v(rule.success_replies)}</textarea></div>
      <div><label>Public replies when the DM can't be sent (one per line)</label><textarea name="${p}fallback_replies">${v(rule.fallback_replies)}</textarea></div>
    </div>
    <label>Only these posts (paste post links, one per line; leave empty for all posts)</label><textarea name="${p}posts" style="min-height:44px">${v(rule.posts)}</textarea>
  </div>`;
}

async function clientPage(request, c, { flash, error, draftRules }) {
  const r = db();
  const [s, rows] = await Promise.all([clientStatus(c), r.lrange(ck(c.id, 'log'), 0, 99)]);
  const rules = draftRules || c.rules || [];
  const events = rows.map((x) => safeJson(x)).filter(Boolean);
  const tableRows = events.map((e) => {
    const res = String(e.result || '');
    const cls = /fail|error|problem/i.test(res) ? 'bad' : /paused|retry|skipped|expired|warning/i.test(res) ? 'warn' : /sent|replied|connected|renewed|resumed/i.test(res) ? 'ok' : '';
    return `<tr><td class="nowrap">${when(Date.parse(e.t))}</td><td>${esc(e.kind || '')}</td>
      <td>${e.user ? esc(e.user) : ''}${e.post ? `<br><a href="${esc(e.post)}" target="_blank" rel="noopener">post</a>` : ''}</td>
      <td>${esc(e.text || '')}</td><td>${esc(e.rule || '')}</td>
      <td class="${cls}">${esc(res)}${e.sent ? `<div class="muted">${esc(e.sent)}</div>` : ''}</td>
      <td class="muted">${esc(e.error || '')}</td></tr>`;
  }).join('');
  const id = esc(c.id);

  return page(`@${c.username}`, `
    <div class="top"><div><a href="${ADMIN}">← All clients</a><h1>@${esc(c.username)}</h1><div class="muted">${esc(c.name || '')} · connected ${when(c.connectedAt)}</div></div></div>
    ${flash ? `<div class="alert good">${esc(flash)}</div>` : ''}
    ${error ? `<div class="alert bad">${esc(error)}</div>` : ''}
    ${s.connected ? '' : '<div class="alert bad">Not connected. Create a new connection link on the main page and send it to the client.</div>'}
    ${s.g.ok ? '' : `<div class="alert">${esc(s.g.reason)}</div>`}

    <div class="cards">
      <div class="card"><b>Mode</b>${c.active === false ? 'OFF' : c.dryRun !== false ? '<span class="warn">TEST (nothing is sent)</span>' : '<span class="ok">LIVE</span>'}</div>
      <div class="card"><b>API budget used (last hour)</b><span class="${s.g.usage >= 90 ? 'bad' : s.g.usage >= 70 ? 'warn' : 'ok'}">${s.g.usage}%</span> <span class="muted">${s.g.calls}/${HOURLY_CALL_BUDGET}</span></div>
      <div class="card"><b>Waiting in queue</b>${s.queue}</div>
      <div class="card"><b>Connection expires</b>${s.neverExpires ? 'Never' : when(s.expiresAt)}</div>
    </div>

    <h2>Settings</h2>
    <form method="post" action="${ADMIN}?c=${id}">
      <input type="hidden" name="action" value="save_settings"><input type="hidden" name="c" value="${id}">
      <div class="grid2"><div><label>Name (just for you)</label><input type="text" name="name" value="${esc(c.name || '')}"></div><div></div></div>
      <div class="checks">
        <label><input type="radio" name="mode" value="test" ${c.dryRun !== false ? 'checked' : ''}> TEST — log what it would send, send nothing</label>
        <label><input type="radio" name="mode" value="live" ${c.dryRun === false ? 'checked' : ''}> LIVE — really send</label>
      </div>
      <div class="checks"><label><input type="checkbox" name="active" ${c.active !== false ? 'checked' : ''}> Switched on</label></div>
      <p><button class="primary" type="submit">Save settings</button></p>
    </form>

    <h2>Keywords and messages</h2>
    <form method="post" action="${ADMIN}?c=${id}">
      <input type="hidden" name="c" value="${id}"><input type="hidden" name="count" value="${rules.length}">
      ${rules.map(ruleForm).join('') || '<p class="muted">No rules yet. Click "Add a rule".</p>'}
      <div class="row"><button class="primary" type="submit" name="action" value="save_rules">Save rules</button>
      <button type="submit" name="action" value="add_rule">+ Add a rule</button></div>
    </form>

    <h2>Activity</h2>
    <div class="wrap"><table><thead><tr><th>Time</th><th>Type</th><th>Who</th><th>What they said</th><th>Rule</th><th>Result</th><th>Details</th></tr></thead>
    <tbody>${tableRows || '<tr><td colspan="7" class="muted">Nothing yet.</td></tr>'}</tbody></table></div>

    <h2>Remove client</h2>
    <form method="post" action="${ADMIN}" data-confirm="Remove @${esc(c.username)} and delete all their data? This can't be undone.">
      <input type="hidden" name="action" value="delete_client"><input type="hidden" name="c" value="${id}">
      <p class="muted">Stops all replies for this account and deletes its rules, log and connection. The client can also remove the app from their Instagram settings.</p>
      <button class="danger" type="submit">Remove @${esc(c.username)}</button>
    </form>
  `);
}

// ---------- POST ----------

function rulesFromForm(form) {
  const n = Math.min(Number(form.get('count')) || 0, 50);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = `r${i}_`;
    if (form.get(p + 'delete')) continue;
    out.push({
      name: form.get(p + 'name') || '',
      keywords: form.get(p + 'keywords') || '',
      match: form.get(p + 'match') || 'contains',
      comments: !!form.get(p + 'comments'),
      dms: !!form.get(p + 'dms'),
      posts: form.get(p + 'posts') || '',
      message: form.get(p + 'message') || '',
      button_title: form.get(p + 'button_title') || '',
      button_url: form.get(p + 'button_url') || '',
      follow_up: form.get(p + 'follow_up') || '',
      success_replies: form.get(p + 'success_replies') || '',
      fallback_replies: form.get(p + 'fallback_replies') || '',
    });
  }
  return out;
}

export async function POST(request) {
  const form = await request.formData();
  const action = String(form.get('action') || '');

  if (action === 'login') {
    if (!passwordOk(String(form.get('password') || ''))) {
      await new Promise((r) => setTimeout(r, 800));
      return loginPage('Wrong password.');
    }
    return redirect(ADMIN, { 'set-cookie': loginCookie() });
  }
  if (!isAdmin(request)) return loginPage();
  if (action === 'logout') return redirect(ADMIN, { 'set-cookie': logoutCookie() });

  if (action === 'create_invite') {
    const code = await createInvite(String(form.get('note') || '').slice(0, 80));
    return redirect(`${ADMIN}?invite=${code}`);
  }
  if (action === 'cancel_invite') {
    await deleteInvite(String(form.get('code') || ''));
    return redirect(`${ADMIN}?ok=${encodeURIComponent('Link cancelled.')}`);
  }

  const cid = String(form.get('c') || '');
  const client = await getClient(cid);
  if (!client) return redirect(`${ADMIN}?err=${encodeURIComponent('That client no longer exists.')}`);
  const back = (msg, key = 'ok') => redirect(`${ADMIN}?c=${encodeURIComponent(cid)}&${key}=${encodeURIComponent(msg)}`);

  if (action === 'save_settings') {
    const live = form.get('mode') === 'live';
    await updateClient(cid, { name: String(form.get('name') || '').slice(0, 80), dryRun: !live, active: !!form.get('active') });
    return back(live ? 'Saved. LIVE: replies are really sent now.' : 'Saved. TEST mode: nothing is sent.');
  }

  if (action === 'save_rules' || action === 'add_rule') {
    const raw = rulesFromForm(form);
    if (action === 'add_rule') raw.push({ ...EXAMPLE_RULE, name: `Rule ${raw.length + 1}` });
    let rules;
    try {
      rules = cleanRules(raw);
    } catch (e) {
      return clientPage(request, client, { error: 'Not saved: ' + e.message, draftRules: raw });
    }
    await updateClient(cid, { rules });
    return back(action === 'add_rule' ? 'Rule added with example text. Change it and click Save rules.' : 'Rules saved. They apply straight away.');
  }

  if (action === 'delete_client') {
    await deleteClientData(cid);
    return redirect(`${ADMIN}?ok=${encodeURIComponent(`@${client.username} removed.`)}`);
  }

  return redirect(ADMIN);
}
