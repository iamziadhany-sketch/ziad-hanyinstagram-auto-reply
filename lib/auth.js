import { createHmac } from 'node:crypto';
import { sameSecret } from './http.js';

// ---------- admin login (a cookie signed with ADMIN_PASSWORD) ----------

const COOKIE = 'zaza_admin';

function adminToken() {
  const pw = process.env.ADMIN_PASSWORD || '';
  return createHmac('sha256', pw).update('zaza-admin-v1').digest('hex');
}

export function isAdmin(request) {
  if (!process.env.ADMIN_PASSWORD) return false;
  const cookies = Object.fromEntries((request.headers.get('cookie') || '').split(';').map((c) => {
    const i = c.indexOf('=');
    return [c.slice(0, i).trim(), c.slice(i + 1).trim()];
  }));
  return sameSecret(cookies[COOKIE], adminToken());
}

export function passwordOk(pw) {
  return !!process.env.ADMIN_PASSWORD && sameSecret(pw, process.env.ADMIN_PASSWORD);
}

export function loginCookie() {
  return `${COOKIE}=${adminToken()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 3600}`;
}

export function logoutCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// ---------- Meta's signed_request (deauthorize / data deletion) ----------

export function parseSignedRequest(signed) {
  const secret = (process.env.IG_APP_SECRET || '').trim();
  if (!secret || !signed || !signed.includes('.')) return null;
  const [sig, payload] = signed.split('.', 2);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!sameSecret(sig.replace(/=+$/, ''), expected)) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
}

// The public address of this app, e.g. https://zaza-auto-reply.vercel.app
export function baseUrl(request) {
  const u = new URL(request.url);
  const host = request.headers.get('x-forwarded-host') || u.host;
  const proto = request.headers.get('x-forwarded-proto') || u.protocol.replace(':', '');
  return `${proto}://${host}`;
}
