// wsp.js — conexión de WhatsApp con Baileys (librería no oficial, gratis,
// usa tu propio número escaneando un QR — no hace falta cuenta de Meta
// Business ni ningún intermediario pago).
//
// La sesión (las claves de la conexión) se guarda en Postgres (la misma base
// de la app), no en el disco del servidor: en el plan free de Render el
// disco se borra en cada reinicio, así que si guardáramos la sesión en un
// archivo local habría que escanear el QR de nuevo cada vez que el servicio
// se duerme y se despierta.
//
// Si todavía no se escaneó el QR (o la base no está configurada), las
// funciones no rompen: devuelven false y lo avisan por consola.
'use strict';
const { Pool } = require('pg');
const QRCode = require('qrcode');

const DATABASE_URL = process.env.DATABASE_URL || '';

let sock = null;
let isReady = false;
let latestQr = null;
let starting = false;
// Ids de los mensajes que mandamos nosotros mismos (sendText), para no
// confundirlos con mensajes nuevos cuando llegan de vuelta por el evento de
// mensajes — ver el porqué en el chat con uno mismo, más abajo.
const sentIds = new Set();

function configured() {
  return isReady;
}

/**
 * Los números argentinos de celular a veces llegan/se guardan sin el "9" que
 * WhatsApp exige después del 54 — ej. "543544300673" en vez de
 * "5493544300673". Antes de mandar, siempre se corrige a formato "549...".
 * Si ya lo tiene, no hace nada.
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
 * Inversa de toWhatsappId: los números de teléfono quedaron guardados en la
 * base SIN el "9" (así los entregaba el webhook de Kapso en su momento), pero
 * Baileys entrega los números argentinos con el "9" tal cual los maneja
 * WhatsApp. Antes de buscar el número en la base hay que sacarle el "9" de
 * nuevo, para que siga coincidiendo con lo ya guardado.
 * @param {string} raw
 */
function fromWhatsappId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('549')) {
    return '54' + digits.slice(3);
  }
  return digits;
}

// Logger "callado": Baileys por defecto usa pino y tira un montón de líneas
// de debug. Acá solo se deja pasar warning/error para no inundar los logs
// de Render.
function quietLogger() {
  const noop = () => {};
  const base = {
    level: 'warn',
    trace: noop,
    debug: noop,
    info: noop,
    warn: (...args) => console.warn('[wsp:baileys]', ...args),
    error: (...args) => console.error('[wsp:baileys]', ...args),
    fatal: (...args) => console.error('[wsp:baileys]', ...args),
  };
  base.child = () => base;
  return base;
}

/**
 * Guarda el estado de autenticación de Baileys (credenciales + claves de
 * Signal) en una tabla de Postgres en vez de en archivos locales.
 * @param {import('pg').Pool} pool
 * @param {*} baileysLib el módulo 'baileys' ya importado (para initAuthCreds/BufferJSON)
 */
async function makePgAuthState(pool, baileysLib) {
  const { initAuthCreds, BufferJSON } = baileysLib;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wsp_auth_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  async function readValue(key) {
    const { rows } = await pool.query('SELECT value FROM wsp_auth_state WHERE key = $1', [key]);
    if (!rows.length) return null;
    try {
      return JSON.parse(rows[0].value, BufferJSON.reviver);
    } catch (err) {
      console.error('[wsp] no se pudo leer el estado de sesión guardado para', key, err);
      return null;
    }
  }

  async function writeValue(key, value) {
    const text = JSON.stringify(value, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wsp_auth_state (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, text]
    );
  }

  async function removeValue(key) {
    await pool.query('DELETE FROM wsp_auth_state WHERE key = $1', [key]);
  }

  const creds = (await readValue('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              const value = await readValue(`${type}-${id}`);
              if (value !== null && value !== undefined) data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const ops = [];
          for (const type in data) {
            for (const id in data[type]) {
              const value = data[type][id];
              ops.push(value ? writeValue(`${type}-${id}`, value) : removeValue(`${type}-${id}`));
            }
          }
          await Promise.all(ops);
        },
      },
    },
    saveCreds: () => writeValue('creds', creds),
  };
}

/**
 * Saca el texto (si lo hay) de un mensaje entrante de Baileys, desenvolviendo
 * los wrappers de "ver una vez"/efímero si hace falta.
 * @param {*} waMessage
 * @returns {{type: 'text', body: string} | {type: 'other', body: null} | null}
 */
function extractIncoming(waMessage) {
  let m = waMessage.message;
  if (!m) return null;
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  if (m && m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
  if (m && m.viewOnceMessage) m = m.viewOnceMessage.message;
  if (!m) return null;

  const text = m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || null;
  if (text) return { type: 'text', body: text };
  // Es un mensaje real pero no es texto (foto, audio, sticker, etc.)
  if (Object.keys(m).length) return { type: 'other', body: null };
  return null;
}

/**
 * Arranca (o reconecta) la sesión de WhatsApp. Idempotente: si ya está
 * arrancando o conectada no hace nada.
 * @param {(item: {message: object, conversation: object}) => Promise<void>} onIncomingMessage
 */
async function start(onIncomingMessage) {
  if (starting || sock) return;
  starting = true;

  if (!DATABASE_URL) {
    console.warn('[wsp] DATABASE_URL no está configurada — no se puede arrancar WhatsApp.');
    starting = false;
    return;
  }

  let baileysLib;
  try {
    baileysLib = await import('baileys');
  } catch (err) {
    console.error('[wsp] no se pudo cargar la librería baileys:', err);
    starting = false;
    return;
  }
  const {
    makeWASocket,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    areJidsSameUser,
  } = baileysLib;

  const pool = new Pool({ connectionString: DATABASE_URL });
  const { state, saveCreds } = await makePgAuthState(pool, baileysLib);

  // La versión del protocolo de WhatsApp Web que trae baileys "de fábrica"
  // queda vieja apenas WhatsApp actualiza su web — y conectar con una
  // versión vieja es la causa más común de que el teléfono diga "error de
  // conexión" justo después de escanear el QR. Por eso se pide la versión
  // más nueva antes de conectar; si no se puede (sin internet un instante,
  // GitHub caído, etc.) se sigue con la versión que trae la librería.
  async function getVersion() {
    try {
      const { version, isLatest } = await fetchLatestBaileysVersion();
      console.log('[wsp] Usando versión de WhatsApp Web', version.join('.'), '— es la última:', isLatest);
      return version;
    } catch (err) {
      console.warn('[wsp] no se pudo chequear la última versión de WhatsApp Web, sigo con la por defecto:', err.message);
      return undefined;
    }
  }

  async function connect() {
    const version = await getVersion();
    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, quietLogger()),
      },
      logger: quietLogger(),
      browser: Browsers.macOS('Chrome'),
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, qr, lastDisconnect } = update;
      if (qr) {
        latestQr = qr;
        console.log('[wsp] Nuevo código QR disponible — entrá a /api/whatsapp/qr (logueado) para escanearlo.');
      }
      if (connection === 'open') {
        isReady = true;
        latestQr = null;
        console.log('[wsp] WhatsApp conectado.');
      }
      if (connection === 'close') {
        isReady = false;
        const statusCode =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
            ? lastDisconnect.error.output.statusCode
            : null;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.warn('[wsp] Conexión de WhatsApp cerrada — loggedOut:', loggedOut, 'statusCode:', statusCode);
        sock = null;
        if (!loggedOut) {
          setTimeout(() => {
            connect().catch((err) => console.error('[wsp] error reconectando:', err));
          }, 3000);
        } else {
          console.error(
            '[wsp] La sesión se cerró desde el teléfono (se desvinculó el dispositivo). Hay que volver a escanear el QR en /api/whatsapp/qr.'
          );
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const waMessage of messages) {
        try {
          if (!waMessage.message) continue;

          // Si el id es de un mensaje que mandamos nosotros (la respuesta del
          // bot), nunca lo proceso de nuevo — si no, en el chat con uno mismo
          // el bot terminaría contestándose a sí mismo en bucle.
          if (sentIds.has(waMessage.key.id)) continue;

          const remoteJid = waMessage.key.remoteJid || '';
          if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

          // "fromMe" quiere decir que lo mandó esta cuenta de WhatsApp — pasa
          // tanto si escribiste a otra persona (no es un gasto para el bot)
          // como si te escribiste a vos mismo (el chat "Mensaje para mí
          // mismo", que si querés usar para cargar gastos). Solo este último
          // caso nos interesa procesarlo. WhatsApp identifica "mi" cuenta de
          // dos formas distintas (el número de toda la vida, y un "LID" más
          // nuevo que a veces se usa para el chat con uno mismo), así que hay
          // que comparar contra las dos.
          const meIds = [sock && sock.user && sock.user.id, sock && sock.user && sock.user.lid].filter(Boolean);
          const isSelfChat = meIds.some((id) => areJidsSameUser(remoteJid, id));
          if (waMessage.key.fromMe && !isSelfChat) continue;

          const extracted = extractIncoming(waMessage);
          if (!extracted) continue;

          // En el chat con uno mismo, remoteJid es el LID (no sirve para
          // buscar el usuario en la base) — ahí hay que usar el número real
          // de la cuenta en vez del remitente del mensaje.
          const rawFrom = isSelfChat && sock.user && sock.user.id ? sock.user.id : remoteJid;
          const from = fromWhatsappId(rawFrom.split('@')[0].split(':')[0]);
          const item = {
            message: {
              from,
              id: waMessage.key.id,
              type: extracted.type,
              text: extracted.type === 'text' ? { body: extracted.body } : undefined,
            },
            conversation: {},
          };
          await onIncomingMessage(item);
        } catch (err) {
          console.error('[wsp] error procesando un mensaje entrante:', err);
        }
      }
    });
  }

  await connect();
  starting = false;
}

/**
 * Manda un mensaje de texto por WhatsApp.
 * @param {string} to número de destino (como vino del mensaje entrante, solo dígitos)
 * @param {string} body texto del mensaje
 */
async function sendText(to, body) {
  if (!sock || !isReady) {
    console.warn('[wsp] WhatsApp todavía no está conectado — no se mandó:', body);
    return false;
  }
  const jid = `${toWhatsappId(to)}@s.whatsapp.net`;
  try {
    const sent = await sock.sendMessage(jid, { text: body });
    if (sent && sent.key && sent.key.id) {
      const id = sent.key.id;
      sentIds.add(id);
      setTimeout(() => sentIds.delete(id), 60 * 1000).unref();
    }
    console.log('[wsp] Mensaje mandado a', jid);
    return true;
  } catch (err) {
    console.error('[wsp] Error mandando mensaje:', err);
    return false;
  }
}

/**
 * @returns {Promise<string|null>} el QR actual como data URL de imagen PNG, o
 *   null si no hay ninguno pendiente (ya conectado, o todavía generándose).
 */
async function getQrDataUrl() {
  if (!latestQr) return null;
  return QRCode.toDataURL(latestQr, { margin: 1, width: 320 });
}

function getStatus() {
  return { connected: isReady, hasQr: !!latestQr };
}

module.exports = { configured, start, sendText, getQrDataUrl, getStatus };
