// Keyword rules. Each client has its own list, edited in the admin panel.

// Cleans up a list of rules typed into the admin panel, or explains what's wrong.
export function cleanRules(list) {
  if (!Array.isArray(list)) throw new Error('Rules must be a list.');
  return list.map((r, i) => {
    const name = String(r.name || '').trim() || `Rule ${i + 1}`;
    const keywords = (Array.isArray(r.keywords) ? r.keywords : String(r.keywords || '').split(','))
      .map((k) => String(k).trim())
      .filter((k) => normalize(k));
    if (!keywords.length) throw new Error(`"${name}" needs at least one keyword.`);
    const message = String(r.message || '').trim();
    if (!message) throw new Error(`"${name}" needs a message.`);
    const lines = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((s) => String(s).trim()).filter(Boolean);
    const button_url = String(r.button_url || '').trim();
    if (button_url && !/^https?:\/\//i.test(button_url)) throw new Error(`"${name}": the button link must start with https://`);
    return {
      name,
      keywords,
      match: r.match === 'exact' ? 'exact' : 'contains',
      comments: r.comments !== false && r.comments !== 'false',
      dms: r.dms !== false && r.dms !== 'false',
      posts: lines(r.posts),
      message,
      button_title: String(r.button_title || '').trim().slice(0, 20),
      button_url,
      follow_up: String(r.follow_up || '').trim(),
      success_replies: lines(r.success_replies),
      fallback_replies: lines(r.fallback_replies),
    };
  });
}

export const EXAMPLE_RULE = {
  name: 'Free guide',
  keywords: ['GUIDE', 'دليل'],
  match: 'contains',
  comments: true,
  dms: true,
  posts: [],
  message: "Hey {username}! Here's the free guide you asked for 👇",
  button_title: 'Get the guide',
  button_url: 'https://example.com/guide',
  follow_up: "Give us a follow whilst you're at it 😉",
  success_replies: ['Sent 📩', 'Check your DMs 📩', 'Just sent it, @{username} 🙌'],
  fallback_replies: ['@{username} I couldn\'t DM you, send me "{keyword}" in a DM and I\'ll send it over 📩'],
};

// ---------- text matching ----------

// Lowercase, strip accents/marks, @mentions, emojis and punctuation.
// Also evens out Arabic spelling variants (أ/إ/آ→ا, ى→ي, ة→ه, tatweel,
// Arabic digits) so Arabic keywords match however people type them.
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

// "AI SEO" matches "aiseo" and the other way round; whole words only.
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

export function shortcode(url) {
  const m = String(url || '').match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

// Returns { rule, keyword } | { needPermalink: true } | {}
export function findRule(rules, text, channel, permalink) {
  const norm = normalize(text);
  if (!norm) return {};
  for (const rule of rules || []) {
    if (!rule[channel]) continue;
    const kw = rule.keywords.find((k) => keywordMatches(norm, normalize(k), rule.match));
    if (!kw) continue;
    const posts = (rule.posts || []).map(shortcode).filter(Boolean);
    if (channel === 'comments' && posts.length) {
      if (permalink === undefined) return { needPermalink: true };
      if (!posts.includes(shortcode(permalink))) continue;
    }
    return { rule, keyword: kw };
  }
  return {};
}

export function couldMatch(rules, text, channel) {
  const norm = normalize(text);
  if (!norm) return false;
  return (rules || []).some((r) => r[channel] && r.keywords.some((k) => keywordMatches(norm, normalize(k), r.match)));
}

export function fill(template, vars) {
  return String(template || '')
    .replace(/\{username\}/g, vars.username || '')
    .replace(/\{keyword\}/g, vars.keyword || '');
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}
