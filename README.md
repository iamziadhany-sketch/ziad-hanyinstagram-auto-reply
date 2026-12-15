# ZAZA Auto Reply

Free ManyChat-style auto-replies for several Instagram accounts (yours and your
clients'). When someone comments or DMs a keyword, the account sends them a DM
with a link.

- **Admin panel:** `https://YOUR-APP.vercel.app/admin` (password = `ADMIN_PASSWORD`)
- Clients, keywords and messages are all managed there. No code to edit.

## Adding a client

1. In the admin panel, type the client's name and click **Create connection link**.
2. Send them the link. They open it, log in to Instagram and approve.
3. They appear in your list in **TEST** mode (nothing is sent).
4. Open them, add their keywords and messages, test with a comment, then switch to **LIVE**.

The app uses Meta's **Unified login**: clients pick their Instagram account in
Meta's business login, and the connection never expires. Until the app passes
App Review (with a verified business), only accounts in your own business
portfolio or people with a role on the app can connect.

## Settings in Vercel (Settings → Environment Variables)

| Name | What it is |
|---|---|
| `IG_APP_ID` | App ID (Meta dashboard → App settings → Basic) |
| `IG_APP_SECRET` | App secret (same page) |
| `IG_CONFIG_ID` | Configuration ID (Facebook Login for Business → Configurations) |
| `WEBHOOK_VERIFY_TOKEN` | any made-up password, also typed into Meta's webhook settings |
| `CRON_SECRET` | another made-up password, used in the cron-job.org address |
| `ADMIN_PASSWORD` | your admin panel password |

The database settings (`KV_...`) are added automatically by the Upstash connection.
After changing any setting: Deployments → ⋯ → Redeploy.

## Addresses for the Meta dashboard

The admin panel shows these with your real address:

- Webhook callback: `/api/webhook` (fields: comments, messages)
- Valid OAuth redirect URI (Facebook Login for Business → Settings): `/api/callback`
- Deauthorize callback: `/api/deauth`
- Data deletion request: `/api/delete-data`
- Privacy policy: `/privacy`

## Backup check

cron-job.org, every 1 minute: `https://YOUR-APP.vercel.app/api/poll?key=YOUR_CRON_SECRET`

## Limits

Each account gets about 200 Instagram calls per hour. A comment costs 1 call for
the DM plus 1 for the public "Sent 📩" reply (leave public replies empty to halve
that). Extra people wait in that account's queue and get their DM as budget frees
up. One busy account never slows down the others.

## Code

```
api/admin.js       admin panel          api/connect.js     client connection link
api/webhook.js     instant events       api/callback.js    finishes the connection
api/poll.js        backup check         api/deauth.js      app removed by an account
api/privacy.js     privacy policy       api/delete-data.js data deletion requests
lib/               shared code (engine, matching, budget, database)
```





