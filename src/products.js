'use strict';

/**
 * Product catalogue loader.
 *
 * The catalogue is demo data, so it lives in `products.json` at the repo root —
 * edit that file to change the storefront WITHOUT touching any source code.
 * If the file is missing or invalid, a small built-in catalogue is used instead
 * so the bot always has something to sell.
 *
 * Each product:
 *   id          unique string, used as the select-menu value and button id
 *   name        shown in embeds
 *   description shown in embeds and sent to the Vito API as product.description
 *   price       integer amount in Vito (kept small so a test wallet can cover it)
 *   type        product type string sent to the Vito API (e.g. "digital_key")
 *   imageUrl    https:// only — the Vito API rejects non-https product images
 */

const fs = require('fs');
const path = require('path');

const CATALOGUE_PATH = path.join(__dirname, '..', 'products.json');

// Built-in fallback — keeps the demo runnable even with no products.json.
const FALLBACK_PRODUCTS = [
  {
    id: 'demo-key',
    name: 'Demo License Key',
    description: 'A sample digital license key for the Vito purchase demo.',
    price: 10,
    type: 'digital_key',
    imageUrl: 'https://picsum.photos/seed/vitodemo/400/240',
  },
];

function isValidProduct(p) {
  return (
    p &&
    typeof p.id === 'string' &&
    typeof p.name === 'string' &&
    typeof p.description === 'string' &&
    Number.isFinite(p.price) &&
    p.price > 0 &&
    typeof p.type === 'string' &&
    typeof p.imageUrl === 'string' &&
    p.imageUrl.startsWith('https://')
  );
}

function loadProducts() {
  let raw;
  try {
    raw = fs.readFileSync(CATALOGUE_PATH, 'utf8');
  } catch {
    console.warn(
      `[products] No products.json found at ${CATALOGUE_PATH} — using the built-in demo catalogue.`,
    );
    return FALLBACK_PRODUCTS;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(
      `[products] products.json is not valid JSON (${err.message}) — using the built-in demo catalogue.`,
    );
    return FALLBACK_PRODUCTS;
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    console.warn('[products] products.json must be a non-empty array — using the built-in demo catalogue.');
    return FALLBACK_PRODUCTS;
  }

  const valid = parsed.filter(isValidProduct);
  if (valid.length !== parsed.length) {
    console.warn(
      `[products] Skipped ${parsed.length - valid.length} invalid product(s) in products.json ` +
        '(each needs id, name, description, positive price, type, and an https imageUrl).',
    );
  }
  return valid.length ? valid : FALLBACK_PRODUCTS;
}

module.exports = loadProducts();
