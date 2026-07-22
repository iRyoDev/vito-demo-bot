# Vito API Integration Reference

This document describes every Vito API endpoint, webhook, scope, and Discord
permission used by this bot. It is written so you can reproduce the integration
in your own application. The behaviour described here matches exactly what the
code in [`src/vito.js`](../src/vito.js), [`src/webhook.js`](../src/webhook.js),
and [`src/index.js`](../src/index.js) does.

> Field lists below cover the fields this client **relies on**. The API may
> return additional fields; treat responses as forward-compatible.

---

## 1. Base URL & versioning

| | |
| --- | --- |
| **Base URL** | `https://api.vetox.io` (override with `VITO_API_BASE_URL`) |
| **API prefix** | `/public/vito/v1` |
| **Transport** | HTTPS, JSON request/response bodies |

All paths in this document are relative to the base URL.

---

## 2. Authentication

Every request authenticates with your project's API key via a bearer token:

```
Authorization: Bearer <VITO_API_KEY>
Accept: application/json
```

- Keys are prefixed `vito_live_…` (production) or `vito_test_…` (test).
- Treat the key like a password. Keep it in `.env` (gitignored) — never commit it
  and never expose it client-side.

### Response envelope

Successful responses use a consistent envelope:

```json
{ "success": true, "data": { /* endpoint-specific */ } }
```

Errors use:

```json
{ "success": false, "error": { "message": "Human-readable reason" } }
```

This client surfaces `error.message` directly to the buyer when a purchase is
rejected, so the reason is always visible in Discord.

---

## 3. API key scopes & account requirements

Configure these on the project key in the Vetox dashboard.

| Capability | Scope | Used by | Required? |
| --- | --- | --- | --- |
| Validate the key | _(none)_ | startup health check | Always |
| Create a payment request | `deduct:create` | the Buy button | **Required** |
| Read recent transactions | `transactions:read` | polling fallback | Recommended* |

\* Without `transactions:read`, completion detection relies entirely on the
webhook path. The bot logs a one-time warning if the scope is missing.

**Account prerequisites for `POST /deduct`** (enforced by the API, surfaced as a
clear `error.message`):

- The project's **Terms of Service** are accepted.
- The key owner holds an **active Vetox Membership (Silver or higher)**.
- The buyer has **enough Vito** to cover the amount.

---

## 4. Endpoints

### 4.1 `GET /public/vito/v1/auth/verify`

Validates the API key. Used once at startup; bypasses the TOS/membership gates so
you can confirm the key works before taking a payment.

**Request**

```http
GET /public/vito/v1/auth/verify
Authorization: Bearer <VITO_API_KEY>
```

**Response** — `200 OK`

```json
{ "success": true, "data": { /* key/project info */ } }
```

A non-2xx status or `success: false` means the key is invalid or lacks access.

---

### 4.2 `POST /public/vito/v1/deduct`

Creates a **payment request** (a "confirmation"). No Vito moves yet — the buyer
must approve it with their PIN on vetox.io. Passing `guildId` is what makes the
API DM the buyer **from that server's own bot** (the custom bot if a +CB tenant
is active, otherwise the public Vetox bot).

**Request**

```http
POST /public/vito/v1/deduct
Authorization: Bearer <VITO_API_KEY>
Content-Type: application/json
Idempotency-Key: <unique-per-attempt>      # safe retries; this bot uses the order id
```

**Request body**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `discordId` | string | ✅ | The buyer's Discord user ID. |
| `amount` | number | ✅ | Amount in Vito to charge. |
| `guildId` | string | ✅ | Originating server ID — selects which bot sends the DM. |
| `reason` | string | ➖ | Human-readable note; appears on the transaction. Include a unique token (this bot embeds the order id) to make polling reconciliation reliable. |
| `merchantRef` | string | ➖ | Your own reference. **Echoed back on the webhook**, so use it to match the order. This bot sets it to the order id. |
| `product` | object | ➖ | Product shown to the buyer: `{ type, name, description, imageUrl }`. `imageUrl` **must be `https://`**. |
| `metadata` | object | ➖ | Arbitrary key/values stored with the request. |

**Response** — `200 OK`

```json
{
  "success": true,
  "data": {
    "confirmationId": "conf_…",
    "confirmUrl": "https://vetox.io/confirm/…",
    "expiresAt": 1719600600000
  }
}
```

| Field | Description |
| --- | --- |
| `confirmationId` | Server-side id of the payment request. Also usable to match webhooks. |
| `confirmUrl` | Secure URL where the buyer signs in and enters their PIN. Render this as a link button. |
| `expiresAt` | Epoch ms after which the request expires (defaults to ~10 min if absent). |

**Errors** — non-2xx or `success: false`, with `error.message` explaining why
(missing scope, TOS not accepted, inactive membership, insufficient balance,
invalid product image, etc.). This bot shows that message to the buyer.

> **Idempotency:** send a stable `Idempotency-Key` per purchase attempt so a
> network retry cannot create a second charge. This bot reuses the order id.

---

### 4.3 `GET /public/vito/v1/transactions`

Returns recent project transactions. Used as the **zero-setup completion
fallback**: the bot polls this every few seconds and matches a completed
transaction to a pending order. Requires the `transactions:read` scope.

**Request**

```http
GET /public/vito/v1/transactions?limit=25
Authorization: Bearer <VITO_API_KEY>
```

| Query | Description |
| --- | --- |
| `limit` | Max transactions to return (this bot requests 25). |

**Response** — `200 OK`

```json
{
  "success": true,
  "data": {
    "transactions": [
      {
        "_id": "txn_…",
        "discordId": "123456789012345678",
        "amount": 25,
        "success": true,
        "reason": "Vito Demo Bot • … • ord_…",
        "date": 1719600600000
      }
    ]
  }
}
```

| Field | Used for |
| --- | --- |
| `_id` | De-duplication — the bot remembers ids it has already fulfilled. |
| `discordId` | Matching the transaction to the buyer. |
| `amount` | Heuristic match (absolute value vs the order amount). |
| `success` | Only `true` transactions are treated as completed. |
| `reason` | Primary match — contains the order id embedded at `/deduct` time. |
| `date` | Recency check (epoch ms or ISO string both handled). |

A `403` here means the key lacks `transactions:read`.

---

## 5. Webhooks

Webhooks are the **instant, signature-verified** completion path. Configure them
to avoid relying on polling.

### 5.1 Configure

In the Vetox dashboard, set your project's **callback URL** to:

```
https://<your-public-host>/webhook/vito
```

Callback URLs **must be `https://`**. For local development, expose the bot with
a tunnel (e.g. `ngrok http 4000` or `cloudflared tunnel --url http://localhost:4000`)
and use the tunnel's HTTPS URL.

### 5.2 Delivery format

The API sends an HTTP `POST` to your callback URL:

```http
POST /webhook/vito
Content-Type: application/json
X-Vito-Event-Type: confirmation.completed
X-Vito-Signature: ts=<unix>;h1=<hex>[;h1=<hex>]

{ "eventType": "confirmation.completed", "data": { … } }
```

The event type is available both in the `X-Vito-Event-Type` header and the body
`eventType` field.

### 5.3 Event types

| Event | Meaning | This bot's reaction |
| --- | --- | --- |
| `confirmation.completed` | Buyer confirmed; Vito debited & settled. | Deliver the license key. |
| `confirmation.failed` | Payment failed. | Mark the order failed (`data.failureReason`). |
| `confirmation.cancelled` | Buyer cancelled. | Mark the order cancelled. |
| `confirmation.expired` | Request expired unconfirmed. | Mark the order expired. |

### 5.4 `data` payload fields

| Field | Present on | Description |
| --- | --- | --- |
| `merchantRef` | all | The `merchantRef` you sent to `/deduct` (the order id). Primary key for matching. |
| `confirmationId` | all | The confirmation id from the `/deduct` response. Fallback for matching. |
| `transactionId` | completed | The settled transaction id. |
| `failureReason` | failed | Why the payment failed. |

### 5.5 Signature verification (required for trust)

Every delivery is signed. **Verify the signature before acting on it**, and
always compute the HMAC over the **raw received bytes** — re-serialising the
parsed JSON changes whitespace/key order and breaks the check.

```
X-Vito-Signature:  ts=<unix-timestamp>;h1=<hex-hmac>[;h1=<hex-hmac>]

expected = HMAC_SHA256( signingSecret, `${ts}:${rawBody}` )   // hex
valid    = any  h1 === expected                               // constant-time compare
```

Steps (see `verifyWebhookSignature` in [`src/vito.js`](../src/vito.js)):

1. Parse `ts` and **all** `h1` values from the header.
2. Reject if `ts` is outside the replay window (this bot: `VITO_WEBHOOK_TOLERANCE_SEC`,
   default 300s; `0` disables). This stops a captured, validly-signed delivery from
   being replayed later to re-drive an order's state.
3. Compute `HMAC_SHA256(secret, ts + ":" + rawBody)` as hex.
4. Accept if **any** `h1` matches, using a constant-time comparison
   (`crypto.timingSafeEqual`).

> **Why multiple `h1`?** During a webhook-secret rotation the API signs with both
> the old and new secrets for a grace window, emitting several `h1` values. Accept
> if any matches so you stay valid across rotations.

> **Replay window & clocks:** the freshness check compares `ts` against the receiver's
> clock, so keep the host clock reasonably accurate (NTP). The check accepts `ts` in
> seconds or milliseconds and is computed over a numeric copy — the HMAC still uses the
> exact `ts` string as received.

The signing secret is `VITO_WEBHOOK_KEY` (`whsec_…`). **If it is unset, inbound
webhooks are ignored** — acked with `200` but not acted on, since an unverifiable
delivery could otherwise forge a `confirmation.completed` and hand out a key for
free. Set it to enable the webhook completion path; the polling fallback still
delivers meanwhile.

### 5.6 Responding

Acknowledge quickly with a `2xx` (this bot returns `{ "ok": true }`). A bad
signature returns `401`. Do all slow work asynchronously after acking so the API
marks the delivery successful and does not retry unnecessarily.

---

## 6. Discord requirements

| Requirement | Value | Why |
| --- | --- | --- |
| OAuth2 scopes (invite) | `bot`, `applications.commands` | Join servers and register `/shop`. |
| Bot permission | **Send Messages** | Post the storefront and replies. |
| Bot permission | **Attach Files** | Attach the `/shop` banner image. |
| Bot permission | **Manage Channels** _(optional)_ | Auto-create the `#vito-demo-log` channel. Without it, logs go to the console only. |
| Gateway intents | **Guilds** (+ **Guild Messages** & **Message Content** only if the `!shop` prefix is enabled) | The core flow needs no privileged intent; the prefix command needs the privileged **Message Content** intent. Set `SHOP_POST_PREFIX_ENABLED=false` to disable the prefix and run on non-privileged intents (slash `/shop-post` still works). |
| DM deliverability | buyer shares a server with the bot(s) | So the payment-request and license DMs can be delivered. The `confirmUrl` works regardless. |

---

## 7. Where each integration point lives

| Integration point | File · function |
| --- | --- |
| Authenticated fetch + timeout | `src/vito.js` · `vitoFetch` |
| Key validation | `src/vito.js` · `verifyApiKey` → `GET /auth/verify` |
| Create payment request | `src/vito.js` · `createDeduction` → `POST /deduct` |
| Poll transactions | `src/vito.js` · `fetchRecentTransactions` → `GET /transactions` |
| Verify webhook signature | `src/vito.js` · `verifyWebhookSignature` |
| Receive webhooks | `src/webhook.js` · `POST /webhook/vito` |
| Build the `/deduct` body | `src/index.js` · `handleBuy` |
| React to webhook events | `src/index.js` · `onWebhookEvent` |
| Reconcile via polling | `src/index.js` · `pollPendingOrders` |
