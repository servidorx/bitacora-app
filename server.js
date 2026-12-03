'use strict';
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('node:path');
const { db, inviteCode, seedIfEmpty } = require('./db');

seedIfEmpty();

const app = express();
app.use(express.json());
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'solo-para-desarrollo-local-cambiar-en-produccion',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax' }, // en producción (Render, https): agregar secure: true
  })
);
app.use(express.static(path.join(__dirname, 'public')));

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'No autenticado' });
  next();
}

function currentHousehold(userId) {
  return db
    .prepare(
      `SELECT h.* FROM households h
       JOIN household_members m ON m.household_id = h.id
       WHERE m.user_id = ? LIMIT 1`
    )
    .get(userId);
}

function membersOf(householdId) {
  return db
    .prepare(
      `SELECT u.id, u.display_name, u.initial FROM users u
       JOIN household_members m ON m.user_id = u.id
       WHERE m.household_id = ?`
    )
    .all(householdId);
}

// ---------- auth ----------

app.post('/api/signup', (req, res) => {
  const { email, password, display_name, household_name, household_type } = req.body || {};
  if (!email || !password || !display_name) {
    return res.status(400).json({ error: 'Faltan datos (email, password, display_name)' });
  }
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (exists) return res.status(409).json({ error: 'Ya existe una cuenta con ese email' });

  const now = new Date().toISOString();
  const hash = bcrypt.hashSync(password, 10);
  const initial = display_name.trim().charAt(0).toUpperCase() || '?';
  const userId = db
    .prepare('INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(email, hash, display_name, initial, now).lastInsertRowid;

  const hhId = db
    .prepare('INSERT INTO households (name, type, invite_code, created_at) VALUES (?, ?, ?, ?)')
    .run(household_name || `Hogar de ${display_name}`, household_type === 'pareja' ? 'pareja' : 'individual', inviteCode(), now)
    .lastInsertRowid;
  db.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)').run(hhId, userId);
  db.prepare('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, 0)').run(
    hhId,
    userId,
    'Mercado Pago',
    'Cuenta personal'
  );

  req.session.userId = userId;
  res.json({ ok: true });
});

app.post('/api/join', requireAuth, (req, res) => {
  // el usuario ya tiene un hogar propio (creado al registrarse); unirse a otro
  // con un código de invitación lo mueve a ese hogar compartido.
  const { invite_code } = req.body || {};
  const hh = db.prepare('SELECT * FROM households WHERE invite_code = ?').get((invite_code || '').toUpperCase());
  if (!hh) return res.status(404).json({ error: 'Código de invitación inválido' });
  db.prepare('UPDATE households SET type = ? WHERE id = ?').run('pareja', hh.id);
  const already = db
    .prepare('SELECT 1 FROM household_members WHERE household_id = ? AND user_id = ?')
    .get(hh.id, req.session.userId);
  if (!already) {
    db.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)').run(hh.id, req.session.userId);
  }
  res.json({ ok: true, household: hh.name });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email || '');
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Email o contraseña incorrectos' });
  }
  req.session.userId = user.id;
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT id, email, display_name, initial FROM users WHERE id = ?').get(req.session.userId);
  const hh = currentHousehold(req.session.userId);
  res.json({ user, household: hh ? { id: hh.id, name: hh.name, type: hh.type, invite_code: hh.invite_code } : null });
});

// ---------- panel ----------

app.get('/api/dashboard', requireAuth, (req, res) => {
  const hh = currentHousehold(req.session.userId);
  if (!hh) return res.status(404).json({ error: 'Sin hogar asociado' });
  const members = membersOf(hh.id);

  const accounts = db.prepare('SELECT * FROM accounts WHERE household_id = ?').all(hh.id);
  const patrimonio = accounts.reduce((s, a) => s + a.balance, 0);

  const txs = db
    .prepare('SELECT * FROM transactions WHERE household_id = ? ORDER BY occurred_at ASC, id ASC')
    .all(hh.id);
  const ingresos = txs.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const gastos = txs.filter((t) => t.amount < 0).reduce((s, t) => s + -t.amount, 0);

  const catMap = {};
  for (const t of txs) {
    if (t.amount >= 0) continue;
    catMap[t.category] = (catMap[t.category] || 0) + -t.amount;
  }
  const categorias = Object.entries(catMap)
    .map(([category, total]) => ({ category, total }))
    .sort((a, b) => b.total - a.total);

  const cards = db.prepare('SELECT * FROM cards WHERE household_id = ?').all(hh.id);
  const meetings = db.prepare('SELECT * FROM meetings WHERE household_id = ? ORDER BY when_at ASC').all(hh.id);
  const reminders = db.prepare('SELECT * FROM reminders WHERE household_id = ? ORDER BY done ASC, due_date ASC').all(hh.id);

  res.json({
    household: { id: hh.id, name: hh.name, type: hh.type, invite_code: hh.invite_code },
    members,
    accounts,
    patrimonio,
    cashflow: { ingresos, gastos, balance: ingresos - gastos },
    movimientos: txs.slice(-12).reverse(),
    categorias,
    cards,
    meetings,
    reminders,
  });
});

app.post('/api/transactions', requireAuth, (req, res) => {
  const hh = currentHousehold(req.session.userId);
  const { account_id, owner_user_id, amount, category, description, occurred_at } = req.body || {};
  if (!amount || !category || !description || !occurred_at) {
    return res.status(400).json({ error: 'Faltan datos (amount, category, description, occurred_at)' });
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(hh.id, account_id || null, owner_user_id || null, amount, category, description, occurred_at, now);
  if (account_id) {
    db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').run(amount, account_id);
  }
  res.json({ ok: true });
});

app.post('/api/reminders', requireAuth, (req, res) => {
  const hh = currentHousehold(req.session.userId);
  const { text, due_date, owner_user_id } = req.body || {};
  if (!text) return res.status(400).json({ error: 'Falta el texto del recordatorio' });
  db.prepare('INSERT INTO reminders (household_id, owner_user_id, text, due_date, done) VALUES (?, ?, ?, ?, 0)').run(
    hh.id,
    owner_user_id || null,
    text,
    due_date || null
  );
  res.json({ ok: true });
});

app.post('/api/reminders/:id/toggle', requireAuth, (req, res) => {
  db.prepare('UPDATE reminders SET done = 1 - done WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Bitácora (local) escuchando en http://localhost:${PORT}`);
});
