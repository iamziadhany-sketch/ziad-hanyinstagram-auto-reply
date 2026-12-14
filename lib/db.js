import { Redis } from '@upstash/redis';
import { LOG_CAP } from './config.js';

let client;

// The Upstash database you connect from Vercel's Storage tab.
export function db() {
  if (client) return client;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error('No database connected. In Vercel open Storage, connect Upstash Redis to this project, then redeploy.');
  }
  // Plain strings in, plain strings out: we do our own JSON.
  client = new Redis({ url, token, automaticDeserialization: false });
  return client;
}

// HGETALL comes back as [field, value, field, value...]; turn it into an object.
export function toObj(x) {
  if (!x) return {};
  if (!Array.isArray(x)) return x;
  const o = {};
  for (let i = 0; i < x.length; i += 2) o[x[i]] = x[i + 1];
  return o;
}

export function safeJson(s, fallback = null) {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

// The activity log you see on /api/log (newest first, capped).
export async function logEvent(e) {
  const entry = { t: new Date().toISOString(), ...e };
  if (entry.text && entry.text.length > 300) entry.text = entry.text.slice(0, 300) + '…';
  try {
    await db().pipeline().lpush('log', JSON.stringify(entry)).ltrim('log', 0, LOG_CAP - 1).exec();
  } catch (err) {
    console.error('could not write log:', err.message);
  }
}

// Log a system warning at most once per `seconds`, so a repeating problem
// doesn't flood the log.
export async function warnOnce(key, seconds, e) {
  const first = await db().set('warn:' + key, '1', { nx: true, ex: seconds });
  if (first === 'OK') await logEvent({ kind: 'system', ...e });
}
