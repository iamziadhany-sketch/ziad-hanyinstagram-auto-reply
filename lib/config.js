// Settings you might want to tweak. Clients, their keywords and messages
// live in the database and are edited from the admin panel (/admin).

// Instagram API with Unified Login (Meta's login for new apps). The client
// logs in through Meta's business login dialog using the configuration in
// IG_CONFIG_ID; calls then go to graph.facebook.com with the Instagram
// account's ID. The connection never expires.
export const API_VERSION = 'v25.0';
export const GRAPH_BASE = process.env.IG_API_BASE || 'https://graph.facebook.com';
export const AUTHORIZE_URL = process.env.IG_AUTHORIZE_URL || `https://www.facebook.com/${API_VERSION}/dialog/oauth`;

// Meta gives an app roughly 200 calls per hour for every connected account.
// Each client is budgeted separately against that number.
export const HOURLY_CALL_BUDGET = 200;
export const SEND_STOP_PERCENT = 90;  // stop sending replies at this usage
export const FETCH_STOP_PERCENT = 80; // stop backup-check reads earlier, so sends keep room

// cron-job.org calls /api/poll every minute. Each call answers anything
// waiting in the queues (cheap), but only looks through each client's
// Instagram for missed comments/DMs every 10 minutes (the webhook does the
// real work; this is the safety net).
export const FULL_CHECK_EVERY_MS = 10 * 60 * 1000;
// The backup check only looks at this many of the newest posts (comments on
// older posts still arrive through the webhook).
export const MAX_POSTS_CHECKED = 50;
export const TOKEN_REFRESH_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

// Instagram's own windows
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // comment -> DM
export const DM_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;          // DM -> DM

// Safety
export const MAX_TEMP_ATTEMPTS = 3;
export const COMMENT_COOLDOWN_S = 24 * 60 * 60;
export const DM_COOLDOWN_S = 10 * 60;
export const HANDLED_TTL_S = 30 * 24 * 60 * 60;
export const LOG_CAP = 300;
export const INVITE_TTL_S = 7 * 24 * 60 * 60;
