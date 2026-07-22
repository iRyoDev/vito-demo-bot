# Production Deployment & Operations Guide

This guide takes the bot from a clone to a running, self-restarting production
service, and covers day-to-day operations: updating, changing products, backups,
recovery, and troubleshooting. It is written for a **single personal-use
instance** — one bot, one host. (For multiple instances you would move the order
store into a shared database; see [Scaling](#scaling-beyond-one-instance).)

- [What runs where](#what-runs-where)
- [Prerequisites](#prerequisites)
- [Environment & configuration](#environment--configuration)
- [Install](#install)
- [Run it under a process manager](#run-it-under-a-process-manager)
- [Exposing the webhook (optional)](#exposing-the-webhook-optional)
- [Verify the deployment](#verify-the-deployment)
- [Updating the bot](#updating-the-bot)
- [Managing products](#managing-products)
- [Digital-key delivery & fulfilment](#digital-key-delivery--fulfilment)
- [Backups & recovery](#backups--recovery)
- [Logs & monitoring](#logs--monitoring)
- [Troubleshooting](#troubleshooting)
- [Scaling beyond one instance](#scaling-beyond-one-instance)

---

## What runs where

A single Node process does two things:

1. **Discord client** — logs in, registers `/shop`, handles the buy flow.
2. **HTTP server** (`PORT`, default `4000`) — receives Vito webhooks at
   `POST /webhook/vito` and serves a health check at `GET /`.

State lives in one file: **`data/store.json`** (the order ledger). That's the only
thing you need to back up. Everything else is code or configuration.

---

## Prerequisites

- **Node.js 18+** (uses built-in `fetch`/`AbortController`). Check: `node -v`.
- A **host that stays on** — a small VPS, a home server, or a Raspberry Pi. The
  bot must run continuously to detect payment completion and deliver keys.
- A **Discord bot** (token) invited to your server with the `bot` +
  `applications.commands` scopes and **Send Messages** permission.
- A **Vito API key** (`vito_live_…`) with the `deduct:create` scope (and ideally
  `transactions:read`). See [`VITO_API.md`](VITO_API.md#3-api-key-scopes--account-requirements).

---

## Environment & configuration

All configuration is environment-based. Copy the template and fill it in:

```bash
cp .env.example .env
```

**Production checklist:**

| Variable | Set it? | Why |
| --- | --- | --- |
| `VITO_API_KEY` | **Required** | Your Vito project key. |
| `DISCORD_BOT_TOKEN` | **Required** | The bot that hosts the store. |
| `VITO_GUILD_ID` | **Recommended** | Instant `/shop` registration + the originating guild for the payment DM. Without it, `/shop` registers globally (can take ~1h to appear). |
| `VITO_WEBHOOK_KEY` | **Recommended** | Enables HMAC verification of webhooks. The bot warns at startup if it's unset. |
| `VITO_DATA_FILE` | Optional | Move the order store off the repo dir (e.g. `/var/lib/vito-store/store.json`) so it survives redeploys. |
| `VITO_WEBHOOK_TOLERANCE_SEC` | Optional | Webhook replay window (default 300s). Keep the host clock synced (NTP). |
| `PORT` | Optional | Webhook port (default 4000). |
| `PUBLIC_WEBHOOK_URL` | Optional | Display-only; your public HTTPS webhook URL. |
| `LOG_CHANNEL_ID` | Optional | Pin the log channel by ID instead of auto-creating one. |
| `SHOP_POST_ACCESS` | Optional | Who may post the store (`!shop` / `/shop-post`): `ADMINISTRATOR_ONLY` (default) or `EVERYONE`. |
| `SHOP_POST_PREFIX` | Optional | Trigger word for the text post command (default `!shop`). |
| `SHOP_POST_PREFIX_ENABLED` | Optional | `false` disables the `!shop` prefix and the privileged intent (slash-only). Default `true`. |

> **Privileged intent:** the `!shop` prefix command needs the **Message Content**
> intent enabled in the Discord Developer Portal (App → Bot → Privileged Gateway
> Intents). Without it the bot fails to log in — it prints a hint pointing here.
> Prefer no privileged intent? Set `SHOP_POST_PREFIX_ENABLED=false` to disable the
> prefix and run slash-only (`/shop-post` needs no extra intent).

> **Webhook secret:** with no `VITO_WEBHOOK_KEY`, inbound webhooks are ignored
> (secure default) and completion relies on polling. Set the secret to enable the
> webhook path.

> **Never commit `.env`.** It's gitignored. Keep a copy of your secrets in a
> password manager, not in the repo.

---

## Install

Use `npm ci` for a reproducible install from the committed `package-lock.json`,
and skip dev deps (there are none, but it's the production-correct flag):

```bash
npm ci --omit=dev
npm test            # optional but recommended — runs the suite (no secrets needed)
```

---

## Run it under a process manager

Do **not** run `npm start` in a bare terminal in production — it dies when the
session ends and won't restart after a crash. Use a process manager so the bot
restarts automatically (the code exits cleanly on an uncaught error precisely so
the manager can restart a fresh process).

### Option A — pm2 (cross-platform, easiest; works on Windows/Linux/macOS)

```bash
npm i -g pm2
pm2 start src/index.js --name vito-store --time
pm2 save                 # persist the process list
pm2 startup              # print the command to run on boot (follow its instructions)
```

Everyday commands:

```bash
pm2 logs vito-store      # tail logs
pm2 restart vito-store   # after changing products.json or .env
pm2 stop vito-store
pm2 status
```

### Option B — systemd (Linux, no extra dependency)

Create `/etc/systemd/system/vito-store.service`:

```ini
[Unit]
Description=Vito Store Discord bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=vito
WorkingDirectory=/opt/vito-store
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
# .env in WorkingDirectory is loaded by the app itself (dotenv).

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now vito-store
sudo journalctl -u vito-store -f      # follow logs
sudo systemctl restart vito-store     # after config/product changes
```

---

## Exposing the webhook (optional)

The bot works **without** a public webhook — it falls back to polling
`GET /transactions` (needs the `transactions:read` scope). The webhook path is
faster and signature-verified; set it up if you want instant delivery.

1. Give the bot a public **HTTPS** URL for its `PORT`. Pick one:
   - **Cloudflare Tunnel** (free, no open ports): `cloudflared tunnel --url http://localhost:4000`
   - **nginx reverse proxy** with a TLS cert (Let's Encrypt) proxying `/webhook/vito` → `localhost:4000`.
   - **ngrok**: `ngrok http 4000` (fine for testing; URL changes on restart unless reserved).
2. In the Vetox dashboard, set your project **callback URL** to
   `https://<your-host>/webhook/vito` (must be `https://`).
3. Set `VITO_WEBHOOK_KEY` (`whsec_…`) so deliveries are HMAC-verified, and
   `PUBLIC_WEBHOOK_URL` for a correct startup banner.
4. Keep the server clock accurate (NTP) — deliveries outside
   `VITO_WEBHOOK_TOLERANCE_SEC` are rejected as replays.

---

## Verify the deployment

On start you should see the banner and:

```
▶  Command:      /shop registered in guild …
▶  Vito API key: valid ✅
[webhook] listening on http://localhost:4000/webhook/vito
Ready. Run /shop in your server to start a purchase.
```

Then, in Discord:

1. Run **`/shop`** — the storefront renders with the banner and category tiles.
2. Pick a product → **Buy** — you should get a payment-request DM and a
   "Payment requested" reply with a **Complete Payment** button.
3. Confirm with your PIN on vetox.io → the key is delivered (DM + store reply)
   and every step is logged to `#vito-demo-log` and the console.

Health check (for uptime monitors): `curl https://<your-host>/` → `{"ok":true,…}`.

---

## Updating the bot

```bash
git pull
npm ci --omit=dev        # only if dependencies changed
npm test                 # optional sanity check
pm2 restart vito-store   # or: sudo systemctl restart vito-store
```

The order store (`data/store.json`) is untouched by updates. In-flight (pending)
orders survive a restart and are reconciled by the poll/webhook paths; their
original Discord "thinking…"/ephemeral reply can't be edited after a restart, but
delivery still happens via DM + the log channel.

---

## Managing products

The catalogue is [`../products.json`](../products.json). **Edit the file, then
restart the bot** — products are read once at startup.

**Schema** (one object per product):

```json
{
  "id": "unique_id",
  "name": "Display Name",
  "description": "Shown on the product card.",
  "price": 100000,
  "type": "digital_key",
  "category": "Discord",
  "available": true,
  "imageUrl": "https://i.example.com/direct-image.png"
}
```

**Rules that keep it safe:**

- `price` is the **only** source of truth for what a buyer is charged — it's read
  server-side; the client never sends a price. A wrong number here overcharges.
- `imageUrl` must be a **direct** `https://` image URL (not a landing page), or it
  won't render and the API may reject it.
- `id` must be unique. Duplicates are dropped with a warning.
- `available: false` hides a product from the picker and blocks its purchase.
- `category` is presentation only (grouping + tile). Add an emoji for a new
  category in `CATEGORY_EMOJI` in [`../src/ui.js`](../src/ui.js) (falls back to 📂).
- `name` may contain Discord custom-emoji markup (`<a:Name:id>`); it renders in
  embeds and the picker shows a clean fallback label.

**To add / remove / modify safely:**

1. Edit `products.json` (keep it valid JSON — invalid entries are skipped with a
   warning; a totally invalid file falls back to a built-in catalogue).
2. Validate before restarting: `node -e "console.log(require('./src/products').length)"`
   (or `npm test`) — it prints the loaded product count and warns on bad entries.
3. Restart the bot. **Removing** a product does not affect past orders (they keep
   their own snapshot of name/price); it only stops new purchases.

---

## Digital-key delivery & fulfilment

The flow (see [`VITO_API.md`](VITO_API.md) for the API details):

```
/shop → Buy → POST /deduct → buyer confirms PIN on vetox.io
      → webhook confirmation.completed  (or)  transaction poll
      → completeOrder(): mark completed once, persist, deliver key (DM + reply + log)
```

Delivery is **idempotent** — `completeOrder` marks an order completed exactly once,
so a webhook and a poll racing can't double-deliver, and a persisted "completed"
survives a crash so nothing is re-delivered.

> **⚠️ Fulfilment is a placeholder.** `newLicenseKey()` in
> [`../src/ui.js`](../src/ui.js) generates a **random** key string — it is not a
> real product key. Before selling real goods, replace it with your own fulfilment
> (issue/reserve a real key, call your provider, etc.) inside `completeOrder` in
> [`../src/index.js`](../src/index.js), which is the single, idempotent delivery
> point.

---

## Backups & recovery

The **only** stateful file is `data/store.json`. Back it up if you care about
order history and the fulfilled-transaction set (which prevents re-delivering a
payment).

**Scheduled backup (Linux cron, hourly):**

```cron
0 * * * * cp /opt/vito-store/data/store.json /opt/vito-store/backups/store-$(date +\%Y\%m\%d\%H).json
```

**Built-in safeguards:**

- Writes are **atomic** (temp file + rename), so a crash mid-write can't corrupt
  the store.
- On startup, if `store.json` is unreadable/corrupt, the bot **does not** delete
  it — it renames it to `store.json.corrupt` and starts empty. Inspect that file
  to recover.

**Restore:** stop the bot, copy a good backup over `data/store.json`, start the
bot. Because a running bot re-persists its in-memory state, always **stop it
first** — otherwise your restored file is immediately overwritten.

**Clean slate:** stop the bot, delete `data/store.json`, start the bot. It comes
up with an empty ledger.

---

## Logs & monitoring

- Logs go to **stdout/stderr** (captured by pm2/journald) and to the Discord
  **`#vito-demo-log`** channel (per-order timeline). No secrets are ever logged.
- Rotate process-manager logs: pm2 → `pm2 install pm2-logrotate`; systemd →
  journald rotates automatically.
- Uptime: point a monitor at `GET /` (returns `{"ok":true}`).
- The bot logs a one-time warning if the API key lacks `transactions:read` and a
  startup warning if `VITO_WEBHOOK_KEY` is unset.

---

## Troubleshooting

See the [README troubleshooting table](../README.md#troubleshooting) for the
common cases. Deployment-specific:

| Symptom | Fix |
| --- | --- |
| Bot dies when you close the terminal | Run it under pm2/systemd, not bare `npm start`. |
| `/shop` throws `10062 Unknown interaction` | Usually a slow first banner upload; the bot already defers the reply. If it persists, check host→Discord latency, or shrink `assets/vito-banner.png`. |
| Webhook returns `401` | Bad/stale signature — confirm `VITO_WEBHOOK_KEY` matches the dashboard and the host clock is correct (NTP), or raise/disable `VITO_WEBHOOK_TOLERANCE_SEC`. |
| Completion never detected | Add the `transactions:read` scope **or** configure the webhook. |
| Store keeps showing old products | Restart the bot — `products.json` is read at startup. |

---

## Scaling beyond one instance

This is a **single-instance** design: the order store is a local file and the
poll loop assumes one process. Do **not** run two instances against the same Vito
project — they'd both poll and could double-process. If you ever need HA, move
orders + the fulfilled-transaction set into a shared database (e.g. MongoDB) with
a unique constraint on `(buyer, product)` for open orders, and elect a single
poller. For personal use, one well-monitored instance with auto-restart is the
right call.
