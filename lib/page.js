import { esc, html } from './http.js';

const CSS = `
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#e5e5ea;--card:#f5f5f7;--accent:#5b3df5;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--muted:#9a9a9f;--line:#2c2c2e;--card:#1c1c1e;--accent:#8f7bff;--ok:#3fb950;--warn:#d29922;--bad:#f85149}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:22px 16px 60px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}h3{font-size:15px;margin:0 0 8px}
a{color:var(--accent)}
.muted{color:var(--muted);font-size:13px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
.card{background:var(--card);border-radius:12px;padding:12px 14px}
.card b{display:block;font-size:12px;color:var(--muted);font-weight:500}
.client{background:var(--card);border-radius:12px;padding:14px;display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.pill{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line)}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.alert{background:var(--card);border-left:4px solid var(--warn);padding:9px 12px;margin:8px 0;border-radius:6px}
.alert.good{border-left-color:var(--ok)}.alert.bad{border-left-color:var(--bad)}
button,.btn{font:inherit;font-size:14px;border:1px solid var(--line);background:var(--bg);color:var(--fg);border-radius:8px;padding:7px 12px;cursor:pointer;text-decoration:none;display:inline-block}
button.primary,.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.danger{color:var(--bad)}
input[type=text],input[type=password],input[type=url],textarea,select{font:inherit;font-size:14px;width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
textarea{min-height:70px;resize:vertical}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 4px}
.rule{border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}
@media (max-width:640px){.grid2{grid-template-columns:1fr}}
.checks{display:flex;gap:16px;flex-wrap:wrap;margin-top:10px}.checks label{display:flex;gap:6px;align-items:center;margin:0;color:var(--fg)}
.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;min-width:760px;font-size:13.5px}
th,td{text-align:left;vertical-align:top;padding:7px 8px;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--muted);font-weight:600}
.nowrap{white-space:nowrap}
code,.code{font-family:ui-monospace,Menlo,monospace;font-size:12.5px;background:var(--card);padding:2px 6px;border-radius:6px;word-break:break-all}
form.inline{display:inline}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
`;

export function page(title, body, status = 200) {
  return html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>${body}</main>
<script>
document.querySelectorAll('time[data-t]').forEach(function(t){var d=new Date(t.dataset.t);if(!isNaN(d))t.textContent=d.toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});});
document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){navigator.clipboard.writeText(b.dataset.copy).then(function(){b.textContent='Copied ✓'});});});
document.querySelectorAll('form[data-confirm]').forEach(function(f){f.addEventListener('submit',function(e){if(!window.confirm(f.dataset.confirm))e.preventDefault();});});
</script></body></html>`, status);
}

export const when = (ms) => {
  const n = Number(ms);
  if (!n) return '—';
  const iso = new Date(n).toISOString();
  return `<time data-t="${iso}">${iso.slice(0, 16).replace('T', ' ')} UTC</time>`;
};

export function redirect(location, headers = {}) {
  return new Response(null, { status: 303, headers: { location, ...headers } });
}
