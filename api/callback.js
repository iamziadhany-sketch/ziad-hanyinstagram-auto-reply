// Instagram sends the client back here after they approve. We swap the code
// for a long-lasting access token, save the client, and switch on webhooks
// for their account.
import { esc } from '../lib/http.js';
import { page } from '../lib/page.js';
import { logEvent, safeJson } from '../lib/db.js';
import { readInvite, useInvite, getClient, saveClient, saveTokenRecord } from '../lib/clients.js';
import { baseUrl } from '../lib/auth.js';
import { GRAPH_BASE, OAUTH_BASE, API_VERSION, TOKEN_REFRESH_EVERY_MS } from '../lib/config.js';

const fail = (msg) => page('Could not connect', `<div style="max-width:520px;margin:40px auto;text-align:center"><h1>Couldn't connect</h1><p class="muted">${esc(msg)}</p></div>`, 400);

async function getJson(res) {
  const data = safeJson(await res.text(), {});
  if (!res.ok || data.error || data.error_message) {
    throw new Error(data.error?.message || data.error_message || data.error_description || `HTTP ${res.status}`);
  }
  return data;
}

export async function GET(request) {
  const url = new URL(request.url);
  const state = url.searchParams.get('state');
  const code = (url.searchParams.get('code') || '').replace(/#_$/, '');
  if (url.searchParams.get('error')) return fail('The connection was cancelled. You can open the link again to retry.');

  const invite = await readInvite(state);
  if (!invite) return fail('This connection link has expired. Ask for a new one.');
  if (!code) return fail('Instagram did not send a code back. Please try the link again.');

  try {
    // 1) code -> short-lived token
    const form = new URLSearchParams({
      client_id: process.env.IG_APP_ID || '',
      client_secret: process.env.IG_APP_SECRET || '',
      grant_type: 'authorization_code',
      redirect_uri: `${baseUrl(request)}/api/callback`,
      code,
    });
    const short = await getJson(await fetch(`${OAUTH_BASE}/oauth/access_token`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(15000),
    }));
    const shortToken = short.access_token || short.data?.[0]?.access_token;
    if (!shortToken) throw new Error('No access token in Instagram\'s answer.');

    // 2) short-lived -> long-lived (about 60 days, renewed weekly)
    const longUrl = new URL(`${GRAPH_BASE}/access_token`);
    longUrl.searchParams.set('grant_type', 'ig_exchange_token');
    longUrl.searchParams.set('client_secret', process.env.IG_APP_SECRET || '');
    longUrl.searchParams.set('access_token', shortToken);
    const long = await getJson(await fetch(longUrl, { signal: AbortSignal.timeout(15000) }));
    const token = long.access_token;

    // 3) who is this?
    const me = await getJson(await fetch(`${GRAPH_BASE}/${API_VERSION}/me?fields=user_id,username,name`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
    }));
    const id = String(me.user_id || '');
    if (!id) throw new Error('Instagram did not say which account this is.');

    // 4) switch on comment + message webhooks for this account
    await getJson(await fetch(`${GRAPH_BASE}/${API_VERSION}/me/subscribed_apps?subscribed_fields=comments,messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
    }));

    // 5) save (reconnecting keeps the client's rules and settings)
    const now = Date.now();
    const existing = await getClient(id);
    const client = existing
      ? { ...existing, username: me.username || existing.username, app_id: String(me.id || existing.app_id || ''), active: true, reconnectedAt: now }
      : {
          id, app_id: String(me.id || ''), username: me.username || '', name: me.name || invite.note || '',
          rules: [], dryRun: true, active: true, startedAt: now, connectedAt: now,
        };
    await saveClient(client);
    await saveTokenRecord(id, {
      token, refreshedAt: now, nextTry: now + TOKEN_REFRESH_EVERY_MS,
      expiresAt: now + (Number(long.expires_in) || 5184000) * 1000,
    });
    await useInvite(state);
    await logEvent(id, { kind: 'system', result: existing ? 'reconnected' : 'connected', error: `@${client.username} connected. Starts in TEST mode.` });

    return page('Connected', `
      <div style="max-width:520px;margin:40px auto;text-align:center">
        <h1>✅ @${esc(client.username)} is connected</h1>
        <p class="muted">You can close this page. Nothing will be sent until it's switched on.</p>
      </div>`);
  } catch (e) {
    console.error('connect failed:', e.message);
    await logEvent(null, { kind: 'system', result: 'connect failed', error: e.message });
    return fail(`Instagram said: ${e.message}. Please try the link again.`);
  }
}
