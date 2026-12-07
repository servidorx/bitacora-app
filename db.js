// db.js — capa de datos. Local (sin DATABASE_URL) usa node:sqlite, incluido en
// Node 22+, para correr sin instalar un motor de base de datos aparte. En
// producción (Render, con DATABASE_URL seteada) usa Postgres vía `pg`. El resto
// de la app (server.js, frontend) no sabe ni le importa cuál de las dos está
// activa: siempre llama a db.get/db.all/db.run con placeholders "?".
'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const usingPostgres = !!process.env.DATABASE_URL;

// Categorías de gasto con las que arranca cada hogar nuevo (después, cada
// hogar las puede renombrar, borrar o agregar las suyas — ver /api/categories
// en server.js). "Ingreso" queda afuera a propósito: es una categoría
// reservada que la propia app le pone a todos los ingresos, no una que el
// usuario elija.
const DEFAULT_CATEGORIES = ['Vivienda', 'Supermercado', 'Transporte', 'Salud', 'Servicios', 'Ocio', 'Otros'];

const SCHEMA_SQLITE = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    initial TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS households (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('individual','pareja')),
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS household_members (
    household_id INTEGER NOT NULL REFERENCES households(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (household_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    name TEXT NOT NULL,
    note TEXT,
    balance REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    account_id INTEGER REFERENCES accounts(id),
    owner_user_id INTEGER REFERENCES users(id),
    amount REAL NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    name TEXT NOT NULL,
    closing_day INTEGER NOT NULL,
    due_day INTEGER NOT NULL,
    statement_total REAL NOT NULL DEFAULT 0,
    minimum_payment REAL,
    paid INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS meetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    title TEXT NOT NULL,
    when_at TEXT NOT NULL,
    notes TEXT,
    remind_offset_minutes INTEGER,
    notified INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    text TEXT NOT NULL,
    due_date TEXT,
    done INTEGER NOT NULL DEFAULT 0,
    remind_offset_minutes INTEGER,
    notified INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS budgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    category TEXT NOT NULL,
    monthly_limit REAL NOT NULL,
    UNIQUE (household_id, category)
  );

  CREATE TABLE IF NOT EXISTS recurring_expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    day_of_month INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    last_notified_month TEXT
  );

  CREATE TABLE IF NOT EXISTS net_worth_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    month_key TEXT NOT NULL,
    patrimonio REAL NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (household_id, month_key)
  );

  -- Historial corto de la charla por WhatsApp (por usuario), solo para
  -- darle contexto a la IA entre mensajes seguidos ("¿y la semana pasada?"
  -- después de preguntar algo) — no es un registro completo, se poda solo
  -- a los últimos mensajes por usuario (ver trimWspHistory en server.js).
  CREATE TABLE IF NOT EXISTS wsp_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wsp_messages_user ON wsp_messages(user_id);

  -- Claves de idempotencia de entregas del webhook de WhatsApp ya procesadas
  -- (ver markWebhookEventSeen en server.js): evita cargar el mismo gasto dos
  -- veces cuando Kapso reintenta la entrega (por ejemplo, si el servicio
  -- tardó en responder por estar "dormido"). Se podan solas, no hace falta
  -- guardar más que un par de días.
  CREATE TABLE IF NOT EXISTS wsp_webhook_events (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  -- Categorías de gasto propias de cada hogar (antes eran una lista fija
  -- compartida por toda la app). "position" define el orden en los
  -- desplegables del panel; una categoría nueva se agrega al final.
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    UNIQUE (household_id, name)
  );

  -- Metas de ahorro (Fase 3): el progreso se alimenta a mano con "aportes"
  -- (savings_contributions) que vos cargás, ninguna meta está atada al saldo
  -- de una cuenta. "current_amount" nunca se guarda como columna — siempre se
  -- calcula como la suma de sus aportes, para que nunca se pueda desincronizar.
  CREATE TABLE IF NOT EXISTS savings_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    name TEXT NOT NULL,
    target_amount REAL NOT NULL,
    target_date TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS savings_contributions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL REFERENCES savings_goals(id),
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    amount REAL NOT NULL,
    description TEXT,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

// Misma forma que la de SQLite, en dialecto Postgres: SERIAL en vez de
// AUTOINCREMENT, DOUBLE PRECISION en vez de REAL. "done"/"paid" se dejan como
// INTEGER 0/1 a propósito, para no tocar la lógica que ya hace "1 - done" etc.
const SCHEMA_POSTGRES = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    initial TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS households (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('individual','pareja')),
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS household_members (
    household_id INTEGER NOT NULL REFERENCES households(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (household_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    name TEXT NOT NULL,
    note TEXT,
    balance DOUBLE PRECISION NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    account_id INTEGER REFERENCES accounts(id),
    owner_user_id INTEGER REFERENCES users(id),
    amount DOUBLE PRECISION NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cards (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    name TEXT NOT NULL,
    closing_day INTEGER NOT NULL,
    due_day INTEGER NOT NULL,
    statement_total DOUBLE PRECISION NOT NULL DEFAULT 0,
    minimum_payment DOUBLE PRECISION,
    paid INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS meetings (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    title TEXT NOT NULL,
    when_at TEXT NOT NULL,
    notes TEXT,
    remind_offset_minutes INTEGER,
    notified INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    text TEXT NOT NULL,
    due_date TEXT,
    done INTEGER NOT NULL DEFAULT 0,
    remind_offset_minutes INTEGER,
    notified INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS budgets (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    category TEXT NOT NULL,
    monthly_limit DOUBLE PRECISION NOT NULL,
    UNIQUE (household_id, category)
  );

  CREATE TABLE IF NOT EXISTS recurring_expenses (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL,
    day_of_month INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    last_notified_month TEXT
  );

  CREATE TABLE IF NOT EXISTS net_worth_snapshots (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    month_key TEXT NOT NULL,
    patrimonio DOUBLE PRECISION NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (household_id, month_key)
  );

  CREATE TABLE IF NOT EXISTS wsp_messages (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wsp_messages_user ON wsp_messages(user_id);

  CREATE TABLE IF NOT EXISTS wsp_webhook_events (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS categories (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    UNIQUE (household_id, name)
  );

  CREATE TABLE IF NOT EXISTS savings_goals (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    name TEXT NOT NULL,
    target_amount DOUBLE PRECISION NOT NULL,
    target_date TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS savings_contributions (
    id SERIAL PRIMARY KEY,
    goal_id INTEGER NOT NULL REFERENCES savings_goals(id),
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    amount DOUBLE PRECISION NOT NULL,
    description TEXT,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

// Columnas agregadas después del diseño original de las tablas, en orden en
// que se fueron sumando. Mismo formato para Postgres y SQLite.
const SCHEMA_MIGRATIONS = [
  ['users', 'phone TEXT'],
  ['users', 'wsp_link_code TEXT'],
  ['meetings', 'remind_offset_minutes INTEGER'],
  ['meetings', 'notified INTEGER NOT NULL DEFAULT 0'],
  ['reminders', 'remind_offset_minutes INTEGER'],
  ['reminders', 'notified INTEGER NOT NULL DEFAULT 0'],
  // Insights con IA: un resumen corto por hogar (se regenera ~1 vez por día) y,
  // si hay algo que amerita avisar antes, una alerta aparte. Las columnas
  // last_weekly_at / last_monthly_at evitan mandar el resumen por WhatsApp más
  // de una vez por semana/mes.
  ['households', 'insight_text TEXT'],
  ['households', 'insight_alert TEXT'],
  ['households', 'insight_at TEXT'],
  ['households', 'last_weekly_at TEXT'],
  ['households', 'last_monthly_at TEXT'],
  // Avisos proactivos de presupuesto: en qué mes (YYYY-MM) ya se avisó que se
  // pasó el tope de esa categoría, para no mandar el mismo aviso de nuevo con
  // cada gasto que se cargue después dentro del mismo mes.
  ['budgets', 'alerted_month TEXT'],
  // Recordatorio automático de vencimiento de tarjetas: en qué mes (YYYY-MM)
  // ya se avisó, para no repetir el aviso en cada chequeo periódico dentro
  // del mismo mes (ver checkCardDueDates en server.js).
  ['cards', 'last_due_notified_month TEXT'],
];

let impl;

// Los hogares creados antes de que existiera esta tabla (cualquier hogar ya
// en producción) no tienen ninguna fila acá todavía. Se corre en cada
// arranque — es barata y no hace nada si ya tienen categorías — para que
// ningún hogar viejo se quede sin categorías y, con eso, sin poder cargar
// gastos por el bot ni usar presupuestos/recurrentes.
async function backfillDefaultCategories() {
  const households = await impl.all(
    'SELECT h.id FROM households h WHERE NOT EXISTS (SELECT 1 FROM categories c WHERE c.household_id = h.id)'
  );
  for (const h of households) {
    for (let i = 0; i < DEFAULT_CATEGORIES.length; i++) {
      await impl.run('INSERT INTO categories (household_id, name, position) VALUES (?, ?, ?)', [
        h.id,
        DEFAULT_CATEGORIES[i],
        i,
      ]);
    }
  }
  return households.length;
}

if (usingPostgres) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  function toPgSql(sql) {
    let i = 0;
    return sql.replace(/\?/g, () => `$${++i}`);
  }

  // household_members es la única tabla sin columna "id" (su clave primaria
  // es compuesta): el run() de abajo agrega "RETURNING id" a todo INSERT para
  // poder devolver lastInsertRowid, así que esta tabla queda afuera de esa regla.
  const NO_ID_TABLES = ['household_members'];

  impl = {
    async init() {
      await pool.query(SCHEMA_POSTGRES);
      // Migraciones chicas: agregan columnas solo si todavía no existen, así es
      // seguro correrlas contra una base ya en uso (vinculación con WhatsApp,
      // y después, avisos configurables por WhatsApp en reuniones/recordatorios).
      for (const [table, col] of SCHEMA_MIGRATIONS) {
        await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col}`);
      }
      await backfillDefaultCategories();
    },
    async get(sql, params = []) {
      const r = await pool.query(toPgSql(sql), params);
      return r.rows[0];
    },
    async all(sql, params = []) {
      const r = await pool.query(toPgSql(sql), params);
      return r.rows;
    },
    async run(sql, params = []) {
      let finalSql = sql.trim().replace(/;\s*$/, '');
      const isInsert = /^INSERT/i.test(finalSql);
      const targetsNoIdTable = NO_ID_TABLES.some((t) => new RegExp(`INTO\\s+${t}\\b`, 'i').test(finalSql));
      if (isInsert && !targetsNoIdTable && !/RETURNING/i.test(finalSql)) finalSql += ' RETURNING id';
      const r = await pool.query(toPgSql(finalSql), params);
      return { lastInsertRowid: r.rows[0] ? r.rows[0].id : undefined, changes: r.rowCount };
    },
  };
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DB_PATH = path.join(__dirname, 'bitacora.db');
  const sqliteDb = new DatabaseSync(DB_PATH);

  impl = {
    async init() {
      sqliteDb.exec(SCHEMA_SQLITE);
      // Mismo propósito que en Postgres, pero SQLite no tiene "ADD COLUMN IF
      // NOT EXISTS" — se intenta y se ignora el error si ya existe.
      for (const [table, col] of SCHEMA_MIGRATIONS) {
        try {
          sqliteDb.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
        } catch (err) {
          if (!/duplicate column name/i.test(err.message)) throw err;
        }
      }
      await backfillDefaultCategories();
    },
    async get(sql, params = []) {
      return sqliteDb.prepare(sql).get(...params);
    },
    async all(sql, params = []) {
      return sqliteDb.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      const r = sqliteDb.prepare(sql).run(...params);
      return { lastInsertRowid: r.lastInsertRowid, changes: r.changes };
    },
  };
}

function inviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

// --- seed de demo, solo si la base está vacía, para poder probar sin cargar nada a mano ---
async function seedIfEmpty() {
  const row = await impl.get('SELECT COUNT(*) AS n FROM users');
  if (Number(row.n) > 0) return;

  const now = new Date().toISOString();
  const luId = (
    await impl.run(
      'INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)',
      ['lu@demo.local', bcrypt.hashSync('demo1234', 10), 'Lu', 'L', now]
    )
  ).lastInsertRowid;
  const nicoId = (
    await impl.run(
      'INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)',
      ['nico@demo.local', bcrypt.hashSync('demo1234', 10), 'Nico', 'N', now]
    )
  ).lastInsertRowid;

  const hh = (
    await impl.run('INSERT INTO households (name, type, invite_code, created_at) VALUES (?, ?, ?, ?)', [
      'Lu & Nico',
      'pareja',
      inviteCode(),
      now,
    ])
  ).lastInsertRowid;

  await impl.run('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)', [hh, luId]);
  await impl.run('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)', [hh, nicoId]);

  for (let i = 0; i < DEFAULT_CATEGORIES.length; i++) {
    await impl.run('INSERT INTO categories (household_id, name, position) VALUES (?, ?, ?)', [hh, DEFAULT_CATEGORIES[i], i]);
  }

  const accShared = (
    await impl.run('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, ?)', [
      hh,
      null,
      'Cuenta compartida',
      'Alquiler y gastos comunes',
      185000,
    ])
  ).lastInsertRowid;
  const accLu = (
    await impl.run('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, ?)', [
      hh,
      luId,
      'Mercado Pago · Lu',
      'Cuenta personal',
      92400,
    ])
  ).lastInsertRowid;
  const accNico = (
    await impl.run('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, ?)', [
      hh,
      nicoId,
      'Mercado Pago · Nico',
      'Cuenta personal',
      64900,
    ])
  ).lastInsertRowid;
  await impl.run('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, ?)', [
    hh,
    null,
    'Efectivo compartido',
    'En el cajón de casa',
    30000,
  ]);

  const tx = async (accId, ownerId, amount, category, description, date) =>
    impl.run(
      `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [hh, accId, ownerId, amount, category, description, date, now]
    );
  await tx(accLu, luId, 1450000, 'Ingreso', 'Sueldo Lu', '2026-12-01');
  await tx(accNico, nicoId, 1280000, 'Ingreso', 'Sueldo Nico', '2026-12-01');
  await tx(accShared, null, -650000, 'Vivienda', 'Alquiler', '2026-12-02');
  await tx(accShared, null, -85000, 'Supermercado', 'Supermercado de la semana', '2026-12-02');
  await tx(accNico, nicoId, -28000, 'Transporte', 'Nafta', '2026-12-02');
  await tx(accLu, luId, -14500, 'Salud', 'Farmacia', '2026-12-02');

  const card = async (ownerId, name, closingDay, dueDay, total, min, paid) =>
    impl.run(
      `INSERT INTO cards (household_id, owner_user_id, name, closing_day, due_day, statement_total, minimum_payment, paid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [hh, ownerId, name, closingDay, dueDay, total, min, paid]
    );
  await card(luId, 'Visa · Lu', 25, 10, 210000, 42000, 0);
  await card(nicoId, 'Mastercard · Nico', 28, 12, 170000, 34000, 0);
  await card(null, 'Visa compartida', 20, 5, 380000, null, 1);

  const meet = async (ownerId, title, when, notes) =>
    impl.run('INSERT INTO meetings (household_id, owner_user_id, title, when_at, notes) VALUES (?, ?, ?, ?, ?)', [
      hh,
      ownerId,
      title,
      when,
      notes,
    ]);
  await meet(luId, 'Reunión con la contadora', '2026-12-03T18:00', 'Monotributo');
  await meet(null, 'Turno en la escribanía', '2026-12-06T10:00', 'Refinanciación del crédito');
  await meet(null, 'Cumpleaños de la mamá de Nico', '2026-12-11T20:00', 'Cena en su casa');

  const rem = async (ownerId, text, due, done) =>
    impl.run('INSERT INTO reminders (household_id, owner_user_id, text, due_date, done) VALUES (?, ?, ?, ?, ?)', [
      hh,
      ownerId,
      text,
      due,
      done,
    ]);
  await rem(null, 'Pagar expensas antes del 10/12', '2026-12-10', 0);
  await rem(nicoId, 'Renovar el seguro del auto', '2026-12-15', 0);
  await rem(null, 'Confirmar asistencia a la boda de Caro', null, 1);
  await rem(null, 'Armar el presupuesto de enero', null, 0);

  const goalViaje = (
    await impl.run('INSERT INTO savings_goals (household_id, name, target_amount, target_date, created_at) VALUES (?, ?, ?, ?, ?)', [
      hh,
      'Viaje a Bariloche',
      300000,
      '2027-01-15',
      now,
    ])
  ).lastInsertRowid;
  const contrib = async (goalId, ownerId, amount, description, date) =>
    impl.run(
      'INSERT INTO savings_contributions (goal_id, household_id, owner_user_id, amount, description, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [goalId, hh, ownerId, amount, description, date, now]
    );
  await contrib(goalViaje, luId, 50000, 'Primer aporte', '2026-11-05');
  await contrib(goalViaje, nicoId, 30000, null, '2026-11-20');

  console.log('Seed de demo cargado: lu@demo.local / nico@demo.local, contraseña demo1234');
}

module.exports = {
  usingPostgres,
  init: impl.init,
  get: impl.get,
  all: impl.all,
  run: impl.run,
  inviteCode,
  seedIfEmpty,
  DEFAULT_CATEGORIES,
};
