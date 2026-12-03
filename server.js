'use strict';
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('node:path');
const db = require('./db');

const inProd = db.usingPostgres;

const app = express();

async function start() {
  await db.init();
  await db.seedIfEmpty();

  if (inProd) {
    // Render corre detrás de un proxy TLS: sin esto, express-session nunca ve
    // la conexión como "https" y las cookies secure no se guardarían.
    app.set('trust proxy', 1);
  }

  let sessionStore;
  if (inProd) {
    const PgSession = require('connect-pg-simple')(session);
    sessionStore = new PgSession({
      conString: process.env.DATABASE_URL,
      createTableIfMissing: true,
    });
  }

  app.use(express.json());
  app.use(
    session({
      store: sessionStore,
      secret: process.env.SESSION_SECRET || 'solo-para-desarrollo-local-cambiar-en-produccion',
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', secure: inProd },
    })
  );
  app.use(express.static(path.join(__dirname, 'public')));

  function requireAuth(req, res, next) {
    if (!req.session.userId) return res.status(401).json({ error: 'No autenticado' });
    next();
  }

  async function currentHousehold(userId) {
    return db.get(
      `SELECT h.* FROM households h
       JOIN household_members m ON m.household_id = h.id
       WHERE m.user_id = ? LIMIT 1`,
      [userId]
    );
  }

  async function membersOf(householdId) {
    return db.all(
      `SELECT u.id, u.display_name, u.initial FROM users u
       JOIN household_members m ON m.user_id = u.id
       WHERE m.household_id = ?`,
      [householdId]
    );
  }

  // ---------- auth ----------

  app.post('/api/signup', async (req, res, next) => {
    try {
      const { email, password, display_name, household_name, household_type } = req.body || {};
      if (!email || !password || !display_name) {
        return res.status(400).json({ error: 'Faltan datos (email, password, display_name)' });
      }
      const exists = await db.get('SELECT id FROM users WHERE email = ?', [email]);
      if (exists) return res.status(409).json({ error: 'Ya existe una cuenta con ese email' });

      const now = new Date().toISOString();
      const hash = bcrypt.hashSync(password, 10);
      const initial = display_name.trim().charAt(0).toUpperCase() || '?';
      const userId = (
        await db.run(
          'INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)',
          [email, hash, display_name, initial, now]
        )
      ).lastInsertRowid;

      const hhId = (
        await db.run('INSERT INTO households (name, type, invite_code, created_at) VALUES (?, ?, ?, ?)', [
          household_name || `Hogar de ${display_name}`,
          household_type === 'pareja' ? 'pareja' : 'individual',
          db.inviteCode(),
          now,
        ])
      ).lastInsertRowid;
      await db.run('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)', [hhId, userId]);
      await db.run('INSERT INTO accounts (household_id, owner_user_id, name, note, balance) VALUES (?, ?, ?, ?, 0)', [
        hhId,
        userId,
        'Mercado Pago',
        'Cuenta personal',
      ]);

      req.session.userId = userId;
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/join', requireAuth, async (req, res, next) => {
    try {
      // el usuario ya tiene un hogar propio (creado al registrarse); unirse a otro
      // con un código de invitación lo mueve a ese hogar compartido.
      const { invite_code } = req.body || {};
      const hh = await db.get('SELECT * FROM households WHERE invite_code = ?', [(invite_code || '').toUpperCase()]);
      if (!hh) return res.status(404).json({ error: 'Código de invitación inválido' });
      await db.run('UPDATE households SET type = ? WHERE id = ?', ['pareja', hh.id]);
      const already = await db.get('SELECT 1 FROM household_members WHERE household_id = ? AND user_id = ?', [
        hh.id,
        req.session.userId,
      ]);
      if (!already) {
        await db.run('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)', [hh.id, req.session.userId]);
      }
      res.json({ ok: true, household: hh.name });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/login', async (req, res, next) => {
    try {
      const { email, password } = req.body || {};
      const user = await db.get('SELECT * FROM users WHERE email = ?', [email || '']);
      if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
        return res.status(401).json({ error: 'Email o contraseña incorrectos' });
      }
      req.session.userId = user.id;
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/logout', (req, res) => {
    req.session.destroy(() => res.json({ ok: true }));
  });

  app.get('/api/me', requireAuth, async (req, res, next) => {
    try {
      const user = await db.get('SELECT id, email, display_name, initial FROM users WHERE id = ?', [req.session.userId]);
      const hh = await currentHousehold(req.session.userId);
      res.json({ user, household: hh ? { id: hh.id, name: hh.name, type: hh.type, invite_code: hh.invite_code } : null });
    } catch (err) {
      next(err);
    }
  });

  // ---------- panel ----------

  app.get('/api/dashboard', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      if (!hh) return res.status(404).json({ error: 'Sin hogar asociado' });
      const members = await membersOf(hh.id);

      const accounts = await db.all('SELECT * FROM accounts WHERE household_id = ?', [hh.id]);
      const patrimonio = accounts.reduce((s, a) => s + Number(a.balance), 0);

      const txs = await db.all('SELECT * FROM transactions WHERE household_id = ? ORDER BY occurred_at ASC, id ASC', [
        hh.id,
      ]);
      const ingresos = txs.filter((t) => t.amount > 0).reduce((s, t) => s + Number(t.amount), 0);
      const gastos = txs.filter((t) => t.amount < 0).reduce((s, t) => s + -Number(t.amount), 0);

      const catMap = {};
      for (const t of txs) {
        if (t.amount >= 0) continue;
        catMap[t.category] = (catMap[t.category] || 0) + -Number(t.amount);
      }
      const categorias = Object.entries(catMap)
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total);

      const cards = await db.all('SELECT * FROM cards WHERE household_id = ?', [hh.id]);
      const meetings = await db.all('SELECT * FROM meetings WHERE household_id = ? ORDER BY when_at ASC', [hh.id]);
      const reminders = await db.all('SELECT * FROM reminders WHERE household_id = ? ORDER BY done ASC, due_date ASC', [
        hh.id,
      ]);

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
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/transactions', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const { account_id, owner_user_id, amount, category, description, occurred_at } = req.body || {};
      if (!amount || !category || !description || !occurred_at) {
        return res.status(400).json({ error: 'Faltan datos (amount, category, description, occurred_at)' });
      }
      const now = new Date().toISOString();
      await db.run(
        `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [hh.id, account_id || null, owner_user_id || null, amount, category, description, occurred_at, now]
      );
      if (account_id) {
        await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [amount, account_id]);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reminders', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const { text, due_date, owner_user_id } = req.body || {};
      if (!text) return res.status(400).json({ error: 'Falta el texto del recordatorio' });
      await db.run('INSERT INTO reminders (household_id, owner_user_id, text, due_date, done) VALUES (?, ?, ?, ?, 0)', [
        hh.id,
        owner_user_id || null,
        text,
        due_date || null,
      ]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reminders/:id/toggle', requireAuth, async (req, res, next) => {
    try {
      await db.run('UPDATE reminders SET done = 1 - done WHERE id = ?', [req.params.id]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // handler de errores al final de todo: si algo de lo de arriba tira, que
  // devuelva un JSON prolijo en vez de colgar la respuesta.
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: 'Error interno del servidor' });
  });

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Bitácora escuchando en el puerto ${PORT} (${inProd ? 'Postgres' : 'SQLite local'})`);
  });
}

start().catch((err) => {
  console.error('No se pudo iniciar el servidor:', err);
  process.exit(1);
});
