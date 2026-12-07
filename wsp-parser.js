// wsp-parser.js — interpreta un mensaje de WhatsApp en lenguaje libre y trata
// de sacar un movimiento (monto, categoría, descripción). Es deliberadamente
// simple (reglas + palabras clave, sin IA) para no sumar otro costo por
// mensaje en esta primera versión. Si el monto no se puede reconocer,
// devuelve null y el webhook responde pidiendo que lo reformule.
'use strict';

const INGRESO_WORDS = [
  'cobre', 'cobré', 'cobro', 'cobrо',
  'ingreso', 'ingresó', 'ingreso de',
  'me pagaron', 'me paga', 'sueldo', 'deposito', 'depósito', 'deposité', 'deposito de',
  'transferencia recibida', 'me transfirieron',
];

// Palabras que sugieren que el mensaje es un aporte a una meta de ahorro
// (Fase 3) y no un gasto común. Se exige además que el mensaje mencione el
// nombre de una meta real del hogar (ver matchGoal) — si no, nunca se
// interpreta como aporte, para no confundir un gasto cualquiera con un
// aporte solo porque dice "ahorré" o "guardé".
const APORTE_WORDS = [
  'meta', 'ahorro', 'ahorre', 'ahorré', 'aporte', 'aporté', 'aporto',
  'junte', 'junté', 'guarde', 'guardé', 'puse',
];

const CATEGORY_RULES = [
  { category: 'Vivienda', words: ['alquiler', 'expensas', 'expensa'] },
  { category: 'Supermercado', words: ['super', 'supermercado', 'almacen', 'almacén', 'verduleria', 'verdulería', 'comida', 'almuerzo', 'cena', 'delivery', 'rappi', 'pedidosya'] },
  { category: 'Transporte', words: ['nafta', 'uber', 'cabify', 'taxi', 'sube', 'colectivo', 'subte', 'peaje'] },
  { category: 'Salud', words: ['farmacia', 'medico', 'médico', 'terapia', 'psicologa', 'psicóloga', 'psicologo', 'psicólogo', 'obra social', 'dentista'] },
  { category: 'Servicios', words: ['luz', 'gas', 'agua', 'internet', 'telefono', 'teléfono', 'celular', 'wifi', 'netflix', 'spotify'] },
  { category: 'Ocio', words: ['cine', 'bar', 'birra', 'salida', 'restaurante', 'boliche', 'show', 'recital'] },
  { category: 'Ingreso', words: INGRESO_WORDS },
];

function normalize(s) {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, ''); // saca acentos para comparar más fácil
}

const AMOUNT_RE = /\$?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/;

function extractAmount(text) {
  // Busca números como "45000", "45.000", "45,000", "45000.50", con o sin "$"
  // adelante. Se queda con el primero que aparece. La rama con puntos/comas de
  // miles va primero (exige al menos un grupo) para no cortar un número
  // largo sin separadores en sus primeros 3 dígitos.
  const match = text.match(AMOUNT_RE);
  if (!match) return null;
  let raw = match[1];
  // Si tiene un separador de miles tipo "45.000" o "45,000" (grupos de 3
  // dígitos), lo tratamos como miles; si no, como decimal.
  const thousandsPattern = /^\d{1,3}([.,]\d{3})+$/;
  if (thousandsPattern.test(raw)) {
    raw = raw.replace(/[.,]/g, '');
  } else {
    raw = raw.replace(',', '.');
  }
  const n = Number(raw);
  if (!n || n <= 0) return null;
  return Math.round(n);
}

// Las reglas de arriba apuntan a los nombres de categoría de siempre
// (Vivienda, Supermercado, etc.), pero cada hogar las puede haber renombrado
// o borrado (ver /api/categories en server.js). Si la que adivinó esta regla
// ya no existe para ese hogar, cae a "Otros" (o a la que haga de "Otros" en
// su lista, o a la última que tengan) en vez de guardar una categoría que no
// está en sus desplegables.
function resolveCategoryForHousehold(guessed, categorias) {
  if (!categorias || categorias.length === 0) return guessed;
  if (categorias.includes(guessed)) return guessed;
  const otros = categorias.find((c) => c.toLowerCase() === 'otros');
  return otros || categorias[categorias.length - 1];
}

function guessCategory(normalizedText) {
  for (const rule of CATEGORY_RULES) {
    if (rule.words.some((w) => normalizedText.includes(normalize(w)))) return rule.category;
  }
  return 'Otros';
}

function guessTipo(normalizedText) {
  return INGRESO_WORDS.some((w) => normalizedText.includes(normalize(w))) ? 'ingreso' : 'gasto';
}

function guessIsAporte(normalizedText) {
  return APORTE_WORDS.some((w) => normalizedText.includes(normalize(w)));
}

// Busca si el mensaje menciona el nombre de alguna meta de ahorro del hogar.
// Se prueban primero los nombres más largos para no hacer un match parcial
// de una meta corta que resulte ser substring de otra más específica.
function matchGoal(normalizedText, metas) {
  if (!metas || !metas.length) return null;
  const sorted = [...metas].sort((a, b) => b.length - a.length);
  for (const m of sorted) {
    const nm = normalize(m);
    if (nm && normalizedText.includes(nm)) return m;
  }
  return null;
}

/**
 * @param {string} text mensaje tal cual lo mandó la persona por WhatsApp
 * @param {string[]} [categorias] categorías de gasto propias del hogar; si no
 *   se pasa, se usa la categoría adivinada tal cual (sirve para no romper
 *   usos viejos/de test que no la necesitan).
 * @param {string[]} [metas] nombres de las metas de ahorro propias del hogar
 *   (ver /api/goals en server.js); si no se pasa, nunca se interpreta un
 *   mensaje como aporte a una meta.
 * @returns {{amount:number, category:string, description:string}|{tipo:'aporte_meta', amount:number, meta:string, description:string}|null}
 */
function parseMessage(text, categorias, metas) {
  const clean = (text || '').trim();
  if (!clean) return null;
  const amount = extractAmount(clean);
  if (amount === null) return null;

  const normalized = normalize(clean);

  if (guessIsAporte(normalized)) {
    const goalName = matchGoal(normalized, metas);
    if (goalName) {
      const description = clean
        .replace(AMOUNT_RE, '')
        .replace(/\s{2,}/g, ' ')
        .trim() || goalName;
      return { tipo: 'aporte_meta', amount, meta: goalName, description };
    }
  }

  const tipo = guessTipo(normalized);
  const guessed = guessCategory(normalized);
  const category = tipo === 'ingreso' ? 'Ingreso' : resolveCategoryForHousehold(guessed, categorias);

  // La descripción es el mensaje sin el número ni el signo $, para no
  // repetir el monto en el texto.
  const description = clean
    .replace(AMOUNT_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || category;

  return {
    amount: tipo === 'gasto' ? -amount : amount,
    category,
    description,
  };
}

module.exports = { parseMessage };
