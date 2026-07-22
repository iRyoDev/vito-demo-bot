'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { config } = require('./config');

/**
 * Durable, file-backed order store.
 *
 * Orders and the set of already-fulfilled transaction ids are persisted to a
 * JSON file (config.dataFile) with atomic writes, so deliveries survive a
 * restart and a transaction can't be fulfilled twice across restarts. This is a
 * single-instance store — it is NOT a substitute for a real database if you run
 * multiple bot instances; use Mongo/Postgres and its unique constraints there.
 *
 * Everything is kept small and JSON-serialisable. The one field that is NOT
 * persisted is `order.interaction` (the Discord interaction token): it is not
 * serialisable and expires after ~15 minutes anyway, so after a restart we
 * simply fall back to DM + log delivery for in-flight orders.
 */

const DATA_FILE = config.dataFile;
// Terminal orders older than this are pruned so the file can't grow forever.
const ORDER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Upper bound on remembered transaction ids (most-recent-wins).
const MAX_CONSUMED_TX = 5000;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired']);

const orders = new Map(); // orderId -> order
const consumedTxIds = new Set(); // transaction ids already matched to an order

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

// `interaction` holds a non-serialisable Discord token — strip it on the way out.
function serializeOrder({ interaction, ...rest }) {
  return rest;
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file); // atomic on POSIX; replaces existing on modern Windows
  } catch {
    // Last-resort fallback for filesystems where rename-over-existing fails.
    fs.writeFileSync(file, data);
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

// Persist the whole store. Best-effort: a disk hiccup logs a warning but never
// throws back into the purchase flow (an undelivered warning beats a crash).
function persist() {
  try {
    const snapshot = {
      version: 1,
      orders: [...orders.values()].map(serializeOrder),
      consumedTxIds: [...consumedTxIds],
    };
    atomicWrite(DATA_FILE, JSON.stringify(snapshot));
  } catch (err) {
    console.warn(`[store] Failed to persist to ${DATA_FILE}: ${err.message}`);
  }
}

// Drop terminal orders past the retention window and cap the consumed-tx set.
// Returns true if anything was removed (so the caller can persist).
function prune(now = Date.now()) {
  let changed = false;
  for (const [id, o] of orders) {
    if (TERMINAL.has(o.status)) {
      const ref = o.completedAt || o.createdAt || 0;
      if (now - ref > ORDER_RETENTION_MS) {
        orders.delete(id);
        changed = true;
      }
    }
  }
  while (consumedTxIds.size > MAX_CONSUMED_TX) {
    // Sets iterate in insertion order — evict the oldest ids first.
    const oldest = consumedTxIds.values().next().value;
    consumedTxIds.delete(oldest);
    changed = true;
  }
  return changed;
}

function load() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch {
    return; // no file yet — a fresh store is correct
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Don't clobber a corrupt file blindly — keep a copy for forensics.
    console.warn(`[store] ${DATA_FILE} is corrupt (${err.message}); starting empty and backing it up.`);
    try {
      fs.renameSync(DATA_FILE, `${DATA_FILE}.corrupt`);
    } catch {
      /* ignore */
    }
    return;
  }
  for (const o of parsed.orders || []) {
    if (o && typeof o.id === 'string') {
      orders.set(o.id, { ...o, interaction: null }); // token can't be restored
    }
  }
  for (const id of parsed.consumedTxIds || []) consumedTxIds.add(id);
  if (prune()) persist();
  console.log(`[store] Loaded ${orders.size} order(s) from ${DATA_FILE}.`);
}

// ---------------------------------------------------------------------------
// Order lifecycle
// ---------------------------------------------------------------------------

function openOrderFor(buyerDiscordId, productId) {
  for (const o of orders.values()) {
    if (o.status === 'pending' && o.buyerDiscordId === buyerDiscordId && o.productId === productId) {
      return o;
    }
  }
  return null;
}

/**
 * Create an order — or return the buyer's existing in-flight one.
 *
 * Duplicate/concurrent-buy protection: there is intentionally NO `await` between
 * the open-order lookup and the insert, so on Node's single event-loop thread
 * two rapid Buy clicks can't both pass the check. The second click gets back the
 * first order with `duplicate: true`, and the caller skips a second /deduct
 * (which would otherwise create a second charge).
 */
function createOrder({ productId, productName, amount, type, buyerDiscordId, interaction }) {
  const existing = openOrderFor(buyerDiscordId, productId);
  if (existing) return { order: existing, duplicate: true };

  const id = `ord_${crypto.randomBytes(8).toString('hex')}`;
  // Note: an order snapshots productName/amount/type (all read at delivery/log
  // time) but NOT category — category is presentation only and lives solely in
  // products.json, so the order ledger can never carry a stale category.
  const order = {
    id,
    productId,
    productName,
    amount,
    type,
    buyerDiscordId,
    status: 'pending', // pending | completed | failed | cancelled | expired
    confirmationId: null,
    confirmUrl: null,
    expiresAt: Date.now() + 10 * 60 * 1000,
    createdAt: Date.now(),
    completedAt: null,
    deliveredVia: null,
    transactionId: null,
    licenseKey: null,
    guildId: null, // guild the purchase happened in (for log-channel resolution)
    interaction: interaction || null, // the buy-button interaction (15-min token)
    events: [],
  };
  orders.set(id, order);
  persist();
  return { order, duplicate: false };
}

function getOrder(id) {
  return orders.get(id) || null;
}

// Webhooks carry merchantRef (== our orderId); fall back to the confirmation token.
function findByRefOrConfirmation(merchantRef, confirmationId) {
  if (merchantRef && orders.has(merchantRef)) return orders.get(merchantRef);
  if (confirmationId) {
    return [...orders.values()].find((o) => o.confirmationId === confirmationId) || null;
  }
  return null;
}

function pendingOrders() {
  return [...orders.values()].filter((o) => o.status === 'pending');
}

function deleteOrder(id) {
  if (orders.delete(id)) persist();
}

function hasConsumedTx(txId) {
  return consumedTxIds.has(txId);
}

function addConsumedTx(txId) {
  consumedTxIds.add(txId);
  if (consumedTxIds.size > MAX_CONSUMED_TX) prune();
  persist();
}

load();

module.exports = {
  // Public API — every mutation persists. Runtime code uses only these.
  createOrder,
  findByRefOrConfirmation,
  pendingOrders,
  deleteOrder,
  hasConsumedTx,
  addConsumedTx,
  persist,
  prune,
  // Test-only hooks. The raw `orders`/`consumedTxIds` collections BYPASS
  // persistence — never mutate them from runtime code; go through the API above.
  orders,
  consumedTxIds,
  getOrder,
  _load: load,
};
