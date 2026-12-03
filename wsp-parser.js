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

function guessCategory(normalizedText) {
  for (const rule of CATEGORY_RULES) {
    if (rule.words.some((w) => normalizedText.includes(normalize(w)))) return rule.category;
  }
  return 'Otros';
}

function guessTipo(normalizedText) {
  return INGRESO_WORDS.some((w) => normalizedText.includes(normalize(w))) ? 'ingreso' : 'gasto';
}

/**
 * @param {string} text mensaje tal cual lo mandó la persona por WhatsApp
 * @returns {{amount:number, category:string, description:string}|null}
 */
function parseMessage(text) {
  const clean = (text || '').trim();
  if (!clean) return null;
  const amount = extractAmount(clean);
  if (amount === null) return null;

  const normalized = normalize(clean);
  const tipo = guessTipo(normalized);
  const category = guessCategory(normalized);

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
