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
  PermissionsBitField,
} = require('discord.js');

const { config, validateConfig, postShopAllowed } = require('./config');
const PRODUCTS = require('./products');
const vito = require('./vito');
const ui = require('./ui');
const store = require('./store');
const { createWebhookServer } = require('./webhook');

const { COLORS } = ui;

// Guilds covers slash commands. The `!shop` PREFIX command additionally needs
// GuildMessages + the PRIVILEGED MessageContent intent — requested ONLY when the
// prefix is enabled, so a slash-only deployment (SHOP_POST_PREFIX_ENABLED=false)
// runs on non-privileged intents. MessageContent must be toggled on in the
// Discord Developer Portal or login fails; disabling the prefix avoids it.
const intents = [GatewayIntentBits.Guilds];
if (config.shopPostPrefixEnabled) {
  intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
}
const client = new Client({ intents });

// Log channel is resolved and cached PER GUILD (a global deployment can span many
// guilds — each order must log to its own guild's channel, never a shared one).
const logChannels = new Map(); // guildId -> resolved channel (or null if unresolvable)
const logChannelPromises = new Map(); // guildId -> in-flight resolution (collapses concurrent callers)
let httpServer = null; // the webhook HTTP server (captured for graceful shutdown)
let warnedScope = false; // throttles the "missing transactions:read" warning
let shuttingDown = false; // guards against re-entrant shutdown

const SHOP_COMMAND = new SlashCommandBuilder()
  .setName('shop')
  .setDescription('Open the Vito Store')
  .toJSON();

// Second, "post" variant of the store: sends it as a normal channel message
// (channel.send) instead of an interaction reply. Available as the `!shop` prefix
// and this slash command; both gated by SHOP_POST_ACCESS.
const SHOP_POST_COMMAND = new SlashCommandBuilder()
  .setName('shop-post')
  .setDescription('Post the Vito Store into this channel')
  .toJSON();

const hasAdmin = (perms) => Boolean(perms && perms.has(PermissionsBitField.Flags.Administrator));

// Shared user-facing strings (kept in one place so the prefix and slash paths
// can't drift apart).
const DENY_POST_MSG = 'You need the **Administrator** permission to post the store.';
const POST_FAIL_MSG =
  'Could not post the store here — do I have Send Messages / Attach Files permission?';
const unknownProductReply = () => ({ content: 'Unknown product.', flags: MessageFlags.Ephemeral });

// ---------------------------------------------------------------------------
// Logging — console + the dedicated log channel + the order's own timeline.
// ---------------------------------------------------------------------------
async function logFlow(order, message, color = COLORS.BRAND) {
  order.events.push({ at: Date.now(), message });
  console.log(`[order ${order.id}] ${message}`);
  const channel = order.guildId ? logChannels.get(order.guildId) : null;
  if (channel) {
    try {
      await channel.send({ embeds: [ui.logEmbed(order, message, color)] });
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

// Resolve+cache the log channel PER GUILD. Concurrent first-callers share one
// in-flight resolution so we never create two #vito-demo-log channels at once.
async function ensureLogChannel(guild) {
  if (!guild) return null;
  if (logChannels.has(guild.id)) return logChannels.get(guild.id);
  if (!logChannelPromises.has(guild.id)) {
    logChannelPromises.set(
      guild.id,
      resolveLogChannel(guild)
        .then((c) => {
          logChannels.set(guild.id, c);
          logChannelPromises.delete(guild.id);
          if (c) console.log(`[log] Using #${c.name} in "${guild.name}".`);
          return c;
        })
        .catch(() => {
          logChannelPromises.delete(guild.id);
          return null;
        }),
    );
  }
  return logChannelPromises.get(guild.id);
}

// ---------------------------------------------------------------------------
// Delivery — marks an order completed exactly once, then DMs + shows the key.
// ---------------------------------------------------------------------------
async function completeOrder(order, via, extra = {}) {
  // Deliver only from 'pending' or a locally-'expired' order (a late-but-genuine,
  // signature-verified payment). Never resurrect a definitively-negative order
  // (already completed, or buyer-failed/cancelled) on a duplicate/late event.
  if (order.status !== 'pending' && order.status !== 'expired') return;
  order.status = 'completed';
  order.completedAt = Date.now();
  order.deliveredVia = via;
  order.licenseKey = ui.newLicenseKey();
  // Persist delivery BEFORE announcing it, so a crash can't re-deliver. When we
  // know the settled tx, claim it too (one persist) so the poll can't re-attribute
  // that payment to another same-priced pending order.
  if (extra.transactionId) {
    order.transactionId = extra.transactionId;
    store.addConsumedTx(extra.transactionId);
  } else {
    store.persist();
  }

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
  const pending = store.pendingOrders();

  if (pending.length) {
    let txs;
    try {
      const r = await vito.fetchRecentTransactions(25);
      if (r.ok && r.json?.success) {
        txs = r.json.data?.transactions || [];
      } else if (r.status === 403 && !warnedScope) {
        warnedScope = true;
        console.warn(
          '[poll] The API key lacks the `transactions:read` scope — completion will rely on ' +
            'the webhook path (add the scope or configure a webhook tunnel).',
        );
      }
    } catch {
      /* API unreachable — the webhook path may still fire */
    }

    // Match completed transactions to pending orders by the order id we embed in
    // `reason` — the authoritative key. No amount/recency heuristic: it can match
    // an UNRELATED same-amount payment (two products can share a price).
    // completeOrder marks the order completed synchronously and claims the tx, so
    // a racing tick can't re-match it.
    for (const tx of txs || []) {
      if (tx.success !== true || store.hasConsumedTx(tx._id)) continue;
      const order = pending.find(
        (o) => o.status === 'pending' && tx.reason && tx.reason.includes(o.id),
      );
      if (!order) continue;
      await logFlow(order, '🔎 Matched a completed transaction via polling.', COLORS.OK);
      await completeOrder(order, 'transaction poll', { transactionId: tx._id });
    }
  }

  // Expire anything STILL pending past the grace window — AFTER matching, so a
  // payment that landed just before expiry is delivered, not expired out from
  // under the buyer. Reuse the captured list (some may now be completed).
  const now = Date.now();
  for (const o of pending) {
    if (o.status === 'pending' && now > o.expiresAt + 5000) {
      failOrder(o, 'expired', 'Payment request expired (no confirmation in time).');
    }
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
  try {
    return await interaction.editReply(ui.shopMessage());
  } catch (err) {
    // Most likely missing Attach Files for the banner — render without it so the
    // deferred reply doesn't hang on a permanent "thinking…".
    console.warn('[shop] render failed:', err.message);
    const { embeds, components } = ui.shopMessage();
    return interaction.editReply({ embeds, components }).catch(() => {});
  }
}

// Post the store as a normal channel message (send, not reply). Shared by the
// `!shop` prefix command and /shop-post.
async function postStoreToChannel(channel, guild) {
  ensureLogChannel(guild).catch(() => {});
  await channel.send(ui.shopMessage());
}

// /shop-post — ack fast (the banner upload can exceed the 3s interaction window),
// verify permission server-side, then send the store into the channel.
async function handleShopPost(interaction) {
  if (!interaction.guild) {
    return interaction.reply({ content: 'Run this in a server.', flags: MessageFlags.Ephemeral });
  }
  if (!postShopAllowed(config.shopPostAccess, hasAdmin(interaction.memberPermissions))) {
    return interaction.reply({ content: DENY_POST_MSG, flags: MessageFlags.Ephemeral });
  }
  await interaction.reply({ content: '📮 Posting the store…', flags: MessageFlags.Ephemeral });
  try {
    await postStoreToChannel(interaction.channel, interaction.guild);
    return interaction.editReply({ content: '✅ Store posted.' });
  } catch (err) {
    console.warn('[shop-post] send failed:', err.message);
    return interaction.editReply({ content: POST_FAIL_MSG });
  }
}

// `!shop` prefix command (message-based) — POSTS the store via channel.send.
// Needs the Message Content privileged intent to read message.content.
async function handleShopPrefix(message) {
  if (message.author.bot || !message.guild) return;
  const content = message.content.trim();
  const prefix = config.shopPostPrefix;
  if (content !== prefix && !content.startsWith(`${prefix} `)) return;

  if (!postShopAllowed(config.shopPostAccess, hasAdmin(message.member?.permissions))) {
    message.reply(DENY_POST_MSG).catch(() => {});
    return;
  }
  try {
    await postStoreToChannel(message.channel, message.guild);
  } catch (err) {
    console.warn('[shop-post] prefix send failed:', err.message);
    message.reply(POST_FAIL_MSG).catch(() => {});
  }
}

function handleSelect(interaction) {
  const product = PRODUCTS.find((p) => p.id === interaction.values[0]);
  if (!product) {
    return interaction.reply(unknownProductReply());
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
    return interaction.reply(unknownProductReply());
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
    // Network error / timeout: the confirmation MAY have been created before the
    // response was lost. KEEP the order pending so a webhook/poll can still deliver
    // if the buyer completes it (it expires on its own otherwise). Deleting it here
    // would orphan a real payment and let a re-click mint a second charge.
    await logFlow(
      order,
      `⚠️ Deduct request could not be confirmed (${err.message}); keeping the order open in case it went through.`,
      COLORS.WARN,
    );
    return interaction.editReply(
      ui.errorReply(
        `We couldn't confirm your request reached Vito (${err.message}). ` +
          'If you receive a payment DM, complete it; otherwise it expires shortly and you can try again.',
      ),
    );
  }

  if (!result.ok || !result.json?.success) {
    // A received response: only a 5xx is ambiguous (a confirmation may have been
    // created server-side) — keep those. Delete on a definitive rejection so the
    // buyer can retry cleanly.
    if (result.status < 500) store.deleteOrder(order.id);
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

  // The order may have been completed/failed during the deduct round-trip (fast
  // webhook/poll) — its reply already reflects that; don't clobber it with pending.
  if (order.status !== 'pending') return;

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
    if (interaction.isChatInputCommand() && interaction.commandName === 'shop-post') {
      return await handleShopPost(interaction);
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

// `!shop` prefix command — registered only when enabled (needs Message Content).
if (config.shopPostPrefixEnabled) {
  client.on(Events.MessageCreate, (message) => {
    handleShopPrefix(message).catch((err) => console.warn('[shop-post] prefix error:', err.message));
  });
}

// ---------------------------------------------------------------------------
// Command registration
//   - With VITO_GUILD_ID: register to that one guild (updates appear instantly).
//   - Without it: register globally (works in every server the bot joins, but
//     can take up to ~1 hour to propagate the first time).
// ---------------------------------------------------------------------------
async function registerCommands(readyClient) {
  const commands = [SHOP_COMMAND, SHOP_POST_COMMAND];
  if (config.guildId) {
    try {
      const guild = await readyClient.guilds.fetch(config.guildId);
      await guild.commands.set(commands);
      console.log(`  ▶  Commands:     /shop, /shop-post registered in guild ${config.guildId}`);
      await ensureLogChannel(guild);
    } catch (err) {
      console.error(
        `  ✖  Could not register commands in guild ${config.guildId} (${err.message}). ` +
          'Is the bot a member of that server?',
      );
    }
    return;
  }

  try {
    await readyClient.application.commands.set(commands);
    console.log('  ▶  Commands:     /shop, /shop-post registered globally (may take up to ~1h to appear)');
  } catch (err) {
    console.warn(`  ✖  Could not register commands globally: ${err.message}`);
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
  console.log(
    `  ▶  Post store:   ${config.shopPostPrefixEnabled ? `"${config.shopPostPrefix}" + ` : ''}` +
      `/shop-post (access: ${config.shopPostAccess})`,
  );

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
    if (/disallowed intents/i.test(err.message || '')) {
      console.error(
        '  → The `!shop` prefix command needs the "Message Content" privileged intent. ' +
          'Enable it: Discord Developer Portal → your App → Bot → Privileged Gateway Intents → Message Content.',
      );
    }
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
