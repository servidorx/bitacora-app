'use strict';
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('node:path');
const db = require('./db');
const wsp = require('./wsp');
const ai = require('./ai');
const { parseMessage } = require('./wsp-parser');
const { aiParseMessage } = require('./ai-parser');

const inProd = db.usingPostgres;

const app = express();

function money(n) {
  return (n < 0 ? '-$' : '$') + Math.abs(Math.round(n)).toLocaleString('es-AR');
}

function normalizePhone(p) {
  return String(p || '').replace(/[^\d]/g, '');
}

// Nombres de las categorías de gasto propias de un hogar, en el orden en que
// se muestran en el panel (ver tabla "categories" en db.js). Reemplaza a la
// lista fija que había antes — cada hogar arranca con las de siempre
// (db.DEFAULT_CATEGORIES) pero las puede renombrar, borrar o agregar las
// suyas desde /api/categories.
async function categoryNamesOf(householdId) {
  const rows = await db.all('SELECT name FROM categories WHERE household_id = ? ORDER BY position ASC, id ASC', [
    householdId,
  ]);
  return rows.map((r) => r.name);
}

// Nombres de las metas de ahorro de un hogar (Fase 3), en el orden en que se
// crearon — se le pasan a aiParseMessage/parseMessage para que un mensaje
// como "puse $20.000 para el viaje" se reconozca como aporte en vez de gasto.
async function goalNamesOf(householdId) {
  const rows = await db.all('SELECT name FROM savings_goals WHERE household_id = ? ORDER BY created_at ASC, id ASC', [
    householdId,
  ]);
  return rows.map((r) => r.name);
}

function normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim();
}

// Encuentra la meta de ahorro que mejor matchea un texto libre (el nombre que
// escribió el usuario, o el que extrajo la IA, que no tiene por qué ser
// idéntico al guardado). Primero intenta un match exacto y, si no hay, un
// match parcial en cualquier dirección — así "para bariloche" encuentra
// "Viaje a Bariloche" y viceversa.
async function matchGoalByName(householdId, text) {
  const needle = normalizeForMatch(text);
  if (!needle) return null;
  const goals = await db.all('SELECT * FROM savings_goals WHERE household_id = ?', [householdId]);
  let best = goals.find((g) => normalizeForMatch(g.name) === needle);
  if (best) return best;
  best = goals.find((g) => normalizeForMatch(g.name).includes(needle) || needle.includes(normalizeForMatch(g.name)));
  return best || null;
}

async function currentAmountOfGoal(goalId) {
  const row = await db.get('SELECT COALESCE(SUM(amount),0) AS total FROM savings_contributions WHERE goal_id = ?', [
    goalId,
  ]);
  return Number(row.total);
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

// Próxima fecha (ISO, AAAA-MM-DD) en que cae un día del mes dado, pensado en
// hora de Argentina — mismo criterio que ya se usaba para las tarjetas, pero
// como función compartida para poder reusarlo con gastos recurrentes.
function nextMonthlyOccurrence(dayOfMonth, now = new Date()) {
  const artNow = new Date(now.getTime() - 3 * 3600 * 1000);
  let d = new Date(Date.UTC(artNow.getUTCFullYear(), artNow.getUTCMonth(), dayOfMonth));
  if (d < artNow) d = new Date(Date.UTC(artNow.getUTCFullYear(), artNow.getUTCMonth() + 1, dayOfMonth));
  return d.toISOString().slice(0, 10);
}

function monthKeyOf(now = new Date()) {
  const artNow = new Date(now.getTime() - 3 * 3600 * 1000);
  return artNow.toISOString().slice(0, 7);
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

// Guarda, como mucho una vez por mes y por hogar, una foto del patrimonio de
// ese momento — así el panel puede mostrar un gráfico de cómo viene variando
// en el tiempo sin tener que recalcular nada hacia atrás. No depende de que
// WhatsApp esté configurado: es solo lectura de cuentas + un INSERT.
async function snapshotNetWorth() {
  const monthKey = monthKeyOf();
  const households = await db.all('SELECT id FROM households');
  let taken = 0;
  for (const h of households) {
    const existing = await db.get('SELECT 1 FROM net_worth_snapshots WHERE household_id = ? AND month_key = ?', [
      h.id,
      monthKey,
    ]);
    if (existing) continue;
    const accounts = await db.all('SELECT balance FROM accounts WHERE household_id = ?', [h.id]);
    const patrimonio = accounts.reduce((s, a) => s + Number(a.balance), 0);
    await db.run(
      'INSERT INTO net_worth_snapshots (household_id, month_key, patrimonio, created_at) VALUES (?, ?, ?, ?)',
      [h.id, monthKey, patrimonio, new Date().toISOString()]
    );
    taken += 1;
  }
  return { taken };
}

// Avisa por WhatsApp unos días antes de que caiga un gasto recurrente (no lo
// carga solo como transacción: el monto puede variar mes a mes, así que solo
// recuerda). Como mucho un aviso por gasto y por mes, usando
// last_notified_month como marca — igual que insight_at para los insights.
const RECURRING_REMIND_DAYS_BEFORE = 3;
async function checkRecurringExpenses() {
  if (!wsp.configured()) return { skipped: true };
  const monthKey = monthKeyOf();
  const items = await db.all('SELECT * FROM recurring_expenses WHERE active = 1');
  let sent = 0;
  for (const it of items) {
    if (it.last_notified_month === monthKey) continue;
    const dueDate = nextMonthlyOccurrence(it.day_of_month);
    const daysLeft = Math.ceil((new Date(dueDate) - new Date(new Date().toISOString().slice(0, 10))) / 86400000);
    if (daysLeft > RECURRING_REMIND_DAYS_BEFORE || daysLeft < 0) continue;
    await notifyHousehold(
      it.household_id,
      it.owner_user_id,
      `📌 Gasto recurrente: ${it.description} (${money(Number(it.amount))}) vence el ${dueDate}.`
    );
    await db.run('UPDATE recurring_expenses SET last_notified_month = ? WHERE id = ?', [monthKey, it.id]);
    sent += 1;
  }
  return { sent };
}

// Avisa por WhatsApp unos días antes de que venza una tarjeta todavía no
// marcada como pagada (ver columna "paid", que hoy se actualiza a mano en la
// base — no hay un botón en el panel para marcarla pagada). Mismo patrón que
// checkRecurringExpenses: como mucho un aviso por tarjeta y por mes.
const CARD_DUE_REMIND_DAYS_BEFORE = 3;
async function checkCardDueDates() {
  if (!wsp.configured()) return { skipped: true };
  const monthKey = monthKeyOf();
  const cards = await db.all('SELECT * FROM cards WHERE paid = 0');
  let sent = 0;
  for (const c of cards) {
    if (c.last_due_notified_month === monthKey) continue;
    const dueDate = nextMonthlyOccurrence(c.due_day);
    const daysLeft = Math.ceil((new Date(dueDate) - new Date(new Date().toISOString().slice(0, 10))) / 86400000);
    if (daysLeft > CARD_DUE_REMIND_DAYS_BEFORE || daysLeft < 0) continue;
    const minLine = c.minimum_payment ? ` (mínimo ${money(Number(c.minimum_payment))})` : '';
    await notifyHousehold(
      c.household_id,
      c.owner_user_id,
      `💳 ${c.name} vence el ${dueDate}: ${money(Number(c.statement_total))}${minLine}.`
    );
    await db.run('UPDATE cards SET last_due_notified_month = ? WHERE id = ?', [monthKey, c.id]);
    sent += 1;
  }
  return { sent };
}

// Si ese gasto hizo que la categoría se pase del presupuesto cargado para
// este mes, avisa a todo el hogar por WhatsApp — una sola vez por mes y por
// categoría (se marca en "alerted_month"), para no repetir el aviso con cada
// gasto siguiente. Se llama desde los tres lugares donde puede nacer un
// gasto: el parser con IA, el parser de reglas fijas, y la carga manual
// desde el panel.
async function checkBudgetAlert(hh, category) {
  const budget = await db.get('SELECT * FROM budgets WHERE household_id = ? AND category = ?', [hh.id, category]);
  if (!budget || !(Number(budget.monthly_limit) > 0)) return;
  const monthKey = monthKeyOf();
  if (budget.alerted_month === monthKey) return;

  const txs = await db.all(
    `SELECT amount FROM transactions WHERE household_id = ? AND category = ? AND amount < 0 AND occurred_at >= ?`,
    [hh.id, category, monthKey + '-01']
  );
  const spent = txs.reduce((s, t) => s + -Number(t.amount), 0);
  const limit = Number(budget.monthly_limit);
  if (spent <= limit) return;

  await db.run('UPDATE budgets SET alerted_month = ? WHERE id = ?', [monthKey, budget.id]);
  await notifyHousehold(
    hh.id,
    null,
    `⚠️ Te pasaste del presupuesto de ${category}: llevás ${money(spent)} de un tope de ${money(limit)} este mes.`
  );
}

// ---------- memoria corta de la charla por WhatsApp ----------
// Guarda los últimos mensajes de cada usuario (propios y del bot) solo para
// darle contexto a la IA entre mensajes seguidos — no es un historial
// completo ni se muestra en ningún lado, se poda solo. No bloquea nunca el
// flujo principal: si falla, se registra en consola y listo.
const WSP_HISTORY_TURNS = 6; // 3 idas y vueltas

async function recentWspHistory(userId) {
  const rows = await db.all('SELECT role, content FROM wsp_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?', [
    userId,
    WSP_HISTORY_TURNS,
  ]);
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

async function logWspTurn(userId, role, content) {
  if (!content) return;
  try {
    await db.run('INSERT INTO wsp_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)', [
      userId,
      role,
      String(content).slice(0, 1000),
      new Date().toISOString(),
    ]);
    await db.run(
      `DELETE FROM wsp_messages WHERE user_id = ? AND id NOT IN (
         SELECT id FROM wsp_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?
       )`,
      [userId, userId, WSP_HISTORY_TURNS]
    );
  } catch (err) {
    console.error('[wsp] no se pudo guardar el historial de charla:', err.message);
  }
}

// Mensaje de ayuda: se manda cuando alguien pregunta qué puede hacer el bot
// o cómo se usa, y también una vez al vincular el WhatsApp por primera vez,
// a modo de bienvenida guiada.
const HELP_TEXT = `🤖 Esto es lo que puedo hacer por acá:
• Cargar un gasto: "Gasté 5000 en nafta"
• Cargar un ingreso: "Cobré el sueldo 450000"
• Agendarte una reunión: "Reunión con el cole el jueves a las 15"
• Guardarte un recordatorio: "Recordame pagar las expensas" o "Recordame llamar al banco mañana a las 10, avisame 1 hora antes"
• Contestarte sobre tus propias finanzas o agenda: "¿Cuánto gasté en comida este mes?", "¿Qué tengo agendado esta semana?"
Podés mandar varias cosas juntas en un solo mensaje. Para presupuestos, reparto de gastos entre varios, el gráfico de patrimonio y los gastos recurrentes con aviso, entrá al panel web — ahí están esas opciones.`;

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
      await wsp.sendText(sender, `¡Listo, ${candidate.display_name}! Tu WhatsApp quedó vinculado a tu Bitácora.\n\n${HELP_TEXT}`);
    } else {
      await wsp.sendText(
        sender,
        'No te reconozco todavía. Entrá a tu panel de Bitácora, generá tu código de vinculación y mandámelo acá.'
      );
    }
    return;
  }

  const hh = await db.get(
    `SELECT h.* FROM households h JOIN household_members m ON m.household_id = h.id WHERE m.user_id = ? LIMIT 1`,
    [user.id]
  );
  if (!hh) return;

  // Historial corto de esta charla (ver recentWspHistory) — se busca ANTES
  // de guardar el mensaje nuevo, para no mandárselo a la IA duplicado.
  const history = await recentWspHistory(user.id);
  const categorias = await categoryNamesOf(hh.id);
  const metas = await goalNamesOf(hh.id);

  // Con la IA configurada, el mensaje se interpreta libre: gasto, ingreso,
  // aporte a una meta de ahorro, reunión, recordatorio, pregunta o ayuda,
  // incluso varias cosas mezcladas en un mismo mensaje. aiParseMessage
  // devuelve null si la IA no está configurada o si algo falló — ahí cae al
  // parser de reglas fijas de siempre (que solo entiende gastos/ingresos/
  // aportes con un monto reconocible), para que la carga por WhatsApp nunca
  // quede rota del todo.
  const acciones = await aiParseMessage(body, history, categorias, metas);
  if (acciones !== null) {
    const replyText = await handleAiAcciones(sender, user, hh, acciones, history);
    await logWspTurn(user.id, 'user', body);
    await logWspTurn(user.id, 'assistant', replyText);
    return;
  }

  const parsed = parseMessage(body, categorias, metas);
  if (!parsed) {
    const replyText = 'No encontré un monto en ese mensaje. Probá algo como "Gasté 5000 en nafta" o "Cobré el sueldo 450000".';
    await wsp.sendText(sender, replyText);
    await logWspTurn(user.id, 'user', body);
    await logWspTurn(user.id, 'assistant', replyText);
    return;
  }

  if (parsed.tipo === 'aporte_meta') {
    const goal = await matchGoalByName(hh.id, parsed.meta);
    let replyText;
    if (!goal) {
      replyText = `No encontré ninguna meta de ahorro parecida a "${parsed.meta}". Creála primero desde el panel.`;
    } else {
      const now = new Date().toISOString();
      await db.run(
        `INSERT INTO savings_contributions (goal_id, household_id, owner_user_id, amount, description, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [goal.id, hh.id, user.id, parsed.amount, parsed.description, now.slice(0, 10), now]
      );
      const total = await currentAmountOfGoal(goal.id);
      replyText = `✅ Aporte a "${goal.name}": ${money(parsed.amount)} (llevás ${money(total)} de ${money(Number(goal.target_amount))}).`;
    }
    await wsp.sendText(sender, replyText);
    await logWspTurn(user.id, 'user', body);
    await logWspTurn(user.id, 'assistant', replyText);
    return;
  }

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
  if (parsed.amount < 0) await checkBudgetAlert(hh, parsed.category);

  const tipoLabel = parsed.amount < 0 ? 'Gasto registrado' : 'Ingreso registrado';
  const replyText = `✅ ${tipoLabel}: ${money(parsed.amount)} en ${parsed.category} (${parsed.description}).`;
  await wsp.sendText(sender, replyText);
  await logWspTurn(user.id, 'user', body);
  await logWspTurn(user.id, 'assistant', replyText);
}

// Aplica la lista de acciones que entendió la IA (ver ai-parser.js): carga
// cada gasto/ingreso/reunión/recordatorio en la base, contesta preguntas, y
// al final le manda al usuario una sola confirmación con todo junto.
async function handleAiAcciones(sender, user, hh, acciones, history) {
  if (acciones.length === 0) {
    const replyText =
      'No encontré nada para cargar en ese mensaje. Probá algo como "Gasté 5000 en nafta", "Tengo reunión con el cole el jueves a las 15" o "Recordame pagar las expensas". Si no sabés bien qué puedo hacer, escribime "ayuda".';
    await wsp.sendText(sender, replyText);
    return replyText;
  }

  const myAccount = await db.get('SELECT * FROM accounts WHERE household_id = ? AND owner_user_id = ? LIMIT 1', [
    hh.id,
    user.id,
  ]);

  const confirmaciones = [];
  for (const a of acciones) {
    if (a.tipo === 'gasto' || a.tipo === 'ingreso') {
      const amount = a.tipo === 'gasto' ? -a.monto : a.monto;
      const now = new Date().toISOString();
      await db.run(
        `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [hh.id, myAccount ? myAccount.id : null, user.id, amount, a.categoria, a.descripcion, now.slice(0, 10), now]
      );
      if (myAccount) {
        await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [amount, myAccount.id]);
      }
      if (a.tipo === 'gasto') await checkBudgetAlert(hh, a.categoria);
      const label = a.tipo === 'gasto' ? 'Gasto registrado' : 'Ingreso registrado';
      confirmaciones.push(`✅ ${label}: ${money(amount)} en ${a.categoria} (${a.descripcion})`);
    } else if (a.tipo === 'aporte_meta') {
      const goal = await matchGoalByName(hh.id, a.meta);
      if (!goal) {
        confirmaciones.push(`No encontré ninguna meta de ahorro parecida a "${a.meta}". Creála primero desde el panel.`);
      } else {
        const now2 = new Date().toISOString();
        await db.run(
          `INSERT INTO savings_contributions (goal_id, household_id, owner_user_id, amount, description, occurred_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [goal.id, hh.id, user.id, a.monto, a.descripcion, now2.slice(0, 10), now2]
        );
        const total = await currentAmountOfGoal(goal.id);
        confirmaciones.push(
          `✅ Aporte a "${goal.name}": ${money(a.monto)} (llevás ${money(total)} de ${money(Number(goal.target_amount))})`
        );
      }
    } else if (a.tipo === 'reunion') {
      await db.run(
        'INSERT INTO meetings (household_id, owner_user_id, title, when_at, notes, remind_offset_minutes, notified) VALUES (?, ?, ?, ?, ?, ?, 0)',
        [hh.id, user.id, a.titulo, a.cuando, a.notas, a.aviso_minutos]
      );
      const target = parseLocalAR(a.cuando);
      confirmaciones.push(`✅ Reunión agendada: ${a.titulo}${target ? ` — ${formatWhenAR(target)}` : ''}`);
    } else if (a.tipo === 'recordatorio') {
      await db.run(
        'INSERT INTO reminders (household_id, owner_user_id, text, due_date, done, remind_offset_minutes, notified) VALUES (?, ?, ?, ?, 0, ?, 0)',
        [hh.id, user.id, a.texto, a.cuando, a.aviso_minutos]
      );
      const target = a.cuando ? parseLocalAR(a.cuando) : null;
      confirmaciones.push(`✅ Recordatorio: ${a.texto}${target ? ` — ${formatWhenAR(target)}` : ''}`);
    } else if (a.tipo === 'pregunta') {
      confirmaciones.push(await answerQuestion(hh, a.consulta, history));
    } else if (a.tipo === 'ayuda') {
      confirmaciones.push(HELP_TEXT);
    }
  }

  const replyText = confirmaciones.join('\n');
  await wsp.sendText(sender, replyText);
  return replyText;
}

// ---------- insights con IA (panel + resúmenes por WhatsApp) ----------

// Resumen compacto de la situación del hogar (este mes vs el anterior, esta
// semana vs la anterior, próximos vencimientos/agenda) para dárselo a la IA
// como contexto. A propósito no manda todos los movimientos uno por uno —
// alcanza con los totales para que el modelo razone, y mantiene el costo por
// llamada bajo.
async function buildStatsSnapshot(hh) {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const thisMonthPrefix = todayStr.slice(0, 7);
  const prevMonthPrefix = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 7);

  const txs = await db.all(
    `SELECT amount, category, occurred_at FROM transactions WHERE household_id = ? AND occurred_at >= ? ORDER BY occurred_at ASC`,
    [hh.id, prevMonthPrefix + '-01']
  );

  const ingresosDe = (list) => list.reduce((s, t) => (Number(t.amount) > 0 ? s + Number(t.amount) : s), 0);
  const gastosDe = (list) => list.reduce((s, t) => (Number(t.amount) < 0 ? s + -Number(t.amount) : s), 0);
  const porCategoria = (list) => {
    const map = {};
    for (const t of list) {
      if (Number(t.amount) >= 0) continue;
      map[t.category] = (map[t.category] || 0) + -Number(t.amount);
    }
    return map;
  };

  const thisMonthTx = txs.filter((t) => t.occurred_at.startsWith(thisMonthPrefix));
  const prevMonthTx = txs.filter((t) => t.occurred_at.startsWith(prevMonthPrefix));
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10);
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10);
  const thisWeekTx = txs.filter((t) => t.occurred_at >= sevenDaysAgo);
  const lastWeekTx = txs.filter((t) => t.occurred_at >= fourteenDaysAgo && t.occurred_at < sevenDaysAgo);

  const accounts = await db.all('SELECT name, balance FROM accounts WHERE household_id = ?', [hh.id]);
  const patrimonio = accounts.reduce((s, a) => s + Number(a.balance), 0);

  // Las tarjetas solo guardan el día del mes de cierre/vencimiento (no una
  // fecha calendario), y eso le daba pie a la IA a inventar o confundir
  // fechas y estados — acá se le arma la próxima fecha concreta y un estado
  // en texto plano, para que no tenga que adivinar nada.
  const artNow = new Date(now.getTime() - 3 * 3600 * 1000);
  function nextDueDate(dueDay) {
    let d = new Date(Date.UTC(artNow.getUTCFullYear(), artNow.getUTCMonth(), dueDay));
    if (d < artNow) d = new Date(Date.UTC(artNow.getUTCFullYear(), artNow.getUTCMonth() + 1, dueDay));
    return d.toISOString().slice(0, 10);
  }
  const cardsRaw = await db.all(
    'SELECT name, due_day, statement_total, minimum_payment, paid FROM cards WHERE household_id = ?',
    [hh.id]
  );
  const cards = cardsRaw.map((c) => ({
    nombre: c.name,
    total_resumen: Number(c.statement_total),
    pago_minimo: c.minimum_payment ? Number(c.minimum_payment) : null,
    estado: c.paid ? 'pagada' : 'pendiente de pago',
    proximo_vencimiento: nextDueDate(c.due_day),
  }));
  const agenda = await db.all(
    `SELECT title AS texto, when_at AS cuando, 'reunion' AS tipo FROM meetings WHERE household_id = ? AND when_at >= ?
     UNION ALL
     SELECT text AS texto, due_date AS cuando, 'recordatorio' AS tipo FROM reminders WHERE household_id = ? AND done = 0 AND due_date >= ?
     ORDER BY cuando ASC LIMIT 10`,
    [hh.id, todayStr, hh.id, todayStr]
  );

  const gastoPorCategoriaEsteMes = porCategoria(thisMonthTx);
  const budgetsRaw = await db.all('SELECT category, monthly_limit FROM budgets WHERE household_id = ?', [hh.id]);
  const presupuestos = budgetsRaw.map((b) => ({
    categoria: b.category,
    tope: Number(b.monthly_limit),
    gastado: gastoPorCategoriaEsteMes[b.category] || 0,
  }));

  return {
    hoy: todayStr,
    patrimonio,
    esteMes: { ingresos: ingresosDe(thisMonthTx), gastos: gastosDe(thisMonthTx), porCategoria: gastoPorCategoriaEsteMes },
    mesAnterior: { ingresos: ingresosDe(prevMonthTx), gastos: gastosDe(prevMonthTx), porCategoria: porCategoria(prevMonthTx) },
    estaSemana: { gastos: gastosDe(thisWeekTx) },
    semanaAnterior: { gastos: gastosDe(lastWeekTx) },
    tarjetas: cards,
    proximaAgenda: agenda,
    presupuestos,
  };
}

// Genera (una vez por día, ver runDailyInsights) el resumen corto que se
// muestra en el panel y, si hay algo que amerite avisar antes, una alerta
// aparte que además se manda por WhatsApp.
async function generateInsight(hh) {
  const snapshot = await buildStatsSnapshot(hh);
  const prompt = `Datos del hogar "${hh.name}" (montos en pesos argentinos). Estos son TODOS los datos disponibles — usalos tal cual están, sobre todo "estado" y "proximo_vencimiento" de las tarjetas y "tope"/"gastado" de "presupuestos", nunca inventes ni deduzcas una fecha o un estado distinto al que figura acá:\n${JSON.stringify(snapshot)}\n\nEscribí un resumen MUY corto (1-2 oraciones, en español, tono cercano y directo, sin emojis de más) con lo más relevante de su situación financiera o agenda ahora mismo — una comparación, una tendencia, algo útil, concreto y con números reales de los datos de arriba. Si además hay algo que amerite avisarles pronto y de forma proactiva (una tarjeta "pendiente de pago" cuyo "proximo_vencimiento" esté cerca, una categoría de "presupuestos" donde "gastado" ya se acerca o pasó el "tope", un gasto fuera de lo común para esa categoría, algo así), agregalo como alerta aparte, citando el dato exacto. Los presupuestos ya avisan aparte apenas se pasan del tope, así que acá solo mencionalos si están por pasarse pronto, no si ya se avisó. Si no hay nada así, o si no estás seguro, "alert" va en null.\n\nRespondé SOLO con este JSON, sin texto alrededor ni bloques de código:\n{"insight":"...","alert":"..."|null}`;
  const raw = await ai.ask({ prompt, maxTokens: 400 });
  const json = ai.extractJson(raw);
  if (!json || typeof json.insight !== 'string') return;

  const insight = json.insight.slice(0, 500);
  const alert = json.alert && typeof json.alert === 'string' ? json.alert.slice(0, 300) : null;
  await db.run('UPDATE households SET insight_text = ?, insight_alert = ?, insight_at = ? WHERE id = ?', [
    insight,
    alert,
    new Date().toISOString(),
    hh.id,
  ]);
  if (alert) {
    await notifyHousehold(hh.id, null, `⚡ ${alert}`);
  }
}

function artDateParts(d = new Date()) {
  const art = new Date(d.getTime() - 3 * 3600 * 1000);
  return { dateStr: art.toISOString().slice(0, 10), weekday: art.getUTCDay(), dayOfMonth: art.getUTCDate() };
}

// Lunes de la semana de esa fecha (clave simple para no repetir el resumen
// semanal más de una vez por semana — no hace falta el cálculo ISO-8601 completo).
function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - day + 1);
  return d.toISOString().slice(0, 10);
}

// Los lunes manda el resumen semanal por WhatsApp, y el día 1 de cada mes el
// mensual — cada uno como mucho una vez (queda guardado en households).
async function maybeSendPeriodicSummary(hh) {
  const { dateStr, weekday, dayOfMonth } = artDateParts();

  const weekKey = mondayOf(dateStr);
  if (weekday === 1 && hh.last_weekly_at !== weekKey) {
    const snapshot = await buildStatsSnapshot(hh);
    const prompt = `Datos del hogar "${hh.name}" (montos en pesos argentinos — son TODOS los datos disponibles, no inventes nada que no esté acá):\n${JSON.stringify(snapshot)}\n\nEscribí un mensaje de WhatsApp corto (2-4 oraciones, español, tono cercano) con el resumen de la semana que pasó: cuánto gastaron, en qué, y cómo se compara con la semana anterior. Como mucho un emoji, al principio. Respondé solo el texto del mensaje, nada de JSON.`;
    const text = await ai.ask({ prompt, maxTokens: 300 });
    if (text) {
      await notifyHousehold(hh.id, null, `📊 ${text}`);
      await db.run('UPDATE households SET last_weekly_at = ? WHERE id = ?', [weekKey, hh.id]);
    }
  }

  const monthKey = dateStr.slice(0, 7);
  if (dayOfMonth === 1 && hh.last_monthly_at !== monthKey) {
    const snapshot = await buildStatsSnapshot(hh);
    const prompt = `Datos del hogar "${hh.name}" (montos en pesos argentinos — son TODOS los datos disponibles, no inventes nada que no esté acá):\n${JSON.stringify(snapshot)}\n\nEscribí un mensaje de WhatsApp (3-5 oraciones, español, tono cercano) con el resumen del mes que cerró: ingresos, gastos totales, las categorías donde más gastaron, y cómo se compara con el mes anterior. Como mucho un emoji, al principio. Respondé solo el texto del mensaje, nada de JSON.`;
    const text = await ai.ask({ prompt, maxTokens: 400 });
    if (text) {
      await notifyHousehold(hh.id, null, `🗓️ ${text}`);
      await db.run('UPDATE households SET last_monthly_at = ? WHERE id = ?', [monthKey, hh.id]);
    }
  }
}

// Responde una pregunta sobre sus propias finanzas/agenda desde WhatsApp,
// usando el mismo resumen compacto como contexto (nunca le manda a la IA
// datos de otro hogar).
async function answerQuestion(hh, consulta, history) {
  const snapshot = await buildStatsSnapshot(hh);
  const prompt = `Datos del hogar "${hh.name}" (montos en pesos argentinos — estos son TODOS los datos disponibles, no inventes nada que no esté acá):\n${JSON.stringify(snapshot)}\n\nPregunta: "${consulta}"\n\nRespondé en español, en 1-3 oraciones, directo y con los números concretos que tengas. Si la conversación reciente de abajo ayuda a entender a qué se refiere la pregunta (por ejemplo "¿y la semana pasada?"), usala. Si la pregunta no se puede responder con estos datos, decilo. Respondé solo el texto de la respuesta, nada de JSON ni de formato especial.`;
  const text = await ai.ask({ prompt, maxTokens: 300, history });
  return text ? `💬 ${text}` : '🤔 No pude procesar esa pregunta, probá de nuevo en un rato.';
}

// Corre (como mucho) una vez por día por hogar: genera el insight del panel
// y, si corresponde, el resumen semanal/mensual por WhatsApp. Se llama desde
// el mismo intervalo que checkReminders (ver start()); acá adentro se filtra
// para no gastar una llamada a la IA de más si ya se generó hoy.
async function runDailyInsights() {
  if (!ai.configured()) return { skipped: true };
  const households = await db.all('SELECT * FROM households');
  const todayStr = new Date().toISOString().slice(0, 10);
  let generated = 0;
  for (const hh of households) {
    const alreadyToday = hh.insight_at && String(hh.insight_at).slice(0, 10) === todayStr;
    if (!alreadyToday) {
      try {
        await generateInsight(hh);
        generated += 1;
      } catch (err) {
        console.error('[ai] error generando insight para hogar', hh.id, err);
      }
    }
    try {
      await maybeSendPeriodicSummary(hh);
    } catch (err) {
      console.error('[ai] error en resumen periódico para hogar', hh.id, err);
    }
  }
  return { generated };
}

// Kapso reintenta la entrega del webhook si no le contestamos 200 a tiempo
// (pasa sobre todo cuando el servicio estaba "dormido" y tarda en despertar
// con el primer mensaje que le llega) — sin esto, cada reintento procesaba el
// mensaje de nuevo y el gasto quedaba cargado dos veces. Según la doc de
// Kapso, cada entrega trae un header X-Idempotency-Key estable entre
// reintentos del mismo evento; si no viene (payloads más viejos), se usa como
// respaldo el id del primer mensaje del batch.
function isUniqueViolation(err) {
  if (!err) return false;
  if (err.code === '23505') return true; // postgres: unique_violation
  return /UNIQUE constraint failed/i.test(err.message || ''); // sqlite
}

async function markWebhookEventSeen(key) {
  try {
    await db.run('INSERT INTO wsp_webhook_events (id, created_at) VALUES (?, ?)', [key, new Date().toISOString()]);
    // poda oportunista: alcanza con un par de días (los reintentos de Kapso
    // pasan a los ~10s y ~40s), así la tabla no crece sin límite.
    const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await db.run('DELETE FROM wsp_webhook_events WHERE created_at < ?', [cutoff]);
    return false; // primera vez que se ve esta entrega
  } catch (err) {
    if (isUniqueViolation(err)) return true; // ya se había procesado
    // si falla por otra razón (ej. problema de conexión), mejor arriesgarse a
    // un duplicado raro que perder un mensaje real en silencio
    console.error('[wsp] no se pudo registrar la clave de idempotencia del webhook, se procesa igual:', err);
    return false;
  }
}

// Con Baileys no hay webhook HTTP: wsp.js nos llama esta función directo
// cuando llega un mensaje nuevo por el socket de WhatsApp. Solo agrega la
// deduplicación (por las dudas de que el mismo mensaje dispare el evento más
// de una vez) antes de pasarlo a la lógica de siempre.
async function handleIncomingWhatsappEvent(item) {
  const dedupeKey = item.message && item.message.id;
  if (dedupeKey && (await markWebhookEventSeen(dedupeKey))) {
    console.log('[wsp] mensaje repetido, se ignora:', dedupeKey);
    return;
  }
  await handleIncomingWhatsapp(item);
}

async function start() {
  await db.init();
  await db.seedIfEmpty();

  // Arranca la conexión de WhatsApp (Baileys). No bloquea el arranque del
  // servidor: si todavía no se escaneó el QR, se conecta solo apenas se
  // escanea desde /api/whatsapp/qr.
  wsp.start(handleIncomingWhatsappEvent).catch((err) => {
    console.error('[wsp] error arrancando la conexión de WhatsApp:', err);
  });

  // El plan free de Render duerme el servicio después de 15 minutos sin
  // pedidos — y como la conexión de WhatsApp necesita que el proceso esté
  // vivo todo el tiempo para recibir mensajes al toque, hay que evitar que se
  // duerma. Esto le pega a la propia web cada 10 minutos para que Render la
  // vea siempre "en uso".
  const SELF_PING_URL = process.env.RENDER_EXTERNAL_URL || 'https://bitacora-app-n28h.onrender.com';
  setInterval(() => {
    fetch(SELF_PING_URL).catch((err) => console.warn('[keepalive] no se pudo hacer ping:', err.message));
  }, 10 * 60 * 1000).unref();

  // Chequeo periódico de avisos por WhatsApp (reuniones/recordatorios con
  // anticipación configurada) y de insights con IA (se regeneran como mucho
  // una vez por día por hogar, aunque este chequeo corra cada 10 minutos).
  // Corre mientras el proceso está despierto, más una primera pasada corta
  // después de arrancar.
  setTimeout(() => {
    checkReminders().catch((err) => console.error('[recordatorios] error en el chequeo inicial:', err));
    runDailyInsights().catch((err) => console.error('[ai] error en el chequeo inicial de insights:', err));
    snapshotNetWorth().catch((err) => console.error('[patrimonio] error en la foto inicial:', err));
    checkRecurringExpenses().catch((err) => console.error('[recurrentes] error en el chequeo inicial:', err));
    checkCardDueDates().catch((err) => console.error('[tarjetas] error en el chequeo inicial:', err));
  }, 15 * 1000).unref();
  setInterval(() => {
    checkReminders().catch((err) => console.error('[recordatorios] error en el chequeo periódico:', err));
    runDailyInsights().catch((err) => console.error('[ai] error en el chequeo periódico de insights:', err));
    snapshotNetWorth().catch((err) => console.error('[patrimonio] error en la foto periódica:', err));
    checkRecurringExpenses().catch((err) => console.error('[recurrentes] error en el chequeo periódico:', err));
    checkCardDueDates().catch((err) => console.error('[tarjetas] error en el chequeo periódico:', err));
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

  // El QR de WhatsApp vence cada 20-30 segundos. Este endpoint liviano (sin
  // recargar la página) lo devuelve siempre actualizado, para que el frontend
  // lo pueda pedir cada pocos segundos y mostrar siempre uno vigente.
  app.get('/api/whatsapp/qr-data', requireAuth, async (req, res) => {
    const status = wsp.getStatus();
    const dataUrl = status.connected ? null : await wsp.getQrDataUrl();
    res.json({ connected: status.connected, qr: dataUrl });
  });

  // Página simple (solo para usuarios logueados) para vincular el WhatsApp:
  // muestra el código QR mientras no está conectado, actualizándolo solo con
  // JavaScript cada 3 segundos (sin recargar la página entera) para que
  // siempre se vea un código vigente.
  app.get('/api/whatsapp/qr', requireAuth, (req, res) => {
    res.send(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Vincular WhatsApp</title></head>
<body style="font-family:sans-serif;text-align:center;margin-top:3rem">
  <div id="box"><p>Cargando…</p></div>
  <script>
    async function tick() {
      try {
        const r = await fetch('/api/whatsapp/qr-data');
        const data = await r.json();
        const box = document.getElementById('box');
        if (data.connected) {
          box.innerHTML = '<h2>WhatsApp ya está conectado ✅</h2>';
          return; // ya no hace falta seguir pidiendo
        }
        if (!data.qr) {
          box.innerHTML = '<h2>Generando código QR…</h2><p>Esperá unos segundos.</p>';
        } else {
          box.innerHTML =
            '<h2>Escaneá este código con WhatsApp</h2>' +
            '<p>En tu teléfono: WhatsApp → Configuración → Dispositivos vinculados → Vincular un dispositivo</p>' +
            '<img src="' + data.qr + '" style="width:320px;height:320px" />' +
            '<p style="color:#888">Se actualiza solo — dejá esta pestaña abierta mientras escaneás.</p>';
        }
      } catch (err) {
        // si falla un pedido, no pasa nada: se reintenta solo en el próximo tick
      }
      setTimeout(tick, 3000);
    }
    tick();
  </script>
</body>
</html>`);
  });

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
      for (let i = 0; i < db.DEFAULT_CATEGORIES.length; i++) {
        await db.run('INSERT INTO categories (household_id, name, position) VALUES (?, ?, ?)', [
          hhId,
          db.DEFAULT_CATEGORIES[i],
          i,
        ]);
      }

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
      const insights = await runDailyInsights();
      const patrimonio = await snapshotNetWorth();
      const recurrentes = await checkRecurringExpenses();
      const tarjetas = await checkCardDueDates();
      res.json({ ok: true, ...result, insights, patrimonio, recurrentes, tarjetas });
    } catch (err) {
      console.error('[recordatorios] error en chequeo disparado externamente:', err);
      res.status(500).json({ error: 'error interno' });
    }
  });

  // ---------- administración puntual (uso manual, no hay botón en el panel) ----------
  // Dos endpoints protegidos por un secreto compartido (variable de entorno
  // INTERNAL_ADMIN_SECRET, nunca con sesión de usuario) para operaciones que
  // todavía no tienen una pantalla propia: ver cuántas transacciones tiene
  // cada hogar, y borrar las de uno puntual si alguien pide "empezar de
  // cero". A propósito no hay nada parecido accesible por WhatsApp ni sin
  // este secreto — borrar movimientos reales no debería poder dispararse
  // por accidente desde un mensaje de texto.
  function checkAdminSecret(req, res) {
    const secret = process.env.INTERNAL_ADMIN_SECRET;
    if (!secret || req.get('X-Admin-Secret') !== secret) {
      res.status(401).json({ error: 'no autorizado' });
      return false;
    }
    return true;
  }

  app.get('/api/internal/admin-preview', async (req, res, next) => {
    if (!checkAdminSecret(req, res)) return;
    try {
      const households = await db.all('SELECT id, name, type FROM households ORDER BY id');
      const out = [];
      for (const h of households) {
        const tx = await db.get('SELECT COUNT(*) AS c FROM transactions WHERE household_id = ?', [h.id]);
        const members = await db.all(
          `SELECT u.id, u.email FROM users u JOIN household_members m ON m.user_id = u.id WHERE m.household_id = ?`,
          [h.id]
        );
        const accounts = await db.all('SELECT id, name, owner_user_id, balance FROM accounts WHERE household_id = ?', [
          h.id,
        ]);
        out.push({
          household_id: h.id,
          name: h.name,
          type: h.type,
          tx_count: Number(tx.c),
          members: members.map((m) => ({ id: m.id, email: m.email })),
          accounts,
        });
      }
      res.json({ households: out });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/internal/reset-transactions', express.json(), async (req, res, next) => {
    if (!checkAdminSecret(req, res)) return;
    try {
      const householdId = Number(req.body && req.body.household_id);
      if (!householdId) return res.status(400).json({ error: 'falta household_id' });
      const before = await db.get('SELECT COUNT(*) AS c FROM transactions WHERE household_id = ?', [householdId]);
      await db.run('DELETE FROM transactions WHERE household_id = ?', [householdId]);
      await db.run('UPDATE accounts SET balance = 0 WHERE household_id = ?', [householdId]);
      res.json({ ok: true, household_id: householdId, deleted: Number(before.c) });
    } catch (err) {
      next(err);
    }
  });

  // Carga manual de un lote de movimientos históricos (por ejemplo, un
  // detalle que alguien pasó por fuera de la app) directo a una cuenta de un
  // hogar puntual — a propósito separado del parseo por IA de WhatsApp,
  // porque acá cada monto/categoría/descripción viene dado tal cual, sin que
  // ningún modelo tenga que adivinar nada.
  app.post('/api/internal/bulk-insert-transactions', express.json({ limit: '2mb' }), async (req, res, next) => {
    if (!checkAdminSecret(req, res)) return;
    try {
      const householdId = Number(req.body && req.body.household_id);
      const accountId = Number(req.body && req.body.account_id);
      const ownerUserId = Number(req.body && req.body.owner_user_id);
      const items = Array.isArray(req.body && req.body.items) ? req.body.items : null;
      if (!householdId || !accountId || !ownerUserId || !items || items.length === 0) {
        return res
          .status(400)
          .json({ error: 'faltan household_id, account_id, owner_user_id o items[] (con amount/category/description)' });
      }
      // Se valida el lote entero ANTES de insertar nada: así un monto
      // inválido en el item 15 no deja los primeros 14 ya cargados sin que
      // el resto haya entrado — o entra todo el lote, o no entra nada.
      for (const it of items) {
        const amount = Number(it.amount);
        if (!Number.isFinite(amount) || amount === 0) {
          return res.status(400).json({ error: `monto inválido en item: ${JSON.stringify(it)}` });
        }
      }
      let total = 0;
      const now = new Date().toISOString();
      for (const it of items) {
        const amount = Number(it.amount);
        const occurredAt = it.occurred_at || now.slice(0, 10);
        await db.run(
          `INSERT INTO transactions (household_id, account_id, owner_user_id, amount, category, description, occurred_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [householdId, accountId, ownerUserId, amount, it.category || 'Otros', it.description || '', occurredAt, now]
        );
        total += amount;
      }
      await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [total, accountId]);
      const account = await db.get('SELECT id, name, balance FROM accounts WHERE id = ?', [accountId]);
      res.json({ ok: true, inserted: items.length, total, account });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/internal/set-household-type', express.json(), async (req, res, next) => {
    if (!checkAdminSecret(req, res)) return;
    try {
      const householdId = Number(req.body && req.body.household_id);
      const type = req.body && req.body.type;
      if (!householdId || !['individual', 'pareja'].includes(type)) {
        return res.status(400).json({ error: 'faltan household_id o type válido (individual|pareja)' });
      }
      await db.run('UPDATE households SET type = ? WHERE id = ?', [type, householdId]);
      res.json({ ok: true, household_id: householdId, type });
    } catch (err) {
      next(err);
    }
  });

  // Borra un hogar completo (transacciones, cuentas, tarjetas, reuniones,
  // recordatorios y su membresía) y, de paso, cualquier usuario que se quede
  // sin ningún hogar después de eso — pensado para limpiar el hogar de
  // ejemplo que queda sembrado automáticamente la primera vez que arranca el
  // servidor (seedIfEmpty), nunca para un hogar con gente real sin confirmar
  // antes cuál es.
  app.post('/api/internal/delete-household', express.json(), async (req, res, next) => {
    if (!checkAdminSecret(req, res)) return;
    try {
      const householdId = Number(req.body && req.body.household_id);
      if (!householdId) return res.status(400).json({ error: 'falta household_id' });
      const members = await db.all('SELECT user_id FROM household_members WHERE household_id = ?', [householdId]);
      const deleted = {};
      for (const table of ['transactions', 'accounts', 'cards', 'meetings', 'reminders']) {
        const c = await db.get(`SELECT COUNT(*) AS c FROM ${table} WHERE household_id = ?`, [householdId]);
        deleted[table] = Number(c.c);
        await db.run(`DELETE FROM ${table} WHERE household_id = ?`, [householdId]);
      }
      await db.run('DELETE FROM household_members WHERE household_id = ?', [householdId]);
      await db.run('DELETE FROM households WHERE id = ?', [householdId]);
      let deletedUsers = 0;
      for (const m of members) {
        const other = await db.get('SELECT COUNT(*) AS c FROM household_members WHERE user_id = ?', [m.user_id]);
        if (Number(other.c) === 0) {
          await db.run('DELETE FROM users WHERE id = ?', [m.user_id]);
          deletedUsers++;
        }
      }
      res.json({ ok: true, household_id: householdId, deleted, deletedUsers });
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

      // ---- presupuestos por categoría (gastado este mes vs. tope) ----
      const monthPrefix = monthKeyOf();
      const gastoEsteMesPorCategoria = {};
      for (const t of txs) {
        if (Number(t.amount) >= 0 || !String(t.occurred_at).startsWith(monthPrefix)) continue;
        gastoEsteMesPorCategoria[t.category] = (gastoEsteMesPorCategoria[t.category] || 0) + -Number(t.amount);
      }
      const budgetsRaw = await db.all('SELECT category, monthly_limit FROM budgets WHERE household_id = ?', [hh.id]);
      const budgets = budgetsRaw.map((b) => ({
        category: b.category,
        monthly_limit: Number(b.monthly_limit),
        spent: gastoEsteMesPorCategoria[b.category] || 0,
      }));

      // ---- reparto de gastos del mes entre miembros (solo si hay 2+) ----
      let settleUp = [];
      if (members.length >= 2) {
        const gastoPorMiembro = {};
        for (const m of members) gastoPorMiembro[m.id] = 0;
        for (const t of txs) {
          if (Number(t.amount) >= 0 || !String(t.occurred_at).startsWith(monthPrefix)) continue;
          if (!t.owner_user_id || !(t.owner_user_id in gastoPorMiembro)) continue;
          gastoPorMiembro[t.owner_user_id] += -Number(t.amount);
        }
        const totalGastoPersonal = Object.values(gastoPorMiembro).reduce((s, v) => s + v, 0);
        const fairShare = totalGastoPersonal / members.length;
        const balances = members.map((m) => ({
          user_id: m.id,
          display_name: m.display_name,
          balance: gastoPorMiembro[m.id] - fairShare, // + le deben, - debe
        }));
        const deudores = balances.filter((b) => b.balance < -0.5).sort((a, b) => a.balance - b.balance);
        const acreedores = balances.filter((b) => b.balance > 0.5).sort((a, b) => b.balance - a.balance);
        let i = 0;
        let j = 0;
        while (i < deudores.length && j < acreedores.length) {
          const monto = Math.min(-deudores[i].balance, acreedores[j].balance);
          if (monto > 0.5) {
            settleUp.push({
              from_user_id: deudores[i].user_id,
              from_name: deudores[i].display_name,
              to_user_id: acreedores[j].user_id,
              to_name: acreedores[j].display_name,
              amount: Math.round(monto),
            });
          }
          deudores[i].balance += monto;
          acreedores[j].balance -= monto;
          if (Math.abs(deudores[i].balance) < 1) i += 1;
          if (Math.abs(acreedores[j].balance) < 1) j += 1;
        }
      }

      // ---- patrimonio en el tiempo ----
      const netWorthHistory = await db.all(
        'SELECT month_key, patrimonio FROM net_worth_snapshots WHERE household_id = ? ORDER BY month_key ASC LIMIT 24',
        [hh.id]
      );

      // ---- categorías de gasto propias del hogar (ver /api/categories) ----
      const categoriasConfig = await db.all(
        'SELECT id, name FROM categories WHERE household_id = ? ORDER BY position ASC, id ASC',
        [hh.id]
      );

      // ---- gastos recurrentes ----
      const recurringRaw = await db.all(
        'SELECT * FROM recurring_expenses WHERE household_id = ? AND active = 1 ORDER BY day_of_month ASC',
        [hh.id]
      );
      const recurring = recurringRaw.map((r) => ({
        id: r.id,
        description: r.description,
        category: r.category,
        amount: Number(r.amount),
        day_of_month: r.day_of_month,
        next_due_date: nextMonthlyOccurrence(r.day_of_month),
      }));

      // ---- metas de ahorro (Fase 3) ----  el progreso de cada una se calcula
      // acá mismo sumando sus aportes, nunca se guarda como columna aparte.
      const goalsRaw = await db.all('SELECT * FROM savings_goals WHERE household_id = ? ORDER BY created_at ASC, id ASC', [
        hh.id,
      ]);
      const contribRaw = await db.all(
        'SELECT * FROM savings_contributions WHERE household_id = ? ORDER BY occurred_at DESC, id DESC',
        [hh.id]
      );
      const savingsGoals = goalsRaw.map((g) => {
        const contributions = contribRaw.filter((c) => c.goal_id === g.id);
        const current_amount = contributions.reduce((s, c) => s + Number(c.amount), 0);
        return {
          id: g.id,
          name: g.name,
          target_amount: Number(g.target_amount),
          target_date: g.target_date,
          current_amount,
          contributions: contributions.slice(0, 8).map((c) => ({
            id: c.id,
            amount: Number(c.amount),
            description: c.description,
            occurred_at: c.occurred_at,
            owner_user_id: c.owner_user_id,
          })),
        };
      });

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
        insight: hh.insight_text
          ? { text: hh.insight_text, alert: hh.insight_alert || null, generated_at: hh.insight_at }
          : null,
        ai_configured: ai.configured(),
        budgets,
        settle_up: settleUp,
        net_worth_history: netWorthHistory.map((r) => ({ month_key: r.month_key, patrimonio: Number(r.patrimonio) })),
        recurring,
        categorias_config: categoriasConfig,
        savings_goals: savingsGoals,
      });
    } catch (err) {
      next(err);
    }
  });

  // Crea o actualiza el tope mensual de una categoría (upsert manual: no
  // todos los backends que soporta db.js tienen el mismo "ON CONFLICT", así
  // que se resuelve con un SELECT + INSERT/UPDATE). Con monthly_limit vacío
  // o 0 se borra el tope de esa categoría en vez de guardar un límite inútil.
  app.post('/api/budgets', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const { category, monthly_limit } = req.body || {};
      const categorias = await categoryNamesOf(hh.id);
      if (!category || !categorias.includes(category)) {
        return res.status(400).json({ error: 'categoría inválida' });
      }
      const existing = await db.get('SELECT id FROM budgets WHERE household_id = ? AND category = ?', [
        hh.id,
        category,
      ]);
      const limit = Number(monthly_limit);
      if (!limit || limit <= 0) {
        if (existing) await db.run('DELETE FROM budgets WHERE id = ?', [existing.id]);
        return res.json({ ok: true, removed: true });
      }
      if (existing) {
        await db.run('UPDATE budgets SET monthly_limit = ? WHERE id = ?', [limit, existing.id]);
      } else {
        await db.run('INSERT INTO budgets (household_id, category, monthly_limit) VALUES (?, ?, ?)', [
          hh.id,
          category,
          limit,
        ]);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/recurring', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const { description, category, amount, day_of_month, owner_user_id } = req.body || {};
      const day = Number(day_of_month);
      const amt = Number(amount);
      if (!description || !amt || amt <= 0 || !day || day < 1 || day > 28) {
        return res.status(400).json({ error: 'faltan datos o day_of_month fuera de 1-28' });
      }
      const categorias = await categoryNamesOf(hh.id);
      const safeCategory = categorias.includes(category) ? category : categorias[categorias.length - 1] || 'Otros';
      await db.run(
        `INSERT INTO recurring_expenses (household_id, owner_user_id, description, category, amount, day_of_month, active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [hh.id, owner_user_id || null, description, safeCategory, amt, day]
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/recurring/:id/toggle', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const row = await db.get('SELECT * FROM recurring_expenses WHERE id = ? AND household_id = ?', [
        req.params.id,
        hh.id,
      ]);
      if (!row) return res.status(404).json({ error: 'no encontrado' });
      await db.run('UPDATE recurring_expenses SET active = ? WHERE id = ?', [row.active ? 0 : 1, row.id]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---------- categorías de gasto (propias de cada hogar) ----------
  function cleanCategoryName(raw) {
    return String(raw || '').trim().slice(0, 40);
  }

  app.post('/api/categories', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const name = cleanCategoryName(req.body && req.body.name);
      if (!name) return res.status(400).json({ error: 'Falta el nombre de la categoría' });
      if (name.toLowerCase() === 'ingreso') {
        return res.status(400).json({ error: '"Ingreso" es una categoría reservada para los ingresos' });
      }
      const existing = await categoryNamesOf(hh.id);
      if (existing.some((c) => c.toLowerCase() === name.toLowerCase())) {
        return res.status(400).json({ error: 'Ya existe una categoría con ese nombre' });
      }
      await db.run('INSERT INTO categories (household_id, name, position) VALUES (?, ?, ?)', [
        hh.id,
        name,
        existing.length,
      ]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Renombrar actualiza también los movimientos, presupuestos y gastos
  // recurrentes que ya usaban el nombre viejo — si no, quedarían con una
  // categoría "fantasma" que ya no aparece en ningún desplegable.
  app.put('/api/categories/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const row = await db.get('SELECT * FROM categories WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!row) return res.status(404).json({ error: 'Categoría no encontrada' });

      const name = cleanCategoryName(req.body && req.body.name);
      if (!name) return res.status(400).json({ error: 'Falta el nombre de la categoría' });
      if (name.toLowerCase() === 'ingreso') {
        return res.status(400).json({ error: '"Ingreso" es una categoría reservada para los ingresos' });
      }
      const others = await db.all('SELECT name FROM categories WHERE household_id = ? AND id != ?', [hh.id, row.id]);
      if (others.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
        return res.status(400).json({ error: 'Ya existe una categoría con ese nombre' });
      }

      const oldName = row.name;
      await db.run('UPDATE categories SET name = ? WHERE id = ?', [name, row.id]);
      if (oldName !== name) {
        await db.run('UPDATE transactions SET category = ? WHERE household_id = ? AND category = ?', [
          name,
          hh.id,
          oldName,
        ]);
        await db.run('UPDATE budgets SET category = ? WHERE household_id = ? AND category = ?', [name, hh.id, oldName]);
        await db.run('UPDATE recurring_expenses SET category = ? WHERE household_id = ? AND category = ?', [
          name,
          hh.id,
          oldName,
        ]);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/categories/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const row = await db.get('SELECT * FROM categories WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!row) return res.status(404).json({ error: 'Categoría no encontrada' });

      const totalCats = await db.get('SELECT COUNT(*) AS n FROM categories WHERE household_id = ?', [hh.id]);
      if (Number(totalCats.n) <= 1) {
        return res.status(400).json({ error: 'No podés borrar la única categoría que te queda' });
      }
      const budgetUsing = await db.get('SELECT 1 FROM budgets WHERE household_id = ? AND category = ?', [
        hh.id,
        row.name,
      ]);
      if (budgetUsing) {
        return res.status(400).json({ error: 'Hay un presupuesto usando esta categoría — borralo o cambiale la categoría primero' });
      }
      const recurringUsing = await db.get(
        'SELECT 1 FROM recurring_expenses WHERE household_id = ? AND category = ? AND active = 1',
        [hh.id, row.name]
      );
      if (recurringUsing) {
        return res
          .status(400)
          .json({ error: 'Hay un gasto recurrente usando esta categoría — desactivalo o cambiale la categoría primero' });
      }

      await db.run('DELETE FROM categories WHERE id = ?', [row.id]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---------- metas de ahorro (Fase 3) ----------
  // El progreso de cada meta se alimenta a mano con aportes (ver
  // /api/goals/:id/contributions) — ninguna meta está atada al saldo de una
  // cuenta, así que crear o borrar una meta nunca toca accounts/transactions.

  function validGoalFields(body) {
    const name = String(body?.name || '').trim().slice(0, 60);
    const targetAmount = Number(body?.target_amount);
    const targetDate = body?.target_date ? String(body.target_date).slice(0, 10) : null;
    if (!name) return { error: 'Ingresá un nombre para la meta' };
    if (!targetAmount || targetAmount <= 0) return { error: 'El monto objetivo tiene que ser mayor a 0' };
    return { name, targetAmount, targetDate };
  }

  app.post('/api/goals', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const fields = validGoalFields(req.body);
      if (fields.error) return res.status(400).json({ error: fields.error });
      const now = new Date().toISOString();
      await db.run('INSERT INTO savings_goals (household_id, name, target_amount, target_date, created_at) VALUES (?, ?, ?, ?, ?)', [
        hh.id,
        fields.name,
        fields.targetAmount,
        fields.targetDate,
        now,
      ]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/goals/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const goal = await db.get('SELECT * FROM savings_goals WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!goal) return res.status(404).json({ error: 'Meta no encontrada' });
      const fields = validGoalFields(req.body);
      if (fields.error) return res.status(400).json({ error: fields.error });
      await db.run('UPDATE savings_goals SET name = ?, target_amount = ?, target_date = ? WHERE id = ?', [
        fields.name,
        fields.targetAmount,
        fields.targetDate,
        goal.id,
      ]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/goals/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const goal = await db.get('SELECT * FROM savings_goals WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!goal) return res.status(404).json({ error: 'Meta no encontrada' });
      await db.run('DELETE FROM savings_contributions WHERE goal_id = ?', [goal.id]);
      await db.run('DELETE FROM savings_goals WHERE id = ?', [goal.id]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/goals/:id/contributions', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const goal = await db.get('SELECT * FROM savings_goals WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!goal) return res.status(404).json({ error: 'Meta no encontrada' });
      const amount = Number(req.body?.amount);
      if (!amount || amount <= 0) return res.status(400).json({ error: 'El monto del aporte tiene que ser mayor a 0' });
      const description = req.body?.description ? String(req.body.description).trim().slice(0, 200) : null;
      const occurredAt = req.body?.occurred_at
        ? String(req.body.occurred_at).slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const now = new Date().toISOString();
      await db.run(
        `INSERT INTO savings_contributions (goal_id, household_id, owner_user_id, amount, description, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [goal.id, hh.id, req.session.userId, amount, description, occurredAt, now]
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/goals/:id/contributions/:cid', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const goal = await db.get('SELECT * FROM savings_goals WHERE id = ? AND household_id = ?', [req.params.id, hh.id]);
      if (!goal) return res.status(404).json({ error: 'Meta no encontrada' });
      const contrib = await db.get('SELECT * FROM savings_contributions WHERE id = ? AND goal_id = ?', [
        req.params.cid,
        goal.id,
      ]);
      if (!contrib) return res.status(404).json({ error: 'Aporte no encontrado' });
      await db.run('DELETE FROM savings_contributions WHERE id = ?', [contrib.id]);
      res.json({ ok: true });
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
      if (Number(amount) < 0) await checkBudgetAlert(hh, category);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Corrige un movimiento ya cargado (antes, si te equivocabas, la única
  // forma de arreglarlo era cargar uno al revés para compensar). Deshace el
  // efecto del monto viejo sobre la cuenta vieja y aplica el nuevo monto a la
  // cuenta nueva, aunque hayas cambiado de cuenta en el mismo pedido.
  app.put('/api/transactions/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const existing = await db.get('SELECT * FROM transactions WHERE id = ? AND household_id = ?', [
        req.params.id,
        hh.id,
      ]);
      if (!existing) return res.status(404).json({ error: 'Movimiento no encontrado' });

      const { account_id, owner_user_id, amount, category, description, occurred_at } = req.body || {};
      if (!amount || !category || !description || !occurred_at) {
        return res.status(400).json({ error: 'Faltan datos (amount, category, description, occurred_at)' });
      }
      const newAmount = Number(amount);
      const newAccountId = account_id || null;

      if (existing.account_id) {
        await db.run('UPDATE accounts SET balance = balance - ? WHERE id = ?', [existing.amount, existing.account_id]);
      }
      if (newAccountId) {
        await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [newAmount, newAccountId]);
      }
      await db.run(
        `UPDATE transactions SET account_id = ?, owner_user_id = ?, amount = ?, category = ?, description = ?, occurred_at = ?
         WHERE id = ?`,
        [newAccountId, owner_user_id || null, newAmount, category, description, occurred_at, existing.id]
      );
      if (newAmount < 0) await checkBudgetAlert(hh, category);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/transactions/:id', requireAuth, async (req, res, next) => {
    try {
      const hh = await currentHousehold(req.session.userId);
      const existing = await db.get('SELECT * FROM transactions WHERE id = ? AND household_id = ?', [
        req.params.id,
        hh.id,
      ]);
      if (!existing) return res.status(404).json({ error: 'Movimiento no encontrado' });

      if (existing.account_id) {
        await db.run('UPDATE accounts SET balance = balance - ? WHERE id = ?', [existing.amount, existing.account_id]);
      }
      await db.run('DELETE FROM transactions WHERE id = ?', [existing.id]);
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
