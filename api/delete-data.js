// Meta calls this when someone asks for their data to be deleted.
// We delete the account's data and answer with a confirmation code.
import { randomBytes } from 'node:crypto';
import { parseSignedRequest, baseUrl } from '../lib/auth.js';
import { listClients, deleteClientData } from '../lib/clients.js';
import { db } from '../lib/db.js';
import { page } from '../lib/page.js';
import { esc } from '../lib/http.js';

export async function POST(request) {
  const form = await request.formData().catch(() => null);
  const data = parseSignedRequest(String(form?.get('signed_request') || ''));
  if (!data?.user_id) return new Response('bad request', { status: 400 });
  const uid = String(data.user_id);
  const client = (await listClients()).find((c) => String(c.id) === uid || String(c.app_id) === uid);
  if (client) await deleteClientData(client.id);
  const code = randomBytes(8).toString('hex');
  await db().set('deletion:' + code, JSON.stringify({ at: Date.now(), found: !!client }), { ex: 90 * 24 * 3600 });
  return Response.json({ url: `${baseUrl(request)}/api/delete-data?code=${code}`, confirmation_code: code });
}

// Status page for a deletion request.
export async function GET(request) {
  const code = new URL(request.url).searchParams.get('code') || '';
  const rec = /^[a-f0-9]{16}$/.test(code) ? await db().get('deletion:' + code) : null;
  return page('Data deletion', rec
    ? `<h1>Data deleted</h1><p>Request <code>${esc(code)}</code> is complete. All data for that account has been removed.</p>`
    : `<h1>Data deletion</h1><p class="muted">To have your data deleted, remove this app from your Instagram settings (Settings → Website permissions → Apps and websites) or message the account you interacted with.</p>`);
}
