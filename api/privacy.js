// Served at /privacy (see the rewrite in vercel.json).
import { page } from '../lib/page.js';

export async function GET() {
  return page('Privacy Policy', `
<h1>Privacy Policy</h1>
<p>ZAZA Auto Reply is an automatic reply tool operated by ZAZA — Creative &amp; Copy for Instagram professional accounts that have connected to it. It sends a link by direct message to people who comment or send a message with a keyword to those accounts.</p>

<h2>What we receive</h2>
<p><b>From connected accounts:</b> the Instagram account ID and username, and an access token that lets the tool read comments and messages and send replies on that account. We never see the account's password.</p>
<p><b>From people who interact with a connected account:</b> when you comment on its posts or send it a direct message, Instagram shares your username and account ID, the text of your comment or message, the post it was on, and when it was sent.</p>

<h2>How we use it</h2>
<p>Only to check whether a comment or message contains a keyword and, if it does, to send the requested link by direct message or reply to the comment. We do not sell, rent or share this information, and we do not use it for advertising.</p>

<h2>How long we keep it</h2>
<p>Comment and message IDs are kept for up to 30 days to avoid sending the same message twice. A short activity log (the latest 300 events per account, including usernames and comment text) is kept so the account owner can check the tool works. Older entries are deleted automatically.</p>

<h2>Where it is stored</h2>
<p>On Vercel (hosting) and Upstash (database), which process data on our behalf.</p>

<h2>Deleting your data</h2>
<p>Connected accounts can disconnect at any time by removing the app in Instagram (Settings → Website permissions → Apps and websites); their data is then deleted. Anyone can ask for their data to be deleted by messaging the account they interacted with; it is removed within 30 days, and in any case automatically within 30 days.</p>

<h2>Changes</h2>
<p>If this policy changes, the new version will be posted on this page.</p>`);
}
