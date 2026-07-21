'use strict';

/**
 * Thin client over the Vito public API plus webhook-signature verification.
 *
 * Every endpoint, request/response shape, scope, and the signature scheme are
 * documented in `docs/VITO_API.md` — read that file to integrate the API into
 * your own bot. All calls authenticate with the project's API key; the
 * `Idempotency-Key` header makes POST /deduct safe to retry.
 *
 * Endpoints used here (base: VITO_API_BASE_URL, default https://api.vetox.io):
 *   GET  /public/vito/v1/auth/verify        — validate the API key (startup)
 *   POST /public/vito/v1/deduct             — create a payment request
 *   GET  /public/vito/v1/transactions       — recent transactions (poll fallback)
 */

const crypto = require('crypto');
const { config } = require('./config');

// Abort a request that hangs, so a slow/unreachable API never wedges the flow.
const REQUEST_TIMEOUT_MS = 15_000;

async function vitoFetch(routePath, { method = 'GET', body, idempotencyKey } = {}) {
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: 'application/json',
  };
  if (body) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${config.apiBaseUrl}${routePath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    const reason = err.name === 'AbortError' ? 'request timed out' : err.message;
    const e = new Error(
      `Cannot reach the Vito API at ${config.apiBaseUrl} (${reason}). Is it reachable?`,
    );
    e.unreachable = true;
    throw e;
  } finally {
    clearTimeout(timeout);
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body (e.g. an upstream error page) — leave json null */
  }
  return { status: res.status, ok: res.ok, json };
}

// Verifies the API key (bypasses TOS/membership gates) — used at startup.
function verifyApiKey() {
  return vitoFetch('/public/vito/v1/auth/verify');
}

// Creates a deduction confirmation. Passing `guildId` is what makes the API
// fire the payment-request DM from that guild's own bot (custom bot if a +CB
// tenant is active, otherwise the public Vetox bot). See docs/VITO_API.md for
// the full request body and response shape.
function createDeduction(body, idempotencyKey) {
  return vitoFetch('/public/vito/v1/deduct', {
    method: 'POST',
    body,
    idempotencyKey,
  });
}

// Recent project transactions — the zero-setup completion-detection fallback.
// Requires the `transactions:read` scope on the API key.
function fetchRecentTransactions(limit = 25) {
  return vitoFetch(`/public/vito/v1/transactions?limit=${limit}`);
}

// Normalise a signature timestamp (seconds or milliseconds) to epoch ms, or NaN.
function tsToMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n)) return NaN;
  return String(ts).trim().length >= 13 ? n : n * 1000;
}

/**
 * Verifies an inbound webhook signature.
 *   Header: `X-Vito-Signature: ts=<unix>;h1=<hex>[;h1=<hex>]`
 *   hmac   = HMAC_SHA256(signingSecret, `${ts}:${rawBody}`)
 *
 * Secret rotation emits MULTIPLE `h1` values during the grace window, so we
 * accept if ANY candidate matches. `rawBody` MUST be the exact bytes received
 * (never a re-serialised object) or the HMAC will not match. Comparison is
 * constant-time to avoid leaking the signature via timing.
 *
 * Replay protection: when `toleranceSec > 0`, a delivery whose `ts` is outside
 * ±toleranceSec of now is rejected even if the HMAC matches — so a captured,
 * validly-signed webhook can't be replayed later to re-drive an order's state.
 * The freshness check uses a numeric copy of `ts`; the HMAC is still computed
 * over the exact received `ts` string.
 */
function verifyWebhookSignature(secret, header, rawBody, toleranceSec = 0) {
  try {
    if (!secret || !header) return false;

    const pairs = header.split(';').map((part) => {
      const i = part.indexOf('=');
      return [part.slice(0, i).trim(), part.slice(i + 1).trim()];
    });

    const ts = pairs.find(([k]) => k === 'ts')?.[1];
    const candidates = pairs.filter(([k]) => k === 'h1').map(([, v]) => v);
    if (!ts || !candidates.length) return false;

    if (toleranceSec > 0) {
      const tsMs = tsToMs(ts);
      if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > toleranceSec * 1000) {
        return false; // stale or future-dated — treat as a replay
      }
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${ts}:${rawBody}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');

    return candidates.some((h1) => {
      if (!/^[0-9a-f]{64}$/i.test(h1)) return false;
      const got = Buffer.from(h1, 'hex');
      return got.length === expectedBuf.length && crypto.timingSafeEqual(got, expectedBuf);
    });
  } catch {
    return false;
  }
}

module.exports = {
  vitoFetch,
  verifyApiKey,
  createDeduction,
  fetchRecentTransactions,
  verifyWebhookSignature,
};
