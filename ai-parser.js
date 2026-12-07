// ai-parser.js — convierte un mensaje libre de WhatsApp en una lista de
// acciones (gasto, ingreso, reunión, recordatorio o pregunta) usando Claude.
// No toca la base de datos acá — eso lo hace server.js con lo que esto
// devuelve. Si la IA no está configurada o falla, devuelve null y quien lo
// llama cae al parser de reglas fijas (wsp-parser.js) como red de seguridad.
'use strict';

const ai = require('./ai');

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

function buildSystemPrompt(categorias, metas) {
  const { fecha, hora, dia } = nowPartsAR();
  const catFallback = pickFallbackCategory(categorias);
  const goals = metas && metas.length ? metas : [];
  return `Sos el intérprete de mensajes de Bitácora, una app argentina de finanzas y agenda familiar. Tu única tarea es leer UN mensaje de WhatsApp y convertirlo en acciones. No converses, no saludes, no expliques nada — respondé SOLO con el JSON pedido, sin texto antes ni después ni bloques de código.

Hoy es ${fecha} (${dia}), son las ${hora}, hora de Argentina (America/Argentina/Buenos_Aires). Usá esta fecha/hora como referencia para resolver cualquier fecha relativa del mensaje ("mañana", "el jueves que viene", "en una hora", etc).

Categorías de gasto válidas de este hogar (elegí la que más se ajuste, si ninguna calza usá "${catFallback}"): ${categorias.join(', ')}. Los ingresos siempre van con categoría "Ingreso".
${goals.length ? `\nMetas de ahorro activas de este hogar: ${goals.join(', ')}. Si el usuario dice que puso/ahorró/aportó plata para alguna de estas metas, usá el tipo "aporte_meta" en vez de "gasto" — nunca inventes una meta que no esté en esta lista.` : ''}

Devolvé exactamente este formato:
{"acciones": [ ... ]}

"acciones" es una lista con CERO o más elementos (cero solo si el mensaje no tiene nada accionable, por ejemplo un simple saludo). Un mismo mensaje puede tener varias acciones mezcladas (por ejemplo un gasto y una reunión juntos) — una por cada cosa distinta que haya. Cada elemento es UNO de estos tipos:

- Gasto: {"tipo":"gasto","monto":NUMERO,"categoria":"...","descripcion":"..."}
- Ingreso: {"tipo":"ingreso","monto":NUMERO,"descripcion":"..."}
- Aporte a una meta de ahorro (SOLO si el hogar tiene metas creadas y el mensaje se refiere claramente a una de ellas; si no hay ninguna meta que calce, tratalo como un gasto o ingreso común en vez de esto): {"tipo":"aporte_meta","monto":NUMERO,"meta":"nombre de la meta tal cual aparece en la lista de arriba","descripcion":"..."}
- Reunión (algo con fecha/hora concreta, un evento puntual): {"tipo":"reunion","titulo":"...","cuando":"YYYY-MM-DDTHH:MM","notas":"..."|null,"aviso_minutos":NUMERO|null}
- Recordatorio (una tarea o pendiente, con fecha concreta o sin fecha): {"tipo":"recordatorio","texto":"...","cuando":"YYYY-MM-DDTHH:MM"|null,"aviso_minutos":NUMERO|null}
- Pregunta sobre sus propias finanzas o agenda, con datos concretos de ESTE hogar (no carga nada, solo pregunta algo como "cuánto gasté en...", "cuánto me debe...", "qué tengo agendado..."): {"tipo":"pregunta","consulta":"..."}
- Ayuda: el usuario pregunta qué podés hacer vos (el bot/la app), cómo se usa, pide ejemplos de mensajes o la lista de comandos ("¿qué podés hacer?", "ayuda", "no sé cómo usarte", "¿cómo registro un gasto?"): {"tipo":"ayuda"}

Reglas importantes:
- "cuando" siempre en hora de Argentina, formato exacto YYYY-MM-DDTHH:MM (con ceros a la izquierda), nunca con huso horario ni texto.
- "aviso_minutos" solo si el usuario pidió explícitamente que le avisen con anticipación (ej. "avisame 1 hora antes", "recordámelo 30 min antes"). Si no lo pidió, null. Valores típicos: 0, 10, 30, 60, 1440 (un día) — si pide otra cosa, usá el número de minutos más cercano.
- Si el mensaje no encaja en nada de lo de arriba (saludo, charla suelta, algo incomprensible), devolvé {"acciones": []}.
- Nunca inventes un monto, fecha, categoría o meta que no esté sugerida por el mensaje.
- Si se incluye una conversación reciente antes de este mensaje, usala solo para entender referencias ("¿y la semana pasada?", "anotá otro igual") — nunca repitas una acción ya hecha en un turno anterior a menos que el mensaje nuevo la pida de nuevo explícitamente.`;
}

const VALID_TIPOS = new Set(['gasto', 'ingreso', 'aporte_meta', 'reunion', 'recordatorio', 'pregunta', 'ayuda']);
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

// Categoría a la que cae un gasto que la IA no pudo encasillar en ninguna de
// las del hogar: preferimos una que ya se llame "Otros" (como viene por
// default), y si el hogar la borró o la renombró, la última de su lista —
// siempre mejor que una categoría inventada que no exista para ese hogar.
function pickFallbackCategory(categorias) {
  const otros = (categorias || []).find((c) => c.toLowerCase() === 'otros');
  if (otros) return otros;
  if (categorias && categorias.length) return categorias[categorias.length - 1];
  return 'Otros';
}

function sanitizeAccion(a, categorias) {
  if (!a || typeof a !== 'object' || !VALID_TIPOS.has(a.tipo)) return null;
  const avisoRaw = a.aviso_minutos;
  const aviso =
    avisoRaw === null || avisoRaw === undefined || !Number.isFinite(Number(avisoRaw)) ? null : Number(avisoRaw);
  const cuando = typeof a.cuando === 'string' && DATETIME_RE.test(a.cuando) ? a.cuando : null;

  if (a.tipo === 'gasto' || a.tipo === 'ingreso') {
    const monto = Number(a.monto);
    if (!Number.isFinite(monto) || monto <= 0) return null;
    const categoria =
      a.tipo === 'ingreso' ? 'Ingreso' : categorias.includes(a.categoria) ? a.categoria : pickFallbackCategory(categorias);
    const descripcion = String(a.descripcion || categoria).slice(0, 200);
    return { tipo: a.tipo, monto: Math.round(monto), categoria, descripcion };
  }
  if (a.tipo === 'aporte_meta') {
    const monto = Number(a.monto);
    if (!Number.isFinite(monto) || monto <= 0) return null;
    if (!a.meta) return null; // la meta se resuelve después, con los datos reales del hogar (ver matchGoalByName en server.js)
    const meta = String(a.meta).slice(0, 80);
    const descripcion = String(a.descripcion || meta).slice(0, 200);
    return { tipo: 'aporte_meta', monto: Math.round(monto), meta, descripcion };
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
 * @param {string[]} categorias categorías de gasto propias de este hogar (ver
 *   tabla "categories" en db.js) — cada hogar las puede personalizar, así que
 *   nunca hay una lista fija para toda la app.
 * @param {string[]} [metas] nombres de las metas de ahorro propias de este
 *   hogar (ver tabla "savings_goals" en db.js); sin esto, la IA nunca va a
 *   devolver una acción de tipo "aporte_meta".
 * @returns {Promise<{tipo:string, ...}[] | null>} lista de acciones ya
 *   validadas, o null si la IA no está configurada o falló (para que quien
 *   llama caiga al parser de reglas fijas).
 */
async function aiParseMessage(text, history, categorias, metas) {
  if (!ai.configured()) return null;
  const clean = (text || '').trim();
  if (!clean) return null;
  const cats = categorias && categorias.length ? categorias : ['Otros'];
  const goals = metas && metas.length ? metas : [];

  const raw = await ai.ask({ system: buildSystemPrompt(cats, goals), prompt: clean, maxTokens: 700, history });
  if (!raw) return null;
  const json = ai.extractJson(raw);
  if (!json || !Array.isArray(json.acciones)) return null;

  return json.acciones.map((a) => sanitizeAccion(a, cats)).filter(Boolean);
}

module.exports = { aiParseMessage };
