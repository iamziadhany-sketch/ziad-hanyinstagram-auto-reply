// Meta calls this when someone removes the app from their Instagram.
// We stop replying for that account straight away.
import { parseSignedRequest } from '../lib/auth.js';
import { listClients, updateClient } from '../lib/clients.js';
import { db, logEvent } from '../lib/db.js';

export async function POST(request) {
  const form = await request.formData().catch(() => null);
  const data = parseSignedRequest(String(form?.get('signed_request') || ''));
  if (!data?.user_id) return new Response('bad request', { status: 400 });
  const uid = String(data.user_id);
  const client = (await listClients()).find((c) => String(c.id) === uid || String(c.app_id) === uid);
  if (client) {
    await updateClient(client.id, { active: false });
    await db().hdel('tokens', String(client.id));
    await logEvent(client.id, { kind: 'system', result: 'disconnected', error: 'The account removed the app from Instagram. Replies stopped.' });
  }
  return new Response('ok', { status: 200 });
}
