// Meta sends the client back here after they approve. We swap the code for an
// access token, find the Instagram account(s) they picked, save each one as a
// client, and switch on comment + message webhooks for them.
import { esc } from '../lib/http.js';
import { page } from '../lib/page.js';
import { logEvent, safeJson } from '../lib/db.js';
import { readInvite, useInvite, getClient, saveClient, saveTokenRecord } from '../lib/clients.js';
import { baseUrl } from '../lib/auth.js';
import { GRAPH_BASE, API_VERSION } from '../lib/config.js';

const G = `${GRAPH_BASE}/${API_VERSION}`;
const fail = (msg) => page('Could not connect', `<div style="max-width:520px;margin:40px auto;text-align:center"><h1>Couldn't connect</h1><p class="muted">${esc(msg)}</p></div>`, 400);

async function getJson(res) {
  const data = safeJson(await res.text(), {});
  if (!res.ok || data.error || data.error_message) {
    throw new Error(data.error?.message || data.error_message || data.error_description || `HTTP ${res.status}`);
  }
  return data;
}

const call = (path, token, opts = {}) => fetch(`${G}${path}`, {
  ...opts, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
}).then(getJson);

export async function GET(request) {
  const url = new URL(request.url);
  const state = url.searchParams.get('state');
  const code = (url.searchParams.get('code') || '').replace(/#_$/, '');
  if (url.searchParams.get('error')) return fail('The connection was cancelled. You can open the link again to retry.');

  const invite = await readInvite(state);
  if (!invite) return fail('This connection link has expired. Ask for a new one.');
  if (!code) return fail('Meta did not send a code back. Please try the link again.');

  try {
    // 1) code -> access token
    const tokenUrl = new URL(`${G}/oauth/access_token`);
    tokenUrl.searchParams.set('client_id', (process.env.IG_APP_ID || '').trim());
    tokenUrl.searchParams.set('client_secret', (process.env.IG_APP_SECRET || '').trim());
    tokenUrl.searchParams.set('redirect_uri', `${baseUrl(request)}/api/callback`);
    tokenUrl.searchParams.set('code', code);
    const tok = await getJson(await fetch(tokenUrl, { signal: AbortSignal.timeout(15000) }));
    const token = tok.access_token;
    if (!token) throw new Error('No access token in Meta\'s answer.');
    const expiresIn = Number(tok.expires_in) || 0;

    // 2) which Instagram account(s) did they pick?
    const me = await call('/me?fields=id,name', token).catch(() => ({}));
    const list = await call('/me/assigned_instagram_accounts?fields=id,username,name&limit=25', token);
    const accounts = [];
    for (const a of list.data || []) {
      const id = String(a.id || a.instagram_account_id || '');
      if (!id) continue;
      let username = a.username;
      let name = a.name;
      if (!username) {
        const d = await call(`/${id}?fields=id,username,name`, token).catch(() => ({}));
        username = d.username; name = name || d.name;
      }
      accounts.push({ id, username: username || id, name: name || '' });
    }
    if (!accounts.length) throw new Error('No Instagram account was selected. Open the link again and tick your Instagram account.');

    // 3) save each account and switch on its webhooks
    const now = Date.now();
    const done = [];
    for (const a of accounts) {
      await call(`/${a.id}/subscribed_apps?subscribed_fields=comments,messages`, token, { method: 'POST' });
      const existing = await getClient(a.id);
      const client = existing
        ? { ...existing, username: a.username, app_id: String(me.id || existing.app_id || ''), active: true, reconnectedAt: now }
        : {
            id: a.id, app_id: String(me.id || ''), username: a.username, name: invite.note || a.name || '',
            rules: [], dryRun: true, active: true, startedAt: now, connectedAt: now,
          };
      await saveClient(client);
      await saveTokenRecord(a.id, {
        token, refreshedAt: now, neverExpires: !expiresIn, expiresAt: expiresIn ? now + expiresIn * 1000 : null,
      });
      await logEvent(a.id, { kind: 'system', result: existing ? 'reconnected' : 'connected', error: `@${a.username} connected. Starts in TEST mode.` });
      done.push(a.username);
    }
    await useInvite(state);

    return page('Connected', `
      <div style="max-width:520px;margin:40px auto;text-align:center">
        <h1>✅ ${done.map((u) => '@' + esc(u)).join(', ')} connected</h1>
        <p class="muted">You can close this page. Nothing will be sent until it's switched on.</p>
      </div>`);
  } catch (e) {
    console.error('connect failed:', e.message);
    await logEvent(null, { kind: 'system', result: 'connect failed', error: e.message });
    return fail(`Meta said: ${e.message}`);
  }
}
