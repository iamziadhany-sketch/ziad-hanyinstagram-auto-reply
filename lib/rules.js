import { readFileSync } from 'node:fs';

// ---------- loading rules.json ----------

let cached;

export function loadRules() {
  if (cached) return cached;
  let raw;
  try {
    raw = readFileSync(new URL('../rules.json', import.meta.url), 'utf8');
  } catch {
    raw = readFileSync(process.cwd() + '/rules.json', 'utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error('rules.json has a typo and could not be read (' + e.message + '). Paste it into jsonlint.com to find the mistake.');
  }
  const list = Array.isArray(parsed) ? parsed : parsed.rules;
  if (!Array.isArray(list)) throw new Error('rules.json must contain a "rules" list.');

  cached = list.map((r, i) => {
    const name = String(r.name || `rule ${i + 1}`);
    const keywords = (Array.isArray(r.keywords) ? r.keywords : [r.keywords])
      .filter((k) => typeof k === 'string' && normalize(k))
      .map((k) => ({ original: k, norm: normalize(k) }));
    if (!keywords.length) throw new Error(`rules.json: "${name}" has no keywords.`);
    if (!r.message || typeof r.message !== 'string') throw new Error(`rules.json: "${name}" has no message.`);
    return {
      name,
      keywords,
      match: r.match === 'exact' ? 'exact' : 'contains',
      comments: r.comments !== false,
      dms: r.dms !== false,
      posts: (Array.isArray(r.posts) ? r.posts : []).map(shortcode).filter(Boolean),
      message: r.message,
      button_title: typeof r.button_title === 'string' ? r.button_title.trim() : '',
      button_url: typeof r.button_url === 'string' ? r.button_url.trim() : '',
      follow_up: typeof r.follow_up === 'string' ? r.follow_up : '',
      success_replies: (Array.isArray(r.success_replies) ? r.success_replies : []).filter((s) => typeof s === 'string' && s.trim()),
      fallback_replies: (Array.isArray(r.fallback_replies) ? r.fallback_replies : []).filter((s) => typeof s === 'string' && s.trim()),
    };
  });
  return cached;
}

// ---------- text matching ----------

// Lowercase, strip accents/marks, @mentions, emojis and punctuation.
// Also evens out common Arabic spelling variants (أ/إ/آ→ا, ى→ي, ة→ه,
// tatweel, Arabic digits) so Arabic keywords match however people type them.
export function normalize(s) {
  return String(s ?? '')
    .replace(/@[\p{L}\p{N}._]+/gu, ' ')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ـ/g, '')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// "AI SEO" matches "aiseo" and the other way round: spaces don't matter,
// but the keyword still has to line up with whole words.
export function keywordMatches(textNorm, kwNorm, mode) {
  const tokens = textNorm.split(' ').filter(Boolean);
  const kw = kwNorm.replace(/ /g, '');
  if (!kw || !tokens.length) return false;
  if (mode === 'exact') return tokens.join('') === kw;
  for (let i = 0; i < tokens.length; i++) {
    let joined = '';
    for (let j = i; j < tokens.length; j++) {
      joined += tokens[j];
      if (joined === kw) return true;
      if (joined.length >= kw.length) break;
    }
  }
  return false;
}

// Post links come as /p/ABC/, /reel/ABC/ etc. The short code is what matters.
export function shortcode(url) {
  const m = String(url || '').match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

// channel: 'comments' or 'dms'. permalink: undefined if not known yet.
// Returns { rule, keyword } | { needPermalink: true } | {}
export function findRule(text, channel, permalink) {
  const norm = normalize(text);
  if (!norm) return {};
  for (const rule of loadRules()) {
    if (!rule[channel]) continue;
    const kw = rule.keywords.find((k) => keywordMatches(norm, k.norm, rule.match));
    if (!kw) continue;
    if (channel === 'comments' && rule.posts.length) {
      if (permalink === undefined) return { needPermalink: true };
      if (!rule.posts.includes(shortcode(permalink))) continue;
    }
    return { rule, keyword: kw.original };
  }
  return {};
}

// Quick check (no API calls) used to skip non-keyword comments straight away.
export function couldMatch(text, channel) {
  const norm = normalize(text);
  if (!norm) return false;
  return loadRules().some((r) => r[channel] && r.keywords.some((k) => keywordMatches(norm, k.norm, r.match)));
}

export function fill(template, vars) {
  return String(template || '')
    .replace(/\{username\}/g, vars.username || '')
    .replace(/\{keyword\}/g, vars.keyword || '');
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}
