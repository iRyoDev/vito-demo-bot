'use strict';

/**
 * All Discord presentation lives here: the storefront message, the per-product
 * detail card, the pending / delivered / failed / error replies, the buyer's
 * license-key DM, and the compact embeds posted to the log channel.
 *
 * Keeping the UI in one module means the flow logic in index.js stays focused on
 * the Vito integration rather than on building embeds.
 */

const crypto = require('crypto');
const {
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const PRODUCTS = require('./products');

const COLORS = {
  BRAND: 0x5865f2,
  OK: 0x57f287,
  WARN: 0xfee75c,
  ERR: 0xed4245,
};

const vito = (n) => `${Number(n).toLocaleString('en-US')} Vito`;

// Generates a fake, illustrative license key. Real fulfilment would issue a key
// from your own system here, after the webhook/poll confirms the payment.
function newLicenseKey() {
  const group = () => crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 5);
  return `VITO-${group()}-${group()}-${group()}-${group()}`;
}

// The persistent storefront message (embed + product picker).
function shopMessage() {
  const embed = new EmbedBuilder()
    .setColor(COLORS.BRAND)
    .setTitle('🛒 Vito Demo Store')
    .setDescription(
      'A reference demo of the **Vito API** purchase flow. Buy a (fake) digital ' +
        'license key with your Vito balance — confirm with your PIN on vetox.io and ' +
        'your key is delivered right here.\n\nPick a product below to begin.',
    )
    .addFields(
      PRODUCTS.map((p) => ({
        name: `${p.name} — ${vito(p.price)}`,
        value: p.description,
      })),
    )
    .setFooter({ text: 'Vito API • end-to-end purchase demo' });

  const menu = new StringSelectMenuBuilder()
    .setCustomId('shop_select')
    .setPlaceholder('Choose a product to buy…')
    .addOptions(
      PRODUCTS.map((p) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(p.name)
          .setDescription(vito(p.price))
          .setValue(p.id),
      ),
    );

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(menu)],
  };
}

// The (ephemeral) product detail with the Buy button.
function productDetail(product) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.BRAND)
    .setTitle(product.name)
    .setDescription(product.description)
    .setThumbnail(product.imageUrl)
    .addFields(
      { name: 'Price', value: vito(product.price), inline: true },
      { name: 'Type', value: product.type, inline: true },
    )
    .setFooter({ text: 'You’ll confirm payment with your PIN on vetox.io' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`buy:${product.id}`)
      .setStyle(ButtonStyle.Success)
      .setLabel(`Buy for ${product.price} Vito`)
      .setEmoji('🪙'),
  );

  return { embeds: [embed], components: [row] };
}

// Shown after /deduct succeeds — links to the secure PIN page.
function pendingReply(order, confirmUrl) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.WARN)
    .setTitle('⏳ Payment requested')
    .setDescription(
      `A payment request for **${order.productName}** (${vito(order.amount)}) was created.\n\n` +
        '📩 The server’s bot just **DMed you** a secure confirmation link. You can also ' +
        'use the button below — sign in and enter your **PIN** to complete the purchase.\n\n' +
        'Your license key will be delivered here automatically once payment is confirmed.',
    )
    .setFooter({ text: `Order ${order.id}` });

  const components = [];
  // Never render a broken button — only attach the link when the API returned a URL.
  if (confirmUrl) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setURL(confirmUrl)
          .setLabel('Complete Payment')
          .setEmoji('🔐'),
      ),
    );
  }
  return { embeds: [embed], components };
}

function deliveredReply(order) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.OK)
    .setTitle('✅ Purchase complete!')
    .setDescription(
      `Your purchase of **${order.productName}** is confirmed. Here is your license key:`,
    )
    .addFields(
      { name: 'License key', value: `\`\`\`\n${order.licenseKey}\n\`\`\`` },
      { name: 'Amount', value: vito(order.amount), inline: true },
      { name: 'Delivered via', value: order.deliveredVia || '—', inline: true },
    )
    .setFooter({ text: `Order ${order.id}` });
  return { embeds: [embed], components: [] };
}

function licenseDM(order) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.OK)
    .setTitle('🎉 Your Vito Demo Store purchase')
    .setDescription(
      `Thanks for your purchase of **${order.productName}**! Your license key is below.`,
    )
    .addFields(
      { name: 'License key', value: `\`\`\`\n${order.licenseKey}\n\`\`\`` },
      { name: 'Amount', value: vito(order.amount), inline: true },
    )
    .setFooter({ text: 'Vito API demo • this key is not real' });
  return { embeds: [embed] };
}

function failedReply(order, reason) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.ERR)
    .setTitle('Payment not completed')
    .setDescription(
      `Your payment request for **${order.productName}** did not complete.\n\n**Reason:** ${reason}`,
    )
    .setFooter({ text: `Order ${order.id}` });
  return { embeds: [embed], components: [] };
}

function errorReply(message) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.ERR)
    .setTitle('Could not start the purchase')
    .setDescription(message);
  return { embeds: [embed], components: [] };
}

// Compact embed posted to the dedicated log channel for each flow event.
function logEmbed(order, message, color = COLORS.BRAND) {
  return new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: `Order ${order.id}` })
    .setDescription(message)
    .addFields(
      { name: 'Product', value: order.productName, inline: true },
      { name: 'Amount', value: vito(order.amount), inline: true },
      { name: 'Buyer', value: `<@${order.buyerDiscordId}>`, inline: true },
      { name: 'Status', value: order.status, inline: true },
    )
    .setTimestamp();
}

module.exports = {
  COLORS,
  vito,
  newLicenseKey,
  shopMessage,
  productDetail,
  pendingReply,
  deliveredReply,
  licenseDM,
  failedReply,
  errorReply,
  logEmbed,
};
