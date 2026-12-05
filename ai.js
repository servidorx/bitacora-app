// ai.js — todo lo que habla con la API de Claude (Anthropic). Mismo espíritu
// que wsp.js con Kapso: si todavía no cargaste la clave (ANTHROPIC_API_KEY),
// las funciones no rompen nada, devuelven null y lo avisan por consola, y el
// resto de la app sigue funcionando con el comportamiento de antes (reglas
// fijas en vez de IA para leer los mensajes de WhatsApp, sin insights en el
// panel, etc).
'use strict';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
// Haiku: el modelo más chico y barato de Claude, de sobra para clasificar un
// mensaje corto o resumir unos números — no hace falta algo más caro acá.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const API_URL = 'https://api.anthropic.com/v1/messages';

function configured() {
  return !!ANTHROPIC_API_KEY;
}

/**
 * Le pregunta algo a Claude y devuelve el texto de la respuesta (o null si
 * falló o no está configurada la clave).
 * @param {{system?: string, prompt: string, maxTokens?: number, history?: {role: 'user'|'assistant', content: string}[]}} opts
 *   "history" son turnos previos de la MISMA conversación (más viejo primero)
 *   que se mandan antes del mensaje nuevo, para que el modelo pueda resolver
 *   algo como "¿y la semana pasada?" después de una pregunta anterior. Quien
 *   llama es responsable de no mandar un historial gigante (ver
 *   recentWspHistory en server.js, que lo limita a unos pocos mensajes).
 */
async function ask({ system, prompt, maxTokens = 600, history }) {
  if (!ANTHROPIC_API_KEY) {
    console.warn('[ai] ANTHROPIC_API_KEY no configurada todavía — se omite la llamada a Claude.');
    return null;
  }
  try {
    const messages =
      Array.isArray(history) && history.length
        ? [...history, { role: 'user', content: prompt }]
        : [{ role: 'user', content: prompt }];
    const r = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages,
      }),
    });
    if (!r.ok) {
      console.error('[ai] Claude respondió', r.status, await r.text().catch(() => ''));
      return null;
    }
    const data = await r.json();
    const text = (data.content || [])
      .map((block) => block.text || '')
      .join('')
      .trim();
    return text || null;
  } catch (err) {
    console.error('[ai] Error llamando a Claude:', err);
    return null;
  }
}

// Los modelos chicos a veces devuelven el JSON pedido envuelto en texto o en
// un bloque ```json — esto lo rescata igual, buscando el primer { o [ y
// haciendo el matching de llaves hasta su cierre correspondiente.
function extractJson(text) {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fence ? fence[1] : text;
  const braceStart = raw.indexOf('{');
  const bracketStart = raw.indexOf('[');
  let from = braceStart;
  if (bracketStart !== -1 && (braceStart === -1 || bracketStart < braceStart)) from = bracketStart;
  if (from === -1) return null;
  const open = raw[from];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = from; i < raw.length; i++) {
    if (raw[i] === open) depth++;
    else if (raw[i] === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(raw.slice(from, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

module.exports = { configured, ask, extractJson, MODEL };
