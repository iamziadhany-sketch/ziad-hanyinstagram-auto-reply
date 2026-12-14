// Served at /privacy (see the rewrite in vercel.json).
import { html } from '../lib/http.js';

export async function GET() {
  return html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy Policy</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#222}h1{font-size:1.6em}h2{font-size:1.15em;margin-top:1.6em}</style>
</head><body>
<h1>Privacy Policy</h1>
<p>This app is an automatic reply tool used by the owner of one Instagram professional account. It sends a link by direct message to people who comment or message a keyword to that account.</p>

<h2>What we receive</h2>
<p>When you comment on one of the account's posts or send it a direct message, Instagram shares with this app: your Instagram username and account ID, the text of your comment or message, the post it was on, and when it was sent.</p>

<h2>How we use it</h2>
<p>Only to decide whether your comment or message contains a keyword and, if it does, to send you the requested link by direct message or reply to your comment. We do not sell, rent or share this information, and we do not use it for advertising.</p>

<h2>How long we keep it</h2>
<p>Message and comment IDs are kept for up to 30 days to avoid sending you the same message twice. A short activity log (the last 500 events, including usernames and comment text) is kept so the account owner can check the tool is working. Older entries are deleted automatically.</p>

<h2>Where it is stored</h2>
<p>On Vercel (hosting) and Upstash (database), which process data on our behalf.</p>

<h2>Deleting your data</h2>
<p>Send the account a direct message asking for your data to be deleted and it will be removed within 30 days. It is also removed automatically within 30 days in any case. You can also remove this app's access to your interactions at any time by blocking the account.</p>

<h2>Changes</h2>
<p>If this policy changes, the new version will be posted on this page.</p>
</body></html>`);
}
