/**
 * Vito Demo Bot — the reference implementation for integrating the Vetox Vito
 * public API into a Discord bot, demonstrating the purchase flow end-to-end and
 * entirely inside Discord.
 *
 * Flow:
 *   /shop → pick a product → Buy
 *     → POST /public/vito/v1/deduct (creates a payment request; the API triggers
 *       a DM from the guild's own bot: custom bot if a +CB tenant is active, else
 *       the public Vetox bot)
 *     → buyer confirms their PIN on vetox.io
 *     → API debits + fires a webhook / records the transaction
 *     → this bot delivers a (fake) license key (DM + store reply) and logs it.
 *
 * Completion is detected two ways, so the demo works with ZERO extra setup:
 *   1. Webhook  (instant, signature-verified) — when you point your project's
 *      callbackUrl at this server's /webhook/vito (see README + docs/VITO_API.md).
 *   2. Polling  /public/vito/v1/transactions every few seconds — an always-on
 *      safety net that needs the `transactions:read` scope.
 *
 * Only VITO_API_KEY + DISCORD_BOT_TOKEN are required; everything else is
 * defaulted or auto-provisioned. The storefront, products, and license keys are
 * illustrative — this demonstrates the payment flow, not a real store.
 */

'use strict';

const {
  Client,
  GatewayIntentBits,
  Events,
  SlashCommandBuilder,
  ChannelType,
  MessageFlags,
} = require('discord.js');

const { config, validateConfig } = require('./config');
const PRODUCTS = require('./products');
const vito = require('./vito');
const ui = require('./ui');
const store = require('./store');
const { createWebhookServer } = require('./webhook');

const { COLORS } = ui;

// Only the Guilds intent is needed — no privileged intents. The buyer DM is sent
// by the Vito API (from the server's bot), and we DM the key via the REST API.
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

let logChannel = null; // resolved lazily on the first guild interaction
let httpServer = null; // the webhook HTTP server (captured for graceful shutdown)
let warnedScope = false; // throttles the "missing transactions:read" warning
let shuttingDown = false; // guards against re-entrant shutdown

const SHOP_COMMAND = new SlashCommandBuilder()
  .setName('shop')
  .setDescription('Open the Vito Store')
  .toJSON();

// ---------------------------------------------------------------------------
// Logging — console + the dedicated log channel + the order's own timeline.
// ---------------------------------------------------------------------------
async function logFlow(order, message, color = COLORS.BRAND) {
  order.events.push({ at: Date.now(), message });
  console.log(`[order ${order.id}] ${message}`);
  if (logChannel) {
    try {
      await logChannel.send({ embeds: [ui.logEmbed(order, message, color)] });
    } catch {
      /* logging is best-effort — never let it break the purchase flow */
    }
  }
}

// ---------------------------------------------------------------------------
// Log-channel resolution.
// Order of preference: pinned LOG_CHANNEL_ID → existing channel by name →
// create one. Returns null if the bot lacks Manage Channels (console-only logs).
// ---------------------------------------------------------------------------
async function resolveLogChannel(guild) {
  if (config.logChannelId) {
    try {
      const c = await guild.channels.fetch(config.logChannelId);
      if (c && c.type === ChannelType.GuildText) return c;
    } catch {
      /* fall through to find/create */
    }
  }
  try {
    const all = await guild.channels.fetch();
    const existing = all.find(
      (c) => c && c.type === ChannelType.GuildText && c.name === config.logChannelName,
    );
    if (existing) return existing;
    return await guild.channels.create({
      name: config.logChannelName,
      type: ChannelType.GuildText,
      topic: 'Vito API demo — live purchase-flow log',
      reason: 'Vito demo bot log channel',
    });
  } catch {
    return null; // missing Manage Channels — fall back to console-only logging
  }
}

// Resolve+cache the log channel the first time we have a guild to work with.
async function ensureLogChannel(guild) {
  if (logChannel || !guild) return logChannel;
  logChannel = await resolveLogChannel(guild);
  if (logChannel) console.log(`[log] Using #${logChannel.name} in "${guild.name}".`);
  return logChannel;
}

// ---------------------------------------------------------------------------
// Delivery — marks an order completed exactly once, then DMs + shows the key.
// ---------------------------------------------------------------------------
async function completeOrder(order, via, extra = {}) {
  if (order.status === 'completed') return; // idempotent: webhook + poll may race
  order.status = 'completed';
  order.completedAt = Date.now();
  order.deliveredVia = via;
  order.licenseKey = ui.newLicenseKey();
  if (extra.transactionId) order.transactionId = extra.transactionId;
  store.persist(); // durably record delivery BEFORE we announce it, so a crash can't re-deliver

  await logFlow(
    order,
    `✅ Payment confirmed via ${via}. License key delivered: ${order.licenseKey}`,
    COLORS.OK,
  );

  try {
    const user = await client.users.fetch(order.buyerDiscordId);
    await user.send(ui.licenseDM(order));
    await logFlow(order, '📨 License key sent to the buyer via DM.', COLORS.OK);
  } catch (err) {
    await logFlow(
      order,
      `⚠️ Could not DM the buyer (${err.message}); the key is still shown in the store.`,
      COLORS.WARN,
    );
  }

  // Best-effort refresh of the buyer's own ephemeral reply (15-min token window).
  if (order.interaction) {
    try {
      await order.interaction.editReply(ui.deliveredReply(order));
    } catch {
      /* token expired — DM + log already delivered the key */
    }
  }
}

function failOrder(order, status, reason) {
  if (order.status !== 'pending') return;
  order.status = status;
  store.persist();
  logFlow(order, `❌ ${reason}`, COLORS.ERR).catch(() => {});
  if (order.interaction) {
    order.interaction.editReply(ui.failedReply(order, reason)).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Webhook event handler (the observable, signature-verified path).
// ---------------------------------------------------------------------------
function onWebhookEvent(eventType, data, verified) {
  const note = verified
    ? 'signature verified'
    : config.webhookSecret
      ? 'unverified'
      : 'no signing secret';
  console.log(
    `[webhook] 📩 ${eventType} (${note}) ref=${data.merchantRef} confirmation=${data.confirmationId}`,
  );

  const order = store.findByRefOrConfirmation(data.merchantRef, data.confirmationId);
  if (!order) return; // not one of ours (or already pruned)

  logFlow(
    order,
    `📩 Webhook received: ${eventType} (${note}).`,
    eventType === 'confirmation.completed' ? COLORS.OK : COLORS.WARN,
  ).catch(() => {});

  if (eventType === 'confirmation.completed') {
    completeOrder(order, `webhook (${note})`, { transactionId: data.transactionId }).catch(
      () => {},
    );
  } else if (eventType === 'confirmation.failed') {
    failOrder(order, 'failed', `Payment failed: ${data.failureReason || 'unknown'}.`);
  } else if (eventType === 'confirmation.cancelled') {
    failOrder(order, 'cancelled', 'Buyer cancelled the payment request.');
  } else if (eventType === 'confirmation.expired') {
    failOrder(order, 'expired', 'Payment request expired.');
  }
}

// ---------------------------------------------------------------------------
// Polling fallback — detect completion without a configured webhook tunnel.
// Matches a completed transaction to a pending order by unique reason (orderId)
// or, failing that, by (buyer + amount + recency).
// ---------------------------------------------------------------------------
async function pollPendingOrders() {
  const now = Date.now();
  for (const o of store.pendingOrders()) {
    if (now > o.expiresAt + 5000) {
      failOrder(o, 'expired', 'Payment request expired (no confirmation in time).');
    }
  }

  const pending = store.pendingOrders();
  if (!pending.length) return;

  let txs;
  try {
    const r = await vito.fetchRecentTransactions(25);
    if (!r.ok || !r.json?.success) {
      if (r.status === 403 && !warnedScope) {
        warnedScope = true;
        console.warn(
          '[poll] The API key lacks the `transactions:read` scope — completion will rely on ' +
            'the webhook path (add the scope or configure a webhook tunnel).',
        );
      }
      return;
    }
    txs = r.json.data?.transactions || [];
  } catch {
    return; // API unreachable — the webhook path may still fire
  }

  const txMs = (tx) => (typeof tx.date === 'number' ? tx.date : new Date(tx.date).getTime());

  // Iterate transactions and map each to at most one order. The order id we embed
  // in `reason` is authoritative; the (buyer + amount + recency) heuristic is only
  // a fallback and is used ONLY when it resolves to a single order — never guess
  // between two same-priced products for the same buyer.
  for (const tx of txs) {
    if (tx.success !== true || store.hasConsumedTx(tx._id)) continue;

    let order = pending.find((o) => o.status === 'pending' && tx.reason && tx.reason.includes(o.id));
    if (!order) {
      const candidates = pending.filter(
        (o) =>
          o.status === 'pending' &&
          String(tx.discordId) === o.buyerDiscordId &&
          Math.abs(Number(tx.amount)) === o.amount &&
          txMs(tx) >= o.createdAt - 15000,
      );
      if (candidates.length === 1) order = candidates[0];
    }
    if (!order) continue;

    // Claim the tx BEFORE delivering so a racing poll tick can't match it twice.
    store.addConsumedTx(tx._id);
    await logFlow(order, '🔎 Matched a completed transaction via polling.', COLORS.OK);
    await completeOrder(order, 'transaction poll', { transactionId: tx._id });
  }
}

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------
async function handleShop(interaction) {
  // The storefront attaches a banner file; uploading it can exceed Discord's 3s
  // initial-response deadline and throw 10062 (Unknown interaction). Defer first
  // (a fast, file-less ack), then edit with the payload using the longer token.
  await interaction.deferReply();
  // Make sure the log channel exists from the very first /shop in this guild.
  ensureLogChannel(interaction.guild).catch(() => {});
  return interaction.editReply(ui.shopMessage());
}

function handleSelect(interaction) {
  const product = PRODUCTS.find((p) => p.id === interaction.values[0]);
  if (!product) {
    return interaction.reply({ content: 'Unknown product.', flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({
    ...ui.productDetail(product),
    flags: MessageFlags.Ephemeral,
  });
}

async function handleBuy(interaction) {
  const productId = interaction.customId.slice('buy:'.length);
  const product = PRODUCTS.find((p) => p.id === productId);
  if (!product) {
    return interaction.reply({ content: 'Unknown product.', flags: MessageFlags.Ephemeral });
  }

  // Server-side availability gate — the picker already hides unavailable items,
  // but never trust a stale button click; re-check before charging anyone.
  if (!product.available) {
    return interaction.reply({
      ...ui.errorReply(`**${product.name}** is currently unavailable.`),
      flags: MessageFlags.Ephemeral,
    });
  }

  // The guild that originates the payment-request DM. Prefer an explicitly
  // configured guild; otherwise use the guild this interaction came from.
  const guildId = config.guildId || interaction.guildId;
  if (!guildId) {
    return interaction.reply({
      content: 'Please run **/shop** inside a server, not in a DM.',
      flags: MessageFlags.Ephemeral,
    });
  }

  // Ack the button immediately (3s limit), then do the network call.
  await interaction.deferUpdate();
  ensureLogChannel(interaction.guild).catch(() => {});

  const { order, duplicate } = store.createOrder({
    productId: product.id,
    productName: product.name,
    amount: product.price, // authoritative price from the server catalogue — never the client
    type: product.type,
    buyerDiscordId: interaction.user.id,
    interaction,
  });
  order.guildId = guildId;

  // Duplicate/concurrent Buy: reuse the in-flight order instead of opening a
  // second charge. The buyer just gets pointed back at the existing request.
  if (duplicate) {
    order.interaction = interaction; // freshest interaction token for delivery
    await logFlow(
      order,
      '↩️ Duplicate Buy ignored — an open request already exists for this product.',
      COLORS.WARN,
    );
    return interaction.editReply(ui.alreadyPendingReply(order, order.confirmUrl));
  }

  // Request body for POST /public/vito/v1/deduct — see docs/VITO_API.md.
  const body = {
    discordId: interaction.user.id,
    amount: product.price,
    guildId,
    reason: `Vito Store • ${product.name} • ${order.id}`,
    merchantRef: order.id, // echoed back on the webhook so we can match the order
    product: {
      type: product.type,
      name: product.name,
      description: product.description,
      imageUrl: product.imageUrl,
    },
    metadata: {
      orderId: order.id,
      productId: product.id,
      source: 'vito-demo-bot',
    },
  };

  let result;
  try {
    // The order id doubles as the idempotency key, so a retry can't double-charge.
    result = await vito.createDeduction(body, order.id);
  } catch (err) {
    store.deleteOrder(order.id);
    return interaction.editReply(ui.errorReply(err.message));
  }

  if (!result.ok || !result.json?.success) {
    store.deleteOrder(order.id);
    const err = result.json?.error;
    return interaction.editReply(
      ui.errorReply(
        err?.message || `The Vito API rejected the purchase (HTTP ${result.status}).`,
      ),
    );
  }

  const data = result.json.data;
  order.confirmationId = data.confirmationId || null;
  order.confirmUrl = data.confirmUrl || null;
  order.expiresAt = data.expiresAt || Date.now() + 10 * 60 * 1000;
  store.persist(); // persist confirmation details so a restart can still reconcile this order

  await logFlow(
    order,
    `🧾 Payment request created — ${ui.vito(order.amount)} for ${order.productName} ` +
      `(buyer ${interaction.user.tag}). A DM was dispatched by the server's bot.`,
    COLORS.BRAND,
  );

  return interaction.editReply(ui.pendingReply(order, order.confirmUrl));
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand() && interaction.commandName === 'shop') {
      return await handleShop(interaction);
    }
    if (interaction.isStringSelectMenu() && interaction.customId === 'shop_select') {
      return await handleSelect(interaction);
    }
    if (interaction.isButton() && interaction.customId.startsWith('buy:')) {
      return await handleBuy(interaction);
    }
  } catch (err) {
    console.error('[interaction] error:', err);
    try {
      if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: 'Something went wrong. Please try again.',
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch {
      /* ignore — nothing more we can do for this interaction */
    }
  }
});

// ---------------------------------------------------------------------------
// Command registration
//   - With VITO_GUILD_ID: register to that one guild (updates appear instantly).
//   - Without it: register globally (works in every server the bot joins, but
//     can take up to ~1 hour to propagate the first time).
// ---------------------------------------------------------------------------
async function registerCommands(readyClient) {
  if (config.guildId) {
    try {
      const guild = await readyClient.guilds.fetch(config.guildId);
      await guild.commands.set([SHOP_COMMAND]);
      console.log(`  ▶  Command:      /shop registered in guild ${config.guildId}`);
      await ensureLogChannel(guild);
    } catch (err) {
      console.error(
        `  ✖  Could not register /shop in guild ${config.guildId} (${err.message}). ` +
          'Is the bot a member of that server?',
      );
    }
    return;
  }

  try {
    await readyClient.application.commands.set([SHOP_COMMAND]);
    console.log('  ▶  Command:      /shop registered globally (may take up to ~1h to appear)');
  } catch (err) {
    console.warn(`  ✖  Could not register /shop globally: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
client.once(Events.ClientReady, async (readyClient) => {
  const webhookBase = config.publicWebhookUrl || `http://localhost:${config.port}`;
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════╗');
  console.log('  ║   Vito Demo Bot — Vito API end-to-end reference   ║');
  console.log('  ╚══════════════════════════════════════════════════╝');
  console.log('');
  console.log(`  ▶  Logged in:    ${readyClient.user.tag}`);
  console.log(`  ▶  Vito API:     ${config.apiBaseUrl}`);
  console.log(`  ▶  Guild:        ${config.guildId || 'all servers (global commands)'}`);
  console.log(`  ▶  Webhook URL:  ${webhookBase}/webhook/vito`);
  console.log(`  ▶  Products:     ${PRODUCTS.length} loaded`);

  await registerCommands(readyClient);

  try {
    const v = await vito.verifyApiKey();
    if (v.ok && v.json?.success) {
      console.log('  ▶  Vito API key: valid ✅');
    } else {
      console.warn(
        `  ✖  Vito API key check failed: ${v.json?.error?.message || `HTTP ${v.status}`}`,
      );
    }
  } catch (err) {
    console.warn(`  ✖  Vito API unreachable: ${err.message}`);
  }

  if (!config.webhookSecret) {
    console.warn(
      '  ⚠  VITO_WEBHOOK_KEY not set — inbound webhooks are NOT signature-verified. ' +
        'Set it in production if you use the webhook completion path.',
    );
  }

  console.log('');
  console.log('  Ready. Run /shop in your server to start a purchase.');
  console.log('');

  // Always-on polling safety net (no-op when nothing is pending).
  setInterval(() => {
    pollPendingOrders().catch((err) => console.warn('[poll] error:', err.message));
  }, 4000);

  // Periodic maintenance: prune aged terminal orders so the store file stays bounded.
  setInterval(() => {
    try {
      if (store.prune()) store.persist();
    } catch (err) {
      console.warn('[store] prune error:', err.message);
    }
  }, 10 * 60 * 1000);
});

// ---------------------------------------------------------------------------
// Boot + graceful shutdown
// ---------------------------------------------------------------------------
function main() {
  const missing = validateConfig();
  if (missing.length) {
    console.error(
      `Missing required config: ${missing.join(', ')}. Set them in .env (see .env.example).`,
    );
    process.exit(1);
  }

  const app = createWebhookServer(onWebhookEvent);
  httpServer = app.listen(config.port, () => {
    console.log(`[webhook] listening on http://localhost:${config.port}/webhook/vito`);
  });

  client.login(config.botToken).catch((err) => {
    console.error(`Failed to log in to Discord: ${err.message}`);
    shutdown('Discord login failed', 1);
  });
}

// Gracefully close the webhook server and Discord client, then exit. Tearing the
// handles down before exiting (instead of an abrupt process.exit) lets libuv
// clean up cleanly and avoids noisy shutdown crashes.
async function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[shutdown] ${reason} — closing down…`);
  try {
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  } catch {
    /* ignore */
  }
  try {
    // Only destroy a client that actually connected — destroying a
    // half-initialised client (e.g. after a failed login) can double-close
    // internal handles.
    if (client.isReady()) await client.destroy();
  } catch {
    /* ignore */
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown('SIGINT received'));
process.on('SIGTERM', () => shutdown('SIGTERM received'));
process.on('unhandledRejection', (err) => {
  // Log but keep running — a single rejected promise shouldn't take the bot down.
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  // An uncaught exception leaves the process in an undefined state: log it and
  // shut down cleanly so the process manager (systemd/pm2) restarts a fresh one.
  console.error('[uncaughtException]', err);
  shutdown('uncaught exception', 1);
});

main();
