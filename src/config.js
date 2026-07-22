'use strict';

/**
 * Configuration loader.
 *
 * Every setting comes from the environment (see `.env.example`). Nothing here
 * needs editing to run the bot — copy `.env.example` to `.env`, fill in the two
 * required values, and you're ready.
 *
 *   Required:    VITO_API_KEY, DISCORD_BOT_TOKEN
 *   Recommended: VITO_GUILD_ID, VITO_WEBHOOK_KEY
 *   Optional:    VITO_API_BASE_URL, PORT, PUBLIC_WEBHOOK_URL, LOG_CHANNEL_ID,
 *                VITO_DATA_FILE, VITO_WEBHOOK_TOLERANCE_SEC,
 *                SHOP_POST_ACCESS, SHOP_POST_PREFIX
 */

const path = require('path');
require('dotenv').config();

// The public Vito API. Override VITO_API_BASE_URL only if you run your own stack.
const DEFAULT_API_BASE_URL = 'https://api.vetox.io';
const DEFAULT_PORT = 4000;
const DEFAULT_LOG_CHANNEL_NAME = 'vito-demo-log';
// Persisted order store (survives restarts). Lives under data/ by default,
// which is gitignored — it holds live order state, not source.
const DEFAULT_DATA_FILE = path.join(__dirname, '..', 'data', 'store.json');
// Reject a signed webhook whose timestamp is older/newer than this many seconds
// (replay protection). 0 disables the freshness check.
const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

const clean = (v) => (v == null ? '' : String(v).trim());
const stripTrailingSlash = (v) => clean(v).replace(/\/+$/, '');
const positiveIntOr = (v, fallback) => {
  // A present-but-blank value must fall back, not become 0 (Number('') === 0),
  // which would silently disable e.g. the webhook replay window.
  if (v == null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};
const parseBool = (v, fallback) => {
  const s = clean(v).toLowerCase();
  if (s === '') return fallback;
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
};

// Access control for posting the store (the `!shop` prefix and the /shop-post slash command).
const SHOP_ACCESS_VALUES = ['ADMINISTRATOR_ONLY', 'EVERYONE'];
function parseShopAccess(raw) {
  const v = clean(raw).toUpperCase();
  if (!v) return 'ADMINISTRATOR_ONLY'; // secure default: least privilege
  if (SHOP_ACCESS_VALUES.includes(v)) return v;
  console.warn(
    `[config] SHOP_POST_ACCESS="${raw}" is invalid — expected ${SHOP_ACCESS_VALUES.join(' or ')}. ` +
      'Falling back to ADMINISTRATOR_ONLY.',
  );
  return 'ADMINISTRATOR_ONLY';
}

// Whether a member may post the store, given the access mode and whether the
// member holds the Administrator permission. Pure — unit-tested.
function postShopAllowed(access, isAdmin) {
  return access === 'EVERYONE' || isAdmin === true;
}

const config = {
  // --- Required -----------------------------------------------------------
  apiKey: clean(process.env.VITO_API_KEY),
  botToken: clean(process.env.DISCORD_BOT_TOKEN),

  // --- Recommended --------------------------------------------------------
  // Server (guild) ID. When set, /shop registers instantly in that one guild
  // and it becomes the default originating guild for the payment-request DM.
  // When empty, /shop registers globally and the bot uses each interaction's
  // own guild instead — so the bot still runs with just the two required vars.
  guildId: clean(process.env.VITO_GUILD_ID),
  // Webhook signing secret (starts with `whsec_`). Enables HMAC verification
  // of inbound webhooks. Strongly recommended whenever a webhook is configured.
  webhookSecret: clean(process.env.VITO_WEBHOOK_KEY),

  // --- Optional -----------------------------------------------------------
  apiBaseUrl: stripTrailingSlash(process.env.VITO_API_BASE_URL) || DEFAULT_API_BASE_URL,
  port: Number(process.env.PORT) || DEFAULT_PORT,
  // Public HTTPS URL of this receiver (e.g. your tunnel) — display only.
  publicWebhookUrl: stripTrailingSlash(process.env.PUBLIC_WEBHOOK_URL),
  // Pin the log channel by ID; otherwise the bot finds/creates one by name.
  logChannelId: clean(process.env.LOG_CHANNEL_ID),
  logChannelName: DEFAULT_LOG_CHANNEL_NAME,
  // Where the durable order store is written (JSON, atomic writes).
  dataFile: clean(process.env.VITO_DATA_FILE) || DEFAULT_DATA_FILE,
  // Webhook replay window, in seconds (0 disables the freshness check).
  webhookToleranceSec: positiveIntOr(
    process.env.VITO_WEBHOOK_TOLERANCE_SEC,
    DEFAULT_WEBHOOK_TOLERANCE_SEC,
  ),
  // Posting the store via channel.send() — the `!shop` prefix (needs the Message
  // Content privileged intent) and the /shop-post slash command. Trigger word +
  // who's allowed to post.
  shopPostPrefix: clean(process.env.SHOP_POST_PREFIX) || '!shop',
  shopPostAccess: parseShopAccess(process.env.SHOP_POST_ACCESS), // ADMINISTRATOR_ONLY | EVERYONE
  // When false, the `!shop` prefix is disabled and the privileged Message Content
  // intent is NOT requested — so the bot runs on non-privileged intents (slash only).
  shopPostPrefixEnabled: parseBool(process.env.SHOP_POST_PREFIX_ENABLED, true),
};

/**
 * Returns the names of any missing REQUIRED env vars (empty array = good to go).
 * Only the API key and bot token are mandatory; everything else is defaulted.
 */
function validateConfig() {
  const missing = [];
  if (!config.apiKey) missing.push('VITO_API_KEY');
  if (!config.botToken) missing.push('DISCORD_BOT_TOKEN');
  return missing;
}

module.exports = { config, validateConfig, postShopAllowed, SHOP_ACCESS_VALUES };
