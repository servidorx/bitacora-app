'use strict';
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('node:path');
const db = require('./db');
const wsp = require('./wsp');
const { parseMessage } = require('./wsp-parser');

const inProd = db.usingPostgres;

const app = express();

function money(n) {
  return (n < 0 ? '-$' : '$') + Math.abs(Math.round(n)).toLocaleString('es-AR');
}

function normalizePhone(p) {
  return String(p || '').replace(/[^\d]/g, '');
}

// ---------- avisos por WhatsApp de reuniones y recordatorios ----------
// Los <input type="datetime-local"> del panel no llevan huso horario
// ("2026-12-03T18:00"); como el usuario vive en Argentina pero el servidor de
// Render corre en UTC, hay que asumir explícitamente esa hora como -03:00 acá
// — si no, el aviso saldría 3 horas corrido.
function parseLocalAR(dt) {
  if (!dt) return null;
  let s = String(dt).trim();
  if (!s.includes('T')) return null; // sin hora, no se puede calcular un aviso
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const [datePart, timePart] = s.split('T');
    const colons = (timePart.match(/:/g) || []).length;
    s = `${datePart}T${colons >= 2 ? timePart : timePart + ':00'}-03:00`;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatWhenAR(d) {
  return d.toLocaleString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function phonesForNotify(householdId, ownerUserId) {
  if (ownerUserId) {
    const u = await db.get('SELECT phone FROM users WHERE id = ?', [ownerUserId]);
    return u && u.phone ? [u.phone] : [];
  }
  const rows = await db.all(
    `SELECT u.phone FROM users u JOIN household_members m ON m.user_id = u.id
     WHERE m.household_id = ? AND u.phone IS NOT NULL`,
    [householdId]
  );
  return rows.map((r) => r.phone).filter(Boolean);
}

async function notifyHousehold(householdId, ownerUserId, text) {
  const phones = await phonesForNotify(householdId, ownerUserId);
  if (phones.length === 0) {
    console.warn('[recordatorios] nadie con WhatsApp vinculado para avisar (hogar', householdId, '):', text);
    return { attempted: 0, ok: 0 };
  }
  let ok = 0;
  for (const phone of phones) {
    try {
      const success = await wsp.sendText(phone, text);
      if (success) {
        ok += 1;
        console.log('[recordatorios] avisado por WhatsApp a', phone);
      } else {
        console.error('[recordatorios] Kapso no confirmó el envío a', phone, '— revisá si ' + phone + ' le escribió al bot en las últimas 24hs (fuera de esa ventana, WhatsApp exige una plantilla aprobada para que el bot escriba primero).');
      }
    } catch (err) {
      console.error('[recordatorios] no se pudo avisar a', phone, err.message);
    }
  }
  return { attempted: phones.length, ok };
}

// Revisa reuniones y recordatorios con aviso por WhatsApp configurado y, a
// los que ya les llegó el momento, les avisa al dueño (o a todo el hogar si
// es compartido) y los marca como avisados para no repetir. Se corre sola
// cada 10 minutos mientras el servidor está despierto (ver start()) y además
// queda expuesta por /api/internal/check-reminders para poder dispararla
// desde afuera (por ejemplo un Cron Job de Render) si en algún momento hace
// falta más precisión de la que da el plan gratis, que duerme el servicio
// tras un rato sin tráfico.
async function checkReminders() {
  if (!wsp.configured()) return { skipped: true };
  const now = Date.now();
  let sent = 0;

  const reminders = await db.all(
    `SELECT * FROM reminders WHERE notified = 0 AND remind_offset_minutes IS NOT NULL AND due_date IS NOT NULL AND done = 0`
  );
  for (const r of reminders) {
    const target = parseLocalAR(r.due_date);
    if (!target) {
      await db.run('UPDATE reminders SET notified = 1 WHERE id = ?', [r.id]);
      continue;
    }
    const fireAt = target.getTime() - Number(r.remind_offset_minutes) * 60000;
    if (now < fireAt) continue;
    console.log(`[recordatorios] recordatorio #${r.id} venció su aviso, notificando…`);
    await notifyHousehold(r.household_id, r.owner_user_id, `🔔 Recordatorio: ${r.text} (vence ${formatWhenAR(target)})`);
    await db.run('UPDATE reminders SET notified = 1 WHERE id = ?', [r.id]);
    sent += 1;
  }

  const meetings = await db.all(
    `SELECT * FROM meetings WHERE notified = 0 AND remind_offset_minutes IS NOT NULL`
  );
  for (const m of meetings) {
    const target = parseLocalAR(m.when_at);
    if (!target) {
      await db.run('UPDATE meetings SET notified = 1 WHERE id = ?', [m.id]);
      continue;
    }
    const fireAt = target.getTime() - Number(m.remind_offset_minutes) * 60000;
    if (now < fireAt) continue;
    console.log(`[recordatorios] reunión #${m.id} venció su aviso, notificando…`);
    const suffix = m.notes ? ` (${m.notes})` : '';
    await notifyHousehold(m.household_id, m.owner_user_id, `🔔 ${m.title} — ${formatWhenAR(target)}${suffix}`);
    await db.run('UPDATE meetings SET notified = 1 WHERE id = ?', [m.id]);
    sent += 1;
  }

  if (sent > 0) console.log(`[recordatorios] chequeo terminado: ${sent} aviso(s) procesado(s).`);
  return { sent };
}

// ---------- límite de intentos de login ----------
// En memoria, por email — alcanza para un solo proceso (que es lo que hay en
// el plan gratis de Render). Si en algún momento corren varias instancias,
// esto habría que pasarlo a la base como las sesiones.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;
const loginAttempts = new Map(); // email -> { count, firstAt }

function isLoginLocked(email) {
  const entry = loginAttempts.get(email);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(email);
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function registerFailedLogin(email) {
  const entry = loginAttempts.get(email);
  if (!entry || Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.set(email, { count: 1, firstAt: Date.now() });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(email) {
  loginAttempts.delete(email);
}

setInterval(() => {
  const now = Date.now();
  for (const [email, entry] of loginAttempts) {
    if (now - entry.firstAt > LOGIN_WINDOW_MS) loginAttempts.delete(email);
  }
}, 60 * 60 * 1000).unref();

async function handleIncomingWhatsapp(item) {
  const message = item.message || {};
  const conversation = item.conversation || {};
  const sender = message.from || conversation.phone_number;
  if (!sender) return;

  if (message.type && message.type !== 'text') {
    await wsp.sendText(sender, 'Por ahora solo puedo leer mensajes de texto 🙂');
    return;
  }
  const body = message.text && message.text.body;
  if (!body) return;

  const phone = normalizePhone(sender);
  const user = await db.get('SELECT * FROM users WHERE phone = ?', [phone]);

  if (!user) {
    const code = body.trim().toUpperCase();
    const candidate = await db.get('SELECT * FROM users WHERE wsp_link_code = ?', [code]);
    if (candidate) {
      await db.run('UPDATE users SET phone = ?, wsp_link_code = NULL WHERE id = ?', [phone, candidate.id]);
      await wsp.sendText(
        sender,
        `¡Listo, ${candidate.display_name}! Tu WhatsApp quedó vinculado a tu Bitácora. De ahora en más escribime algo como "Gasté 5000 en nafta" y lo cargo solo.`
      );
    } else {
      await wsp.sendText(
        sender,
        'No te reconozco todavía. Entrá a tu panel de Bitácora, generá tu código de vinculación y mandámelo acá.'
      );
    }
    return;
  }

  const parsed = parseMessage(body);
  if (!parsed) {
    await wsp.sendText(
      sender,
      'No encontré un monto en ese mensaje. Probá algo como "Gasté 5000 en nafta" o "Cobré el sueldo 450000".'
    );
    return;
  }

  const hh = await db.get(
    `SELECT h.* FROM households h JOIN household_members m ON m.household_id = h.id WHERE m.user_id = ? LIMIT 1`,
    [user.id]
  );
  if (!hh) return;
  const myAccount = await db.get('SELECT * FROM accounts WHERE household_id = ? AND owner_user_id = ? LIMIT 1', [
    hh.id,
    user.id,
  ]);
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [hh.id, myAccount ? myAccount.id : null, user.id, parsed.amount, parsed.category, parsed.description, now.slice(0, 10), now]
  );
  if (myAccount) {
    await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [parsed.amount, myAccount.id]);
  }

  const tipoLabel = parsed.amount < 0 ? 'Gasto registrado' : 'Ingreso registrado';
  await wsp.sendText(sender, `✅ ${tipoLabel}: ${money(parsed.amount)} en ${parsed.category} (${parsed.description}).`);
}

async function handleWhatsappWebhookPayload(rawBody, eventHeader) {
  const payload = JSON.parse(rawBody.toString('utf8'));
  if (eventHeader && eventHeader !== 'whatsapp.message.received') return;
  const items = payload.batch ? payload.data || [] : [payload];
  for (const item of items) {
    await handleIncomingWhatsapp(item);
  }
}

async function start() {
  await db.init();
  await db.seedIfEmpty();

  // Chequeo periódico de avisos por WhatsApp (reuniones/recordatorios con
  // anticipación configurada). Corre cada 10 minutos mientras el proceso
  // está despierto, más una primera pasada corta después de arrancar.
  setTimeout(() => {
    checkReminders().catch((err) => console.error('[recordatorios] error en el chequeo inicial:', err));
  }, 15 * 1000).unref();
  setInterval(() => {
    checkReminders().catch((err) => console.error('[recordatorios] error en el chequeo periódico:', err));
  }, 10 * 60 * 1000).unref();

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

  // Este webhook necesita el body SIN parsear (para verificar la firma), así
  // que va con su propio parser "raw" y antes del express.json() global.
  app.post('/api/whatsapp/webhook', express.raw({ type: 'application/json' }), (req, res) => {
    const signature = req.get('X-Webhook-Signature');
    if (!wsp.verifySignature(req.body, signature)) {
      return res.status(401).send('firma inválida');
    }
    res.status(200).send('ok');
    handleWhatsappWebhookPayload(req.body, req.get('X-Webhook-Event')).catch((err) => {
      console.error('Error procesando webhook de WhatsApp:', err);
    });
  });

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
      const normEmail = (email || '').trim().toLowerCase();
      if (!normEmail || !password || !display_name) {
        return res.status(400).json({ error: 'Faltan datos (email, password, display_name)' });
      }
      const exists = await db.get('SELECT id FROM users WHERE email = ?', [normEmail]);
      if (exists) return res.status(409).json({ error: 'Ya existe una cuenta con ese email' });

      const now = new Date().toISOString();
      const hash = bcrypt.hashSync(password, 10);
      const initial = display_name.trim().charAt(0).toUpperCase() || '?';
      const userId = (
        await db.run(
          'INSERT INTO users (email, password_hash, display_name, initial, created_at) VALUES (?, ?, ?, ?, ?)',
          [normEmail, hash, display_name, initial, now]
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
        // Sale de cualquier otro hogar en el que estuviera (el que se crea
        // solo al registrarse) para que quede en uno solo — si no, qué hogar
        // le mostramos después queda ambiguo.
        await db.run('DELETE FROM household_members WHERE user_id = ? AND household_id != ?', [
          req.session.userId,
          hh.id,
        ]);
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
      const normEmail = (email || '').trim().toLowerCase();
      if (isLoginLocked(normEmail)) {
        return res.status(429).json({ error: 'Demasiados intentos. Probá de nuevo en unos minutos.' });
      }
      const user = await db.get('SELECT * FROM users WHERE email = ?', [normEmail]);
      if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
        registerFailedLogin(normEmail);
        return res.status(401).json({ error: 'Email o contraseña incorrectos' });
      }
      clearLoginAttempts(normEmail);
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
      const user = await db.get('SELECT id, email, display_name, initial, phone, wsp_link_code FROM users WHERE id = ?', [
        req.session.userId,
      ]);
      const hh = await currentHousehold(req.session.userId);
      res.json({
        user: { ...user, wsp_configured: wsp.configured() },
        household: hh ? { id: hh.id, name: hh.name, type: hh.type, invite_code: hh.invite_code } : null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/whatsapp/link-code', requireAuth, async (req, res, next) => {
    try {
      const code = Math.random().toString(36).slice(2, 8).toUpperCase();
      await db.run('UPDATE users SET wsp_link_code = ? WHERE id = ?', [code, req.session.userId]);
      res.json({ ok: true, code });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/whatsapp/unlink', requireAuth, async (req, res, next) => {
    try {
      await db.run('UPDATE users SET phone = NULL, wsp_link_code = NULL WHERE id = ?', [req.session.userId]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Disparador externo opcional del chequeo de avisos (no usa sesión de
  // usuario, sino un secreto compartido vía variable de entorno) — pensado
  // para engancharle algo como un Cron Job de Render más adelante, si hace
  // falta más precisión que la de los 10 minutos del setInterval de arriba.
  app.post('/api/internal/check-reminders', express.json(), async (req, res) => {
    const secret = process.env.INTERNAL_CRON_SECRET;
    if (!secret || req.get('X-Internal-Secret') !== secret) {
      return res.status(401).json({ error: 'no autorizado' });
    }
    try {
      const result = await checkReminders();
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('[recordatorios] error en chequeo disparado externamente:', err);
      res.status(500).json({ error: 'error interno' });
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
      const { text, due_date, owner_user_id, remind_offset_minutes } = req.body || {};
      if (!text) return res.status(400).json({ error: 'Falta el texto del recordatorio' });
      const offset =
        remind_offset_minutes === '' || remind_offset_minutes === undefined || remind_offset_minutes === null
          ? null
          : Number(remind_offset_minutes);
      if (offset !== null && (!Number.isFinite(offset) || !due_date)) {
        return res.status(400).json({ error: 'Elegí fecha y hora si querés que te avise por WhatsApp' });
      }
      await db.run(
        'INSERT INTO reminders (household_id, owner_user_id, text, due_date, done, remind_offset_minutes, notified) VALUES (?, ?, ?, ?, 0, ?, 0)',
        [hh.id, owner_user_id || null, text, due_date || null, offset]
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/meetings', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const { title, when_at, notes, owner_user_id, remind_offset_minutes } = req.body || {};
      if (!title || !when_at) return res.status(400).json({ error: 'Faltan datos (título y fecha/hora)' });
      const offset =
        remind_offset_minutes === '' || remind_offset_minutes === undefined || remind_offset_minutes === null
          ? null
          : Number(remind_offset_minutes);
      if (offset !== null && !Number.isFinite(offset)) {
        return res.status(400).json({ error: 'Anticipación de aviso inválida' });
      }
      await db.run(
        'INSERT INTO meetings (household_id, owner_user_id, title, when_at, notes, remind_offset_minutes, notified) VALUES (?, ?, ?, ?, ?, ?, 0)',
        [hh.id, owner_user_id || null, title, when_at, notes || null, offset]
      );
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
