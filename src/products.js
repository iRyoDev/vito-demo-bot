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
 *   name        shown in embeds (may contain Discord custom-emoji markup)
 *   description shown in embeds and sent to the Vito API as product.description
 *   price       integer amount in Vito (kept small so a test wallet can cover it)
 *   type        product type string sent to the Vito API (e.g. "digital_key")
 *   category    grouping label for the storefront (optional; default "Other")
 *   available   whether the product can be purchased (optional; default true)
 *   imageUrl    https:// only — the Vito API rejects non-https product images
 *
 * `price` is the ONLY source of truth for what a buyer is charged — it is read
 * here, server-side, and never accepted from the client. The buy flow looks a
 * product up by id and charges `product.price`; the client never sends a price.
 */

const fs = require('fs');
const path = require('path');

const CATALOGUE_PATH = path.join(__dirname, '..', 'products.json');
const DEFAULT_CATEGORY = 'Other';

// Built-in fallback — keeps the demo runnable even with no products.json.
const FALLBACK_PRODUCTS = [
  {
    id: 'demo-key',
    name: 'Demo License Key',
    description: 'A sample digital license key for the Vito purchase demo.',
    price: 10,
    type: 'digital_key',
    category: 'Apps & Software',
    available: true,
    imageUrl: 'https://picsum.photos/seed/vitodemo/400/240',
  },
];

// Structural validation of the REQUIRED fields. `category` and `available` are
// optional and defaulted in `normalize`, so they are not gated here.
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
    p.imageUrl.startsWith('https://') &&
    // If present, the optional fields must be the right type — a malformed
    // `available: "yes"` should be caught, not silently coerced to truthy.
    (p.category === undefined || typeof p.category === 'string') &&
    (p.available === undefined || typeof p.available === 'boolean')
  );
}

// Fills in defaults for the optional fields so the rest of the codebase can rely
// on `category` and `available` always being present and correctly typed.
function normalize(p) {
  const category = typeof p.category === 'string' && p.category.trim() ? p.category.trim() : DEFAULT_CATEGORY;
  return { ...p, category, available: p.available !== false };
}

function loadProducts() {
  let raw;
  try {
    raw = fs.readFileSync(CATALOGUE_PATH, 'utf8');
  } catch {
    console.warn(
      `[products] No products.json found at ${CATALOGUE_PATH} — using the built-in demo catalogue.`,
    );
    return FALLBACK_PRODUCTS.map(normalize);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(
      `[products] products.json is not valid JSON (${err.message}) — using the built-in demo catalogue.`,
    );
    return FALLBACK_PRODUCTS.map(normalize);
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    console.warn('[products] products.json must be a non-empty array — using the built-in demo catalogue.');
    return FALLBACK_PRODUCTS.map(normalize);
  }

  const valid = parsed.filter(isValidProduct);
  if (valid.length !== parsed.length) {
    console.warn(
      `[products] Skipped ${parsed.length - valid.length} invalid product(s) in products.json ` +
        '(each needs id, name, description, positive price, type, and an https imageUrl; ' +
        'category must be a string and available a boolean when present).',
    );
  }

  const ids = new Set();
  const unique = [];
  for (const p of valid) {
    // A duplicate id would make `find(p => p.id === …)` ambiguous and let a buy
    // button resolve to the wrong product — drop the later collision loudly.
    if (ids.has(p.id)) {
      console.warn(`[products] Duplicate product id "${p.id}" — keeping the first, skipping the rest.`);
      continue;
    }
    ids.add(p.id);
    unique.push(normalize(p));
  }

  return unique.length ? unique : FALLBACK_PRODUCTS.map(normalize);
}

module.exports = loadProducts();
// Exposed for unit tests; the default export stays the loaded catalogue array.
module.exports.isValidProduct = isValidProduct;
module.exports.normalize = normalize;
module.exports.loadProducts = loadProducts;
