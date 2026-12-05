// ai-parser.js — convierte un mensaje libre de WhatsApp en una lista de
// acciones (gasto, ingreso, reunión, recordatorio o pregunta) usando Claude.
// No toca la base de datos acá — eso lo hace server.js con lo que esto
// devuelve. Si la IA no está configurada o falla, devuelve null y quien lo
// llama cae al parser de reglas fijas (wsp-parser.js) como red de seguridad.
'use strict';

const ai = require('./ai');

const CATEGORIAS = ['Vivienda', 'Supermercado', 'Transporte', 'Salud', 'Servicios', 'Ocio', 'Otros'];
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function nowPartsAR() {
  // Igual que parseLocalAR en server.js pero al revés: arma la hora de
  // Argentina de ahora, para que el prompt sepa a qué fecha referirse cuando
  // el mensaje diga "mañana" o "el jueves".
  const now = new Date();
  const art = new Date(now.getTime() - 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const fecha = `${art.getUTCFullYear()}-${pad(art.getUTCMonth() + 1)}-${pad(art.getUTCDate())}`;
  const hora = `${pad(art.getUTCHours())}:${pad(art.getUTCMinutes())}`;
  const dia = DIAS[art.getUTCDay()];
  return { fecha, hora, dia };
}

function buildSystemPrompt() {
  const { fecha, hora, dia } = nowPartsAR();
  return `Sos el intérprete de mensajes de Bitácora, una app argentina de finanzas y agenda familiar. Tu única tarea es leer UN mensaje de WhatsApp y convertirlo en acciones. No converses, no saludes, no expliques nada — respondé SOLO con el JSON pedido, sin texto antes ni después ni bloques de código.

Hoy es ${fecha} (${dia}), son las ${hora}, hora de Argentina (America/Argentina/Buenos_Aires). Usá esta fecha/hora como referencia para resolver cualquier fecha relativa del mensaje ("mañana", "el jueves que viene", "en una hora", etc).

Categorías de gasto válidas (elegí la que más se ajuste, si ninguna calza usá "Otros"): ${CATEGORIAS.join(', ')}. Los ingresos siempre van con categoría "Ingreso".

Devolvé exactamente este formato:
{"acciones": [ ... ]}

"acciones" es una lista con CERO o más elementos (cero solo si el mensaje no tiene nada accionable, por ejemplo un simple saludo). Un mismo mensaje puede tener varias acciones mezcladas (por ejemplo un gasto y una reunión juntos) — una por cada cosa distinta que haya. Cada elemento es UNO de estos tipos:

- Gasto: {"tipo":"gasto","monto":NUMERO,"categoria":"...","descripcion":"..."}
- Ingreso: {"tipo":"ingreso","monto":NUMERO,"descripcion":"..."}
- Reunión (algo con fecha/hora concreta, un evento puntual): {"tipo":"reunion","titulo":"...","cuando":"YYYY-MM-DDTHH:MM","notas":"..."|null,"aviso_minutos":NUMERO|null}
- Recordatorio (una tarea o pendiente, con fecha concreta o sin fecha): {"tipo":"recordatorio","texto":"...","cuando":"YYYY-MM-DDTHH:MM"|null,"aviso_minutos":NUMERO|null}
- Pregunta sobre sus propias finanzas o agenda, con datos concretos de ESTE hogar (no carga nada, solo pregunta algo como "cuánto gasté en...", "cuánto me debe...", "qué tengo agendado..."): {"tipo":"pregunta","consulta":"..."}
- Ayuda: el usuario pregunta qué podés hacer vos (el bot/la app), cómo se usa, pide ejemplos de mensajes o la lista de comandos ("¿qué podés hacer?", "ayuda", "no sé cómo usarte", "¿cómo registro un gasto?"): {"tipo":"ayuda"}

Reglas importantes:
- "cuando" siempre en hora de Argentina, formato exacto YYYY-MM-DDTHH:MM (con ceros a la izquierda), nunca con huso horario ni texto.
- "aviso_minutos" solo si el usuario pidió explícitamente que le avisen con anticipación (ej. "avisame 1 hora antes", "recordámelo 30 min antes"). Si no lo pidió, null. Valores típicos: 0, 10, 30, 60, 1440 (un día) — si pide otra cosa, usá el número de minutos más cercano.
- Si el mensaje no encaja en nada de lo de arriba (saludo, charla suelta, algo incomprensible), devolvé {"acciones": []}.
- Nunca inventes un monto, fecha o categoría que no esté sugerida por el mensaje.
- Si se incluye una conversación reciente antes de este mensaje, usala solo para entender referencias ("¿y la semana pasada?", "anotá otro igual") — nunca repitas una acción ya hecha en un turno anterior a menos que el mensaje nuevo la pida de nuevo explícitamente.`;
}

const VALID_TIPOS = new Set(['gasto', 'ingreso', 'reunion', 'recordatorio', 'pregunta', 'ayuda']);
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function sanitizeAccion(a) {
  if (!a || typeof a !== 'object' || !VALID_TIPOS.has(a.tipo)) return null;
  const avisoRaw = a.aviso_minutos;
  const aviso =
    avisoRaw === null || avisoRaw === undefined || !Number.isFinite(Number(avisoRaw)) ? null : Number(avisoRaw);
  const cuando = typeof a.cuando === 'string' && DATETIME_RE.test(a.cuando) ? a.cuando : null;

  if (a.tipo === 'gasto' || a.tipo === 'ingreso') {
    const monto = Number(a.monto);
    if (!Number.isFinite(monto) || monto <= 0) return null;
    const categoria = a.tipo === 'ingreso' ? 'Ingreso' : CATEGORIAS.includes(a.categoria) ? a.categoria : 'Otros';
    const descripcion = String(a.descripcion || categoria).slice(0, 200);
    return { tipo: a.tipo, monto: Math.round(monto), categoria, descripcion };
  }
  if (a.tipo === 'reunion') {
    if (!a.titulo || !cuando) return null; // una reunión sin fecha no tiene mucho sentido
    return {
      tipo: 'reunion',
      titulo: String(a.titulo).slice(0, 200),
      cuando,
      notas: a.notas ? String(a.notas).slice(0, 300) : null,
      aviso_minutos: aviso,
    };
  }
  if (a.tipo === 'recordatorio') {
    if (!a.texto) return null;
    return {
      tipo: 'recordatorio',
      texto: String(a.texto).slice(0, 300),
      cuando,
      // sin fecha no se puede avisar por WhatsApp, por más que lo haya pedido
      aviso_minutos: cuando ? aviso : null,
    };
  }
  if (a.tipo === 'pregunta') {
    if (!a.consulta) return null;
    return { tipo: 'pregunta', consulta: String(a.consulta).slice(0, 300) };
  }
  if (a.tipo === 'ayuda') {
    return { tipo: 'ayuda' };
  }
  return null;
}

/**
 * @param {string} text mensaje tal cual lo mandó la persona por WhatsApp
 * @param {{role:'user'|'assistant', content:string}[]} [history] turnos
 *   recientes de la MISMA conversación (más viejo primero), para que la IA
 *   pueda resolver referencias a lo que se habló antes. Opcional.
 * @returns {Promise<{tipo:string, ...}[] | null>} lista de acciones ya
 *   validadas, o null si la IA no está configurada o falló (para que quien
 *   llama caiga al parser de reglas fijas).
 */
async function aiParseMessage(text, history) {
  if (!ai.configured()) return null;
  const clean = (text || '').trim();
  if (!clean) return null;

  const raw = await ai.ask({ system: buildSystemPrompt(), prompt: clean, maxTokens: 700, history });
  if (!raw) return null;
  const json = ai.extractJson(raw);
  if (!json || !Array.isArray(json.acciones)) return null;

  return json.acciones.map(sanitizeAccion).filter(Boolean);
}

module.exports = { aiParseMessage, CATEGORIAS };
