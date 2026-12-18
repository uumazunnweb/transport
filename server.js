require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { makePool } = require('./db');
const { setup } = require('./setup');
const { regNo, lagosToday } = require('./numbers');

const isProd = process.env.NODE_ENV === 'production';
const JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET || (isProd && JWT_SECRET.length < 32)) throw new Error('JWT_SECRET is missing or too short. Use a random text of at least 32 characters.');
const allowedOrigins = (process.env.FRONTEND_ORIGIN || '').split(',').map(x => x.trim().replace(/\/+$/, '')).filter(Boolean);
if (isProd && !allowedOrigins.length) throw new Error('FRONTEND_ORIGIN is required in production: put the address of your Whogohost website, e.g. https://transport.umazun.com.ng');

const pool = makePool(process.env.DATABASE_URL, { max: Number(process.env.DB_POOL_MAX || 5) });
pool.on('error', e => console.error('db pool', e.message));
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });

async function audit(req, action, entity, ref, detail, db) {
  try {
    await (db || pool).query('INSERT INTO audit_logs(user_id,user_name,action,entity,entity_ref,detail,ip) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [req.user ? req.user.id : null, req.user ? req.user.display_name : 'public', action, entity || null, ref ? String(ref) : null, detail ? String(detail).slice(0, 500) : null, req.ip]);
  } catch (e) { console.error('audit', e.message); }
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet());
app.use(compression());
app.use(morgan(isProd ? 'combined' : 'dev'));
app.use(cors({
  origin(o, cb) { if (!o || !allowedOrigins.length || allowedOrigins.includes(o.replace(/\/+$/, ''))) return cb(null, true); cb(Object.assign(new Error('This website address is not allowed. Set FRONTEND_ORIGIN on the server to exactly ' + o), { status: 403 })); },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], maxAge: 600 }));
app.use(express.json({ limit: '700kb' }));
app.use('/api/', rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));

app.get('/', (req, res) => res.json({ service: 'UMAZUN STATE TRANSPORT SERVICES API', status: 'running', health: '/api/health' }));
app.get('/api/health', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'ok', service: 'UMAZUN STATE TRANSPORT SERVICES API', database: 'connected', time: new Date().toISOString() }); }
  catch (e) { console.error('health', e.message); res.status(503).json({ status: 'error', database: 'not connected' }); }
});

// ---------- public: verify a vehicle and send a complaint (no sign-in, no personal data shown) ----------
const publicLimiter = rateLimit({ windowMs: 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please wait a minute.' } });
const TODAY = "(now() AT TIME ZONE 'Africa/Lagos')::date";
const CATS = { KKN: 'Keke Napep', TXI: 'Taxi', OKD: 'Okada' };
app.get('/api/public/verify', publicLimiter, wrap(async (req, res) => {
  const no = String(req.query.no || '').trim().slice(0, 40);
  if (no.length < 3) return res.json({ found: false });
  const v = (await pool.query(`SELECT t.vehicle_no, t.plate_no, t.category, t.make, t.model, t.colour, t.status,
      (SELECT expiry_date FROM permits WHERE vehicle_id=t.id AND status='Active' ORDER BY expiry_date DESC LIMIT 1) AS permit_expiry
      FROM vehicles t WHERE upper(t.vehicle_no)=upper($1) OR upper(t.plate_no)=upper($1)`, [no])).rows[0];
  if (!v) return res.json({ found: false });
  const exp = v.permit_expiry ? String(v.permit_expiry).slice(0, 10) : null;
  const status = v.status === 'Suspended' ? 'Suspended' : v.status === 'Retired' ? 'Retired' : !exp ? 'No permit' : exp < lagosToday() ? 'Expired' : 'Valid';
  res.json({ found: true, vehicle_no: v.vehicle_no, plate_no: v.plate_no, category: v.category, category_name: CATS[v.category], make: v.make, model: v.model, colour: v.colour, status, permit_expiry: exp });
}));
app.post('/api/public/complaints', publicLimiter, wrap(async (req, res) => {
  const b = req.body, details = String(b.details || '').trim().slice(0, 1500);
  if (details.length < 10) throw bad('Please describe the problem (at least 10 characters)');
  const no = String(b.vehicle_no || '').trim().slice(0, 40);
  const v = no ? (await pool.query('SELECT id FROM vehicles WHERE upper(vehicle_no)=upper($1) OR upper(plate_no)=upper($1)', [no])).rows[0] : null;
  const cats = ['Overcharging', 'Reckless driving', 'Harassment', 'Unregistered vehicle', 'Unsafe vehicle', 'Other'];
  const ref = await regNo(pool, 'CMP');
  await pool.query("INSERT INTO complaints(complaint_no,vehicle_id,complainant_name,phone,category,details,source) VALUES($1,$2,$3,$4,$5,$6,'Public')",
    [ref, v ? v.id : null, String(b.name || '').trim().slice(0, 120) || null, String(b.phone || '').trim().slice(0, 30) || null, cats.includes(b.category) ? b.category : 'Other', (no && !v ? `[Vehicle given: ${no}] ` : '') + details]);
  res.status(201).json({ complaint_no: ref });
}));

// ---------- sign in ----------
const userOut = u => ({ id: u.id, name: u.display_name, email: u.email, username: u.username, staffNo: u.staff_no, role: u.role_key, roleName: u.role_name, permissions: u.permissions, mustChangePassword: u.must_change_password });
const USER_SQL = 'SELECT u.*, r.role_key, r.name AS role_name, r.permissions FROM users u JOIN roles r ON r.id=u.role_id';
const DUMMY = bcrypt.hashSync('not-a-real-password', 10);
app.post('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many sign-in attempts. Please wait 15 minutes.' } }), wrap(async (req, res) => {
  const id = String(req.body.username || req.body.email || '').trim(), pw = String(req.body.password || '');
  if (!id || !pw) throw bad('Username and password are required');
  const u = (await pool.query(`${USER_SQL} WHERE lower(u.email)=lower($1) OR lower(u.username)=lower($1) OR upper(u.staff_no)=upper($1)`, [id])).rows[0];
  const ok = await bcrypt.compare(pw, u ? u.password_hash : DUMMY);
  if (!u || !ok || !u.active) { await audit({ ip: req.ip, user: null }, 'Failed sign-in', 'auth', id.slice(0, 60)); throw bad('Invalid login details', 401); }
  await pool.query('UPDATE users SET last_login=now() WHERE id=$1', [u.id]);
  req.user = u; await audit(req, 'Signed in', 'auth', u.staff_no);
  res.json({ token: jwt.sign({ sub: u.id }, JWT_SECRET, { expiresIn: '8h' }), user: userOut(u) });
}));

// everything below needs a valid sign-in
app.use('/api', wrap(async (req, res, next) => {
  const h = req.headers.authorization || '', tok = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!tok) throw bad('Please sign in', 401);
  let p; try { p = jwt.verify(tok, JWT_SECRET); } catch (e) { throw bad('Session expired. Please sign in again.', 401); }
  const u = (await pool.query(`${USER_SQL} WHERE u.id=$1`, [p.sub])).rows[0];
  if (!u || !u.active) throw bad('Account is not active', 401);
  req.user = u; next();
}));
app.get('/api/auth/me', (req, res) => res.json({ user: userOut(req.user) }));
app.post('/api/auth/change-password', wrap(async (req, res) => {
  const cur = String(req.body.current || ''), pw = String(req.body.password || '');
  if (!(await bcrypt.compare(cur, req.user.password_hash))) throw bad('Current password is not correct');
  if (pw.length < 10 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw bad('New password must have at least 10 characters, with letters and numbers');
  if (pw === cur) throw bad('Choose a different password');
  await pool.query('UPDATE users SET password_hash=$1, must_change_password=false WHERE id=$2', [await bcrypt.hash(pw, 12), req.user.id]);
  await audit(req, 'Password changed', 'auth', req.user.staff_no); res.json({ ok: true });
}));

require('./routes')(app, { pool, wrap, audit });

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {            // eslint-disable-line
  const NICE = { vehicles_chassis_key: 'This chassis number is already registered.', vehicles_plate_key: 'This plate number is already registered.', operators_nin_key: 'An operator with this NIN is already registered.', users_email_key: 'This email is already used.', users_username_idx: 'This username is already used.', users_username_key: 'This username is already used.' };
  if (err.code === '23505') return res.status(409).json({ error: NICE[err.constraint] || 'This record already exists.' });
  if (err.code === '23503') return res.status(400).json({ error: 'A linked record was not found.' });
  if (err.code === '22P02' || err.code === '22007' || err.code === '22003') return res.status(400).json({ error: 'A value is not valid.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request.' });
  const s = err.status || 500; if (s >= 500) console.error(err);
  res.status(s).json({ error: s >= 500 ? 'Internal server error' : err.message });
});

process.on('unhandledRejection', e => console.error('unhandledRejection', e && e.message || e));
const PORT = process.env.PORT || 4000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`UMAZUN STATE TRANSPORT SERVICES API listening on ${PORT}`);
  setup(pool).then(() => console.log('[setup] Ready.')).catch(e => { console.error('[setup] FAILED:', e.message); process.exit(1); });
});
