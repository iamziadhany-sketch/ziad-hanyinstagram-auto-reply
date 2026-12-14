// /connect?i=INVITE  — the link you send a client. It shows a short page,
// then sends them to Instagram to approve the connection.
import { esc } from '../lib/http.js';
import { page } from '../lib/page.js';
import { readInvite } from '../lib/clients.js';
import { baseUrl } from '../lib/auth.js';
import { AUTHORIZE_URL, SCOPES } from '../lib/config.js';

export async function GET(request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('i');
  const invite = await readInvite(code);
  if (!invite) {
    return page('Link expired', `<h1>This link has expired</h1><p class="muted">Ask for a new connection link.</p>`, 410);
  }
  if (!process.env.IG_APP_ID) {
    return page('Not ready', `<h1>Not set up yet</h1><p class="muted">IG_APP_ID is missing in Vercel.</p>`, 500);
  }

  const auth = new URL(AUTHORIZE_URL);
  auth.searchParams.set('enable_fb_login', '0');
  auth.searchParams.set('force_authentication', '1');
  auth.searchParams.set('client_id', process.env.IG_APP_ID);
  auth.searchParams.set('redirect_uri', `${baseUrl(request)}/api/callback`);
  auth.searchParams.set('response_type', 'code');
  auth.searchParams.set('scope', SCOPES.join(','));
  auth.searchParams.set('state', code);

  return page('Connect Instagram', `
    <div style="max-width:520px;margin:40px auto;text-align:center">
      <h1>Connect your Instagram</h1>
      <p class="muted">This lets ZAZA send your link automatically to people who comment or message a keyword on your account.
      It can read comments and messages and send replies. It can't post, change your profile or see your password.</p>
      <p class="muted">Your Instagram must be a Professional account (Business or Creator).</p>
      <p style="margin-top:22px"><a class="btn primary" href="${esc(auth.toString())}">Continue with Instagram</a></p>
      ${invite.note ? `<p class="muted" style="margin-top:18px">${esc(invite.note)}</p>` : ''}
    </div>`);
}
