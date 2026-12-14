import { timingSafeEqual } from 'node:crypto';

export function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

// For /api/poll and /api/log: ?key= must equal CRON_SECRET.
export function checkKey(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return new Response('CRON_SECRET is not set in Vercel.', { status: 500 });
  const key = new URL(request.url).searchParams.get('key');
  if (!sameSecret(key, secret)) return new Response('Wrong or missing key.', { status: 401 });
  return null;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function html(body, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
