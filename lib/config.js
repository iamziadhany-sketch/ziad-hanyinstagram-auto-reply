// Settings you might want to tweak. Everything else lives in rules.json
// (what to reply) or in Vercel's Environment Variables (secrets).

// Instagram API with Instagram Login
export const GRAPH_BASE = process.env.IG_API_BASE || 'https://graph.instagram.com';
export const API_VERSION = 'v23.0';

// Meta gives a personal app roughly 200 API calls per hour in total.
export const HOURLY_CALL_BUDGET = 200;
export const SEND_STOP_PERCENT = 90;  // stop sending replies at this usage
export const FETCH_STOP_PERCENT = 80; // stop backup-check reads earlier, so sends keep some room

// The backup check: cron-job.org calls /api/poll every minute. Each call
// answers anything waiting in the queue (free when the queue is empty), but
// only looks through Instagram for missed comments/DMs every 5 minutes.
export const FULL_CHECK_EVERY_MS = 5 * 60 * 1000;
export const TOKEN_REFRESH_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

// Instagram's own windows
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // comment -> DM
export const DM_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;          // DM -> DM

// Safety
export const MAX_TEMP_ATTEMPTS = 3;
export const COMMENT_COOLDOWN_S = 24 * 60 * 60;
export const DM_COOLDOWN_S = 10 * 60;
export const HANDLED_TTL_S = 30 * 24 * 60 * 60;
export const LOG_CAP = 500;

export const isDryRun = () => /^(1|true|yes|on)$/i.test(String(process.env.DRY_RUN || '').trim());
