// db.js — capa de datos. Usa node:sqlite (incluido en Node 22+) para que el
// proyecto corra local sin instalar un motor de base de datos aparte.
// En Render, este archivo es el único que habría que cambiar por una versión
// con `pg` (Postgres) — el resto de la app (rutas, frontend) queda igual.
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const DB_PATH = path.join(__dirname, 'bitacora.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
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
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id INTEGER NOT NULL REFERENCES households(id),
    owner_user_id INTEGER REFERENCES users(id),
    text TEXT NOT NULL,
    due_date TEXT,
    done INTEGER NOT NULL DEFAULT 0
  );
`);

function inviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

// --- seed de demo, solo si la base está vacía, para poder probar sin cargar nada a mano ---
function seedIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return;

  const now = new Date().toISOString();
  const insUser = db.prepare(
    'INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const luId = insUser.run('lu@demo.local', bcrypt.hashSync('demo1234', 10), 'Lu', 'L', now).lastInsertRowid;
  const nicoId = insUser.run('nico@demo.local', bcrypt.hashSync('demo1234', 10), 'Nico', 'N', now).lastInsertRowid;

  const hh = db
    .prepare('INSERT INTO households (name, type, invite_code, created_at) VALUES (?, ?, ?, ?)')
    .run('Lu & Nico', 'pareja', inviteCode(), now).lastInsertRowid;

  const insMember = db.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)');
  insMember.run(hh, luId);
  insMember.run(hh, nicoId);

  const insAcc = db.prepare(
    'INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, ?)'
  );
  const accShared = insAcc.run(hh, null, 'Cuenta compartida', 'Alquiler y gastos comunes', 185000).lastInsertRowid;
  const accLu = insAcc.run(hh, luId, 'Mercado Pago · Lu', 'Cuenta personal', 92400).lastInsertRowid;
  const accNico = insAcc.run(hh, nicoId, 'Mercado Pago · Nico', 'Cuenta personal', 64900).lastInsertRowid;
  insAcc.run(hh, null, 'Efectivo compartido', 'En el cajón de casa', 30000);

  const insTx = db.prepare(
    `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insTx.run(hh, accLu, luId, 1450000, 'Ingreso', 'Sueldo Lu', '2026-12-01', now);
  insTx.run(hh, accNico, nicoId, 1280000, 'Ingreso', 'Sueldo Nico', '2026-12-01', now);
  insTx.run(hh, accShared, null, -650000, 'Vivienda', 'Alquiler', '2026-12-02', now);
  insTx.run(hh, accShared, null, -85000, 'Supermercado', 'Supermercado de la semana', '2026-12-02', now);
  insTx.run(hh, accNico, nicoId, -28000, 'Transporte', 'Nafta', '2026-12-02', now);
  insTx.run(hh, accLu, luId, -14500, 'Salud', 'Farmacia', '2026-12-02', now);

  const insCard = db.prepare(
    `INSERT INTO cards (household_id, owner_user_id, name, closing_day, due_day, statement_total, minimum_payment, paid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insCard.run(hh, luId, 'Visa · Lu', 25, 10, 210000, 42000, 0);
  insCard.run(hh, nicoId, 'Mastercard · Nico', 28, 12, 170000, 34000, 0);
  insCard.run(hh, null, 'Visa compartida', 20, 5, 380000, null, 1);

  const insMeet = db.prepare(
    'INSERT INTO meetings (household_id, owner_user_id, title, when_at, notes) VALUES (?, ?, ?, ?, ?)'
  );
  insMeet.run(hh, luId, 'Reunión con la contadora', '2026-12-03T18:00', 'Monotributo');
  insMeet.run(hh, null, 'Turno en la escribanía', '2026-12-06T10:00', 'Refinanciación del crédito');
  insMeet.run(hh, null, 'Cumpleaños de la mamá de Nico', '2026-12-11T20:00', 'Cena en su casa');

  const insRem = db.prepare(
    'INSERT INTO reminders (household_id, owner_user_id, text, due_date, done) VALUES (?, ?, ?, ?, ?)'
  );
  insRem.run(hh, null, 'Pagar expensas antes del 10/12', '2026-12-10', 0);
  insRem.run(hh, nicoId, 'Renovar el seguro del auto', '2026-12-15', 0);
  insRem.run(hh, null, 'Confirmar asistencia a la boda de Caro', null, 1);
  insRem.run(hh, null, 'Armar el presupuesto de enero', null, 0);

  console.log('Seed de demo cargado: lu@demo.local / nico@demo.local, contraseña demo1234');
}

module.exports = { db, inviteCode, seedIfEmpty };
