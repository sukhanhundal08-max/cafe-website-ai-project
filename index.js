const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { createClient } = require('@libsql/client');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const isVercel = Boolean(process.env.VERCEL);
const databaseUrl = process.env.TURSO_DATABASE_URL || (isVercel ? 'file:/tmp/the-nook.sqlite' : 'file:./the-nook.sqlite');
const db = createClient({
  url: databaseUrl,
  ...(process.env.TURSO_AUTH_TOKEN ? { authToken: process.env.TURSO_AUTH_TOKEN } : {})
});

const SLOT_TEMPLATES = [
  ['8:00 AM', 'Morning'],
  ['9:30 AM', 'Morning'],
  ['11:00 AM', 'Brunch'],
  ['12:30 PM', 'Lunch'],
  ['2:00 PM', 'Afternoon'],
  ['4:00 PM', 'Tea time'],
  ['6:00 PM', 'Evening'],
  ['7:30 PM', 'Dinner'],
  ['9:00 PM', 'Late night']
];

let schemaPromise;

function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = initializeSchema().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

async function initializeSchema() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS slot_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT NOT NULL UNIQUE,
      period TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference TEXT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      notes TEXT,
      date TEXT NOT NULL,
      dateFormatted TEXT NOT NULL,
      time TEXT NOT NULL,
      guests INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'confirmed',
      bookedAt TEXT NOT NULL,
      tableIds TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS allocations (
      booking_reference TEXT NOT NULL,
      slot_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      table_id INTEGER NOT NULL,
      UNIQUE(date, time, table_id)
    )`,
    `CREATE TABLE IF NOT EXISTS table_blocks (
      slot_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      table_id INTEGER NOT NULL,
      PRIMARY KEY(slot_id, date, table_id)
    )`
  ], 'write');

  const columns = await db.execute('PRAGMA table_info(bookings)');
  if (!columns.rows.some((column) => column.name === 'reference')) {
    await db.execute('ALTER TABLE bookings ADD COLUMN reference TEXT');
  }

  await db.batch([
    'CREATE UNIQUE INDEX IF NOT EXISTS bookings_reference_idx ON bookings(reference) WHERE reference IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS bookings_date_idx ON bookings(date, time, status)',
    'CREATE INDEX IF NOT EXISTS allocations_date_idx ON allocations(date, time)'
  ], 'write');

  await db.batch(SLOT_TEMPLATES.map(([time, period], index) => ({
    sql: 'INSERT OR IGNORE INTO slot_templates (time, period, sort_order) VALUES (?, ?, ?)',
    args: [time, period, index]
  })), 'write');

  await migrateLegacyBookings();
}

async function migrateLegacyBookings() {
  const legacy = await db.execute(
    "SELECT id, reference, date, time, tableIds, status FROM bookings WHERE status != 'cancelled'"
  );

  for (const booking of legacy.rows) {
    const reference = booking.reference || `legacy-${booking.id}`;
    if (!booking.reference) {
      await db.execute({
        sql: 'UPDATE bookings SET reference = ? WHERE id = ?',
        args: [reference, booking.id]
      });
    }

    let tableIds = [];
    try {
      tableIds = JSON.parse(booking.tableIds || '[]');
    } catch {
      tableIds = [];
    }

    if (!tableIds.length || !booking.date || !booking.time) continue;
    const slot = await db.execute({
      sql: 'SELECT id FROM slot_templates WHERE time = ?',
      args: [booking.time]
    });
    if (!slot.rows.length) continue;

    await db.batch(tableIds.map((tableId) => ({
      sql: `INSERT OR IGNORE INTO allocations
        (booking_reference, slot_id, date, time, table_id) VALUES (?, ?, ?, ?, ?)`,
      args: [reference, slot.rows[0].id, booking.date, booking.time, Number(tableId)]
    })), 'write');
  }
}

function todayInCafeTimezone() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map(({ type, value: partValue }) => [type, partValue]));
  return `${value.year}-${value.month}-${value.day}`;
}

function isBookableDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  const today = new Date(`${todayInCafeTimezone()}T00:00:00Z`);
  const lastDay = new Date(today);
  lastDay.setUTCDate(lastDay.getUTCDate() + 90);
  return parsed >= today && parsed <= lastDay;
}

function formatDate(value) {
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(`${value}T00:00:00Z`));
}

function cleanText(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function validateBooking(payload) {
  const booking = {
    name: cleanText(payload.name, 80),
    phone: cleanText(payload.phone, 24),
    email: cleanText(payload.email, 120).toLowerCase(),
    notes: cleanText(payload.notes, 500),
    date: cleanText(payload.date, 10),
    time: cleanText(payload.time, 20),
    guests: Number(payload.guests)
  };

  if (booking.name.length < 2) return { error: 'Please enter a valid name.' };
  if (!/^\+?[\d\s()-]{10,24}$/.test(booking.phone) || booking.phone.replace(/\D/g, '').length < 10) {
    return { error: 'Please enter a valid phone number.' };
  }
  if (booking.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)) {
    return { error: 'Please enter a valid email address.' };
  }
  if (!isBookableDate(booking.date)) return { error: 'Choose a date within the next 90 days.' };
  if (!Number.isInteger(booking.guests) || booking.guests < 1 || booking.guests > 12) {
    return { error: 'Reservations can include 1 to 12 guests.' };
  }
  if (!booking.time) return { error: 'Please choose a time.' };
  return { booking };
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left || '');
  const rightBuffer = Buffer.from(right || '');
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function adminAuth(req, res, next) {
  const adminUser = process.env.ADMIN_USER || (isVercel ? '' : 'admin');
  const adminPass = process.env.ADMIN_PASS || (isVercel ? '' : 'nook-local');

  if (!adminUser || !adminPass) {
    return res.status(503).json({ error: 'Admin access is not configured.' });
  }

  const [scheme, token] = String(req.headers.authorization || '').split(' ');
  let credentials = ['', ''];
  try {
    if (scheme === 'Basic' && token) credentials = Buffer.from(token, 'base64').toString('utf8').split(':');
  } catch {
    credentials = ['', ''];
  }

  if (safeEqual(credentials[0], adminUser) && safeEqual(credentials.slice(1).join(':'), adminPass)) {
    return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="The Nook Admin"');
  return res.status(401).json({ error: 'Invalid admin credentials.' });
}

async function getSlots(date) {
  const [slotsResult, allocationsResult, blocksResult] = await Promise.all([
    db.execute('SELECT id, time, period FROM slot_templates ORDER BY sort_order'),
    db.execute({ sql: 'SELECT time, table_id FROM allocations WHERE date = ?', args: [date] }),
    db.execute({ sql: 'SELECT slot_id, table_id FROM table_blocks WHERE date = ?', args: [date] })
  ]);

  const booked = new Set(allocationsResult.rows.map((row) => `${row.time}:${row.table_id}`));
  const blocked = new Set(blocksResult.rows.map((row) => `${row.slot_id}:${row.table_id}`));

  return slotsResult.rows.map((slot) => {
    const tables = Array.from({ length: 10 }, (_, index) => {
      const id = index + 1;
      let status = 'available';
      if (blocked.has(`${slot.id}:${id}`)) status = 'blocked';
      if (booked.has(`${slot.time}:${id}`)) status = 'booked';
      return { id, status };
    });
    const availableTables = tables.filter((table) => table.status === 'available').length;
    return {
      id: Number(slot.id),
      time: slot.time,
      period: slot.period,
      status: availableTables === 0 ? 'full' : availableTables <= 2 ? 'filling-fast' : 'available',
      seats: availableTables * 4,
      tables
    };
  });
}

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', async (req, res, next) => {
  try {
    await ensureSchema();
    res.json({ ok: true, database: process.env.TURSO_DATABASE_URL ? 'turso' : isVercel ? 'temporary' : 'local' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/slots', async (req, res, next) => {
  try {
    await ensureSchema();
    const date = cleanText(req.query.date || todayInCafeTimezone(), 10);
    if (!isBookableDate(date)) return res.status(400).json({ error: 'Invalid reservation date.' });
    return res.json(await getSlots(date));
  } catch (error) {
    return next(error);
  }
});

app.post('/api/bookings', async (req, res, next) => {
  try {
    await ensureSchema();
    const validated = validateBooking(req.body || {});
    if (validated.error) return res.status(400).json({ error: validated.error });
    const booking = validated.booking;

    const slotResult = await db.execute({
      sql: 'SELECT id FROM slot_templates WHERE time = ?',
      args: [booking.time]
    });
    if (!slotResult.rows.length) return res.status(404).json({ error: 'That time slot is no longer available.' });

    const slotId = Number(slotResult.rows[0].id);
    const slots = await getSlots(booking.date);
    const slot = slots.find((item) => item.id === slotId);
    const tablesNeeded = Math.ceil(booking.guests / 4);
    const assignedIds = slot.tables
      .filter((table) => table.status === 'available')
      .slice(0, tablesNeeded)
      .map((table) => table.id);

    if (assignedIds.length < tablesNeeded) {
      return res.status(409).json({ error: 'That slot just filled up. Please choose another time.' });
    }

    const reference = `NOOK-${crypto.randomUUID().split('-')[0].toUpperCase()}`;
    const bookedAt = new Date().toISOString();
    const dateFormatted = formatDate(booking.date);

    try {
      await db.batch([
        {
          sql: `INSERT INTO bookings
            (reference, name, phone, email, notes, date, dateFormatted, time, guests, status, bookedAt, tableIds)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
          args: [
            reference,
            booking.name,
            booking.phone,
            booking.email,
            booking.notes,
            booking.date,
            dateFormatted,
            booking.time,
            booking.guests,
            bookedAt,
            JSON.stringify(assignedIds)
          ]
        },
        ...assignedIds.map((tableId) => ({
          sql: `INSERT INTO allocations
            (booking_reference, slot_id, date, time, table_id) VALUES (?, ?, ?, ?, ?)`,
          args: [reference, slotId, booking.date, booking.time, tableId]
        }))
      ], 'write');
    } catch (error) {
      if (/unique|constraint/i.test(String(error.message))) {
        return res.status(409).json({ error: 'That slot just changed. Please review the latest availability.' });
      }
      throw error;
    }

    return res.status(201).json({
      success: true,
      booking: {
        reference,
        ...booking,
        dateFormatted,
        bookedAt,
        tableIds: assignedIds,
        status: 'confirmed'
      }
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/bookings', adminAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const result = await db.execute('SELECT * FROM bookings ORDER BY bookedAt DESC, id DESC');
    return res.json(result.rows.map((row) => ({ ...row, id: Number(row.id), guests: Number(row.guests) })));
  } catch (error) {
    return next(error);
  }
});

app.put('/api/bookings/:id/cancel', adminAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId < 1) return res.status(400).json({ error: 'Invalid booking.' });

    const result = await db.execute({
      sql: 'SELECT reference, status FROM bookings WHERE id = ?',
      args: [bookingId]
    });
    if (!result.rows.length) return res.status(404).json({ error: 'Booking not found.' });
    if (result.rows[0].status === 'cancelled') return res.status(409).json({ error: 'Booking is already cancelled.' });

    await db.batch([
      { sql: "UPDATE bookings SET status = 'cancelled' WHERE id = ?", args: [bookingId] },
      { sql: 'DELETE FROM allocations WHERE booking_reference = ?', args: [result.rows[0].reference] }
    ], 'write');
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/slots/:slotId/table/:tableId', adminAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const slotId = Number(req.params.slotId);
    const tableId = Number(req.params.tableId);
    const date = cleanText(req.body.date, 10);
    const status = cleanText(req.body.status, 16);
    if (!Number.isInteger(slotId) || !Number.isInteger(tableId) || tableId < 1 || tableId > 10) {
      return res.status(400).json({ error: 'Invalid table.' });
    }
    if (!isBookableDate(date)) return res.status(400).json({ error: 'Invalid date.' });
    if (!['available', 'blocked'].includes(status)) return res.status(400).json({ error: 'Invalid table status.' });

    const slotResult = await db.execute({ sql: 'SELECT time FROM slot_templates WHERE id = ?', args: [slotId] });
    if (!slotResult.rows.length) return res.status(404).json({ error: 'Slot not found.' });

    if (status === 'blocked') {
      const occupied = await db.execute({
        sql: 'SELECT 1 FROM allocations WHERE date = ? AND time = ? AND table_id = ? LIMIT 1',
        args: [date, slotResult.rows[0].time, tableId]
      });
      if (occupied.rows.length) return res.status(409).json({ error: 'This table already has a reservation.' });
      await db.execute({
        sql: 'INSERT OR IGNORE INTO table_blocks (slot_id, date, table_id) VALUES (?, ?, ?)',
        args: [slotId, date, tableId]
      });
    } else {
      await db.execute({
        sql: 'DELETE FROM table_blocks WHERE slot_id = ? AND date = ? AND table_id = ?',
        args: [slotId, date, tableId]
      });
    }
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/stats', adminAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const today = todayInCafeTimezone();
    const result = await db.execute({
      sql: `SELECT
        COUNT(*) AS totalBookings,
        COALESCE(SUM(guests), 0) AS totalGuests,
        COALESCE(SUM(CASE WHEN date = ? THEN 1 ELSE 0 END), 0) AS todayBookings,
        COALESCE(SUM(CASE WHEN date >= ? THEN 1 ELSE 0 END), 0) AS upcomingBookings
        FROM bookings WHERE status = 'confirmed'`,
      args: [today, today]
    });
    const stats = result.rows[0];
    return res.json({
      totalBookings: Number(stats.totalBookings),
      totalGuests: Number(stats.totalGuests),
      todayBookings: Number(stats.todayBookings),
      upcomingBookings: Number(stats.upcomingBookings)
    });
  } catch (error) {
    return next(error);
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found.' }));

app.use((error, req, res, next) => {
  console.error('Request failed:', error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

module.exports = app;
