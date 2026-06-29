'use strict';

const crypto = require('crypto');

/**
 * In-memory order store.
 *
 * This is a demo, so orders live in memory and are cleared when the bot
 * restarts. A real integration would persist orders (and the transaction IDs it
 * has already fulfilled) in a database so deliveries survive restarts and can't
 * be replayed. The shape below is intentionally small and easy to port.
 */
const orders = new Map(); // orderId -> order
const consumedTxIds = new Set(); // transaction ids already matched to an order

function createOrder({ productId, productName, amount, type, buyerDiscordId, interaction }) {
  const id = `ord_${crypto.randomBytes(8).toString('hex')}`;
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
  return order;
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

module.exports = {
  orders,
  consumedTxIds,
  createOrder,
  findByRefOrConfirmation,
  pendingOrders,
};
