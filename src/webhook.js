'use strict';

/**
 * Express receiver for Vito webhooks.
 *
 * Webhooks are the instant, signature-verified completion path. Point your
 * project's callbackUrl (in the Vetox dashboard) at `<public-url>/webhook/vito`.
 * See docs/VITO_API.md for the event types and signature scheme.
 *
 * `onEvent(eventType, data, verified)` is invoked for every ACCEPTED delivery.
 * It must never throw back into the HTTP response — we always ack quickly so the
 * API marks the delivery successful and does not needlessly retry.
 */

const express = require('express');
const { config } = require('./config');
const { verifyWebhookSignature } = require('./vito');

function createWebhookServer(onEvent) {
  const app = express();

  // Capture the raw body so the HMAC is computed over the EXACT received bytes.
  // Re-serialising req.body would change whitespace/key order and break the HMAC.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
  );

  // Simple health check — handy for uptime probes and tunnel sanity checks.
  app.get('/', (_req, res) => res.json({ ok: true, service: 'vito-demo-bot' }));

  app.post('/webhook/vito', (req, res) => {
    const sigHeader = req.get('X-Vito-Signature') || '';
    const eventType = req.get('X-Vito-Event-Type') || req.body?.eventType || '';
    const data = req.body?.data || {};

    // If a signing secret is configured, reject anything that fails verification
    // or falls outside the replay-tolerance window.
    let verified = false;
    if (config.webhookSecret) {
      verified = verifyWebhookSignature(
        config.webhookSecret,
        sigHeader,
        req.rawBody || '',
        config.webhookToleranceSec,
      );
      if (!verified) {
        console.warn('[webhook] ✋ Rejected — bad or stale signature for', eventType);
        return res.status(401).json({ ok: false, error: 'invalid signature' });
      }
    }

    try {
      onEvent(eventType, data, verified);
    } catch (err) {
      console.warn('[webhook] handler error:', err.message);
    }

    // Always ack quickly so the API marks the delivery successful.
    res.json({ ok: true });
  });

  return app;
}

module.exports = { createWebhookServer };
