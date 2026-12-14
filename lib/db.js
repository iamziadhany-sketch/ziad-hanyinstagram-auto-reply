import { Redis } from '@upstash/redis';
import { LOG_CAP } from './config.js';

let client;

// The Upstash database connected from Vercel's Storage tab.
export function db() {
  if (client) return client;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error('No database connected. In Vercel open Storage, connect Upstash Redis to this project, then redeploy.');
  }
  client = new Redis({ url, token, automaticDeserialization: false });
  return client;
}

// Every key that belongs to one client starts with cl:<client id>:
export const ck = (cid, name) => `cl:${cid}:${name}`;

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

// Activity log. cid = a client id, or null for the system log.
export async function logEvent(cid, e) {
  const key = cid ? ck(cid, 'log') : 'syslog';
  const entry = { t: new Date().toISOString(), ...e };
  if (entry.text && entry.text.length > 300) entry.text = entry.text.slice(0, 300) + '…';
  try {
    await db().pipeline().lpush(key, JSON.stringify(entry)).ltrim(key, 0, LOG_CAP - 1).exec();
  } catch (err) {
    console.error('could not write log:', err.message);
  }
}

export async function warnOnce(cid, key, seconds, e) {
  const first = await db().set((cid ? ck(cid, 'warn:') : 'warn:') + key, '1', { nx: true, ex: seconds });
  if (first === 'OK') await logEvent(cid, { kind: 'system', ...e });
}
