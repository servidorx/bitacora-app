// wsp.js — todo lo que habla con la API de Kapso (WhatsApp). Si las variables
// de entorno todavía no están cargadas (porque no creaste la cuenta de Kapso
// todavía), las funciones no rompen: devuelven false/null y lo avisan por
// consola, así el resto de la app sigue andando normal.
'use strict';
const crypto = require('node:crypto');

const KAPSO_API_KEY = process.env.KAPSO_API_KEY || '';
const KAPSO_PHONE_NUMBER_ID = process.env.KAPSO_PHONE_NUMBER_ID || '';
const KAPSO_WEBHOOK_SECRET = process.env.KAPSO_WEBHOOK_SECRET || '';
const KAPSO_BASE_URL = 'https://api.kapso.ai/meta/whatsapp';

function configured() {
  return !!(KAPSO_API_KEY && KAPSO_PHONE_NUMBER_ID && KAPSO_WEBHOOK_SECRET);
}

/**
 * Verifica la firma que manda Kapso en el header X-Webhook-Signature: un
 * HMAC-SHA256 (hex) del body crudo, usando el secreto que configuraste al
 * registrar el webhook en el dashboard de Kapso.
 * @param {Buffer} rawBody
 * @param {string|undefined} signatureHeader
 */
function verifySignature(rawBody, signatureHeader) {
  if (!KAPSO_WEBHOOK_SECRET || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', KAPSO_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Los números argentinos de celular llegan en los webhooks de Kapso (y así
 * quedan guardados en la base al vincular) sin el "9" que WhatsApp exige
 * después del 54 — ej. "543544300673" en vez de "5493544300673". Mandar la
 * respuesta a ese mismo número "tal cual" a veces lo acepta la API (devuelve
 * 200 y un wamid) pero no llega a entregarse. Antes de mandar, siempre se
 * corrige a formato "549...".
 * @param {string} raw
 */
function toWhatsappId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('54') && !digits.startsWith('549')) {
    return '549' + digits.slice(2);
  }
  return digits;
}

/**
 * Manda un mensaje de texto por WhatsApp.
 * @param {string} to número de destino (como vino en el webhook, solo dígitos)
 * @param {string} body texto del mensaje
 */
async function sendText(to, body) {
  if (!KAPSO_API_KEY || !KAPSO_PHONE_NUMBER_ID) {
    console.warn('[wsp] KAPSO_API_KEY / KAPSO_PHONE_NUMBER_ID no configuradas todavía — no se mandó:', body);
    return false;
  }
  const waId = toWhatsappId(to);
  try {
    const r = await fetch(`${KAPSO_BASE_URL}/v24.0/${KAPSO_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { 'X-API-Key': KAPSO_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: waId, type: 'text', text: { body } }),
    });
    const rawText = await r.text().catch(() => '');
    console.log('[wsp] Kapso respondió al mandar a', waId, '— status', r.status, '— body:', rawText);
    if (!r.ok) return false;
    return true;
  } catch (err) {
    console.error('[wsp] Error mandando mensaje:', err);
    return false;
  }
}

module.exports = { configured, verifySignature, sendText };
