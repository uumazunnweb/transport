// All API routes (after login). Every list is paged; every change is written to the audit log.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { regNo, lagosToday } = require('./numbers');

const TODAY = "(now() AT TIME ZONE 'Africa/Lagos')::date";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const CATS = { KKN: 'Keke Napep', TXI: 'Taxi', OKD: 'Okada' };
const PERMIT_MONTHS = Math.max(1, parseInt(process.env.PERMIT_MONTHS || '12', 10) || 12);
const has = (u, k, write) => u.permissions.includes(k) || (!write && u.permissions.includes(k + '_view'));
const need = (k, write = false) => (req, res, next) => has(req.user, k, write) ? next() : res.status(403).json({ error: 'You do not have permission for this action.' });

function addDays(d, n) { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); }
function addMonths(d, n) { const [y, m, dd] = d.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1 + n, dd)); if (dt.getUTCDate() !== dd) dt.setUTCDate(0); return dt.toISOString().slice(0, 10); }
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !isNaN(Date.parse(v));

function clean(fields, body, partial) {
  const out = {};
  for (const f of fields) {
    let v = body[f.name];
    if (v === undefined) { if (partial) continue; v = null; }
    if (typeof v === 'string') v = v.trim();
    if (v === '') v = null;
    const label = f.label || f.name;
    if (v === null) { if (f.required) throw bad(`${label} is required`); out[f.name] = null; continue; }
    switch (f.type) {
      case 'int': if (!/^-?\d+$/.test(String(v))) throw bad(`${label} must be a whole number`); v = parseInt(v, 10); break;
      case 'num': v = Number(v); if (!isFinite(v) || v < 0) throw bad(`${label} must be a number`); break;
      case 'date': if (!isDate(v)) throw bad(`${label} must be a date (YYYY-MM-DD)`); break;
      case 'bool': v = v === true || v === 'true' || v === '1' || v === 1; break;
      case 'uuid': if (!UUID.test(String(v))) throw bad(`${label} is not valid`); break;
      default: v = String(v); if (v.length > (f.max || 500)) throw bad(`${label} is too long`);
    }
    if (f.upper) v = String(v).toUpperCase();
    if (f.in && !f.in.includes(v)) throw bad(`${label} must be one of: ${f.in.join(', ')}`);
    out[f.name] = v;
  }
  return out;
}
const paging = req => { const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '25', 10) || 25)); const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1); return { limit, page, offset: (page - 1) * limit }; };
const tempPassword = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; let s = ''; for (let i = 0; i < 10; i++) s += a[crypto.randomInt(a.length)]; return s + '#7'; };

module.exports = function mount(app, { pool, wrap, audit }) {
  async function tx(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { try { await c.query('ROLLBACK'); } catch (x) {} throw e; } finally { c.release(); } }
  const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

  // ---------- generic resource: list / get / create / update / (delete) ----------
  function resource(cfg) {
    const base = '/api/' + cfg.path, writable = cfg.fields.filter(f => !(cfg.immutable || []).includes(f.name));
    app.get(base, need(cfg.perm), wrap(async (req, res) => {
      const { limit, page, offset } = paging(req); const params = [], where = [];
      if (req.query.q && cfg.search) { params.push('%' + String(req.query.q).trim() + '%'); where.push('(' + cfg.search.map(c => `${c}::text ILIKE $${params.length}`).join(' OR ') + ')'); }
      for (const f of cfg.filters || []) if (req.query[f]) { params.push(String(req.query[f])); where.push(`t.${f} = $${params.length}`); }
      if (cfg.extraWhere) { const w = cfg.extraWhere(req, params); if (w) where.push(w); }
      const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const agg = (await pool.query(`SELECT count(*)::int AS n${cfg.sum ? `, COALESCE(sum(${cfg.sum}),0)::float AS total` : ''} FROM ${cfg.from} ${W}`, params)).rows[0];
      const rows = (await pool.query(`SELECT ${cfg.select} FROM ${cfg.from} ${W} ORDER BY ${cfg.order || 't.created_at DESC'} LIMIT ${limit} OFFSET ${offset}`, params)).rows;
      res.json({ data: rows, total: agg.n, sum: agg.total, page, limit });
    }));
    app.get(base + '/:id', need(cfg.perm), wrap(async (req, res) => {
      if (!UUID.test(req.params.id)) throw bad('Not found', 404);
      const r = await one(`SELECT ${cfg.select} FROM ${cfg.from} WHERE t.id = $1`, [req.params.id]);
      if (!r) throw bad('Not found', 404); res.json(r);
    }));
    if (!cfg.noCreate) app.post(base, need(cfg.perm, true), wrap(async (req, res) => {
      const row = await tx(async c => {
        const d = clean(cfg.fields, req.body, false);
        if (cfg.beforeCreate) await cfg.beforeCreate(d, req, c);
        if (cfg.numberCol) d[cfg.numberCol] = await regNo(c, typeof cfg.prefix === 'function' ? cfg.prefix(d) : cfg.prefix);
        if (cfg.hasCreatedBy !== false) d.created_by = req.user.id;
        const cols = Object.keys(d);
        const r = await c.query(`INSERT INTO ${cfg.table}(${cols.join(',')}) VALUES(${cols.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`, cols.map(k => d[k]));
        await audit(req, 'Created ' + cfg.label, cfg.path, d[cfg.numberCol] || r.rows[0].id, null, c);
        return r.rows[0];
      });
      res.status(201).json(await one(`SELECT ${cfg.select} FROM ${cfg.from} WHERE t.id = $1`, [row.id]));
    }));
    if (!cfg.noUpdate) app.put(base + '/:id', need(cfg.perm, true), wrap(async (req, res) => {
      if (!UUID.test(req.params.id)) throw bad('Not found', 404);
      const d = clean(writable, req.body, true); const cols = Object.keys(d);
      if (!cols.length) throw bad('Nothing to update');
      if (cfg.beforeUpdate) await cfg.beforeUpdate(d, req);
      const r = await pool.query(`UPDATE ${cfg.table} SET ${cols.map((k, i) => `${k}=$${i + 1}`).join(',')} WHERE id=$${cols.length + 1} RETURNING id, ${cfg.numberCol || 'id'} AS ref`, [...cols.map(k => d[k]), req.params.id]);
      if (!r.rowCount) throw bad('Not found', 404);
      await audit(req, 'Updated ' + cfg.label, cfg.path, r.rows[0].ref, cols.join(', '));
      res.json(await one(`SELECT ${cfg.select} FROM ${cfg.from} WHERE t.id = $1`, [req.params.id]));
    }));
    if (cfg.deletable) app.delete(base + '/:id', need(cfg.perm, true), wrap(async (req, res) => {
      if (!UUID.test(req.params.id)) throw bad('Not found', 404);
      const r = await pool.query(`DELETE FROM ${cfg.table} WHERE id=$1 RETURNING ${cfg.numberCol || 'id'} AS ref`, [req.params.id]);
      if (!r.rowCount) throw bad('Not found', 404);
      await audit(req, 'Deleted ' + cfg.label, cfg.path, r.rows[0].ref); res.json({ ok: true });
    }));
  }
  const exists = async (c, table, id, label) => { if (!id) return null; const r = (await c.query(`SELECT * FROM ${table} WHERE id=$1`, [id])).rows[0]; if (!r) throw bad(`${label} not found`); return r; };

  // ---------- simple resources ----------
  resource({ path: 'parks', label: 'park', perm: 'parks', table: 'parks', from: 'parks t', select: 't.*', numberCol: 'park_no', prefix: 'PRK', deletable: true, search: ['t.name', 't.zone', 't.lga', 't.park_no'],
    fields: [{ name: 'name', required: true }, { name: 'zone' }, { name: 'lga' }, { name: 'capacity_kkn', type: 'int', label: 'Keke Napep capacity' }, { name: 'capacity_txi', type: 'int', label: 'Taxi capacity' }, { name: 'capacity_okd', type: 'int', label: 'Okada capacity' }, { name: 'notes' }] });
  resource({ path: 'routes', label: 'route', perm: 'parks', table: 'routes', from: 'routes t', select: 't.*', numberCol: 'route_no', prefix: 'RTE', deletable: true, search: ['t.name', 't.start_point', 't.end_point', 't.route_no'],
    fields: [{ name: 'name', required: true }, { name: 'start_point' }, { name: 'end_point' }, { name: 'categories' }, { name: 'notes' }] });
  resource({ path: 'unions', label: 'union', perm: 'unions', table: 'unions', from: 'unions t', select: 't.*, (SELECT count(*)::int FROM operators o WHERE o.union_id = t.id) AS members', numberCol: 'union_no', prefix: 'UNI', deletable: true, search: ['t.name', 't.leader', 't.union_no'],
    fields: [{ name: 'name', required: true }, { name: 'leader' }, { name: 'phone', max: 30 }, { name: 'notes' }] });
  const DOC_TYPES = ["Driver's / Rider's licence", 'NIN slip', 'Vehicle papers', 'Purchase receipt', 'Insurance', 'Roadworthiness certificate', 'Guarantor form', 'Union letter', 'Passport photo', 'Other'];
  resource({ path: 'documents', label: 'document', perm: 'documents', table: 'documents', numberCol: 'doc_no', prefix: 'DOC', search: ['t.doc_no', 't.doc_type', 't.reference_no', 'o.full_name', 'v.vehicle_no'], filters: ['doc_type', 'operator_id', 'vehicle_id'], deletable: true,
    from: 'documents t LEFT JOIN operators o ON o.id=t.operator_id LEFT JOIN vehicles v ON v.id=t.vehicle_id', select: 't.*, o.full_name AS operator_name, o.operator_no, v.vehicle_no, v.plate_no',
    fields: [{ name: 'operator_id', type: 'uuid' }, { name: 'vehicle_id', type: 'uuid' }, { name: 'doc_type', required: true, in: DOC_TYPES, label: 'Document type' }, { name: 'reference_no' }, { name: 'expiry_date', type: 'date' }, { name: 'verified', type: 'bool' }, { name: 'notes' }],
    beforeCreate: async (d, req, c) => { if (!d.operator_id && !d.vehicle_id) throw bad('Choose an operator or a vehicle for this document'); await exists(c, 'operators', d.operator_id, 'Operator'); await exists(c, 'vehicles', d.vehicle_id, 'Vehicle'); } });
  const COMPLAINT_CATS = ['Overcharging', 'Reckless driving', 'Harassment', 'Unregistered vehicle', 'Unsafe vehicle', 'Other'];
  resource({ path: 'complaints', label: 'complaint', perm: 'complaints', table: 'complaints', numberCol: 'complaint_no', prefix: 'CMP', search: ['t.complaint_no', 't.complainant_name', 't.details', 'v.vehicle_no', 'v.plate_no'], filters: ['status', 'category'],
    from: 'complaints t LEFT JOIN vehicles v ON v.id=t.vehicle_id', select: 't.*, v.vehicle_no, v.plate_no',
    fields: [{ name: 'vehicle_id', type: 'uuid' }, { name: 'complainant_name' }, { name: 'phone', max: 30 }, { name: 'category', in: COMPLAINT_CATS }, { name: 'details', required: true }, { name: 'status', in: ['Open', 'Investigating', 'Resolved', 'Closed'] }, { name: 'resolution' }],
    beforeCreate: async (d, req, c) => { await exists(c, 'vehicles', d.vehicle_id, 'Vehicle'); d.status = d.status || 'Open'; d.source = 'Staff'; } });
  resource({ path: 'inspections', label: 'inspection', perm: 'inspections', table: 'inspections', numberCol: 'inspection_no', prefix: 'INS', hasCreatedBy: false, filters: ['result'], search: ['t.inspection_no', 'v.vehicle_no', 'v.plate_no'],
    from: 'inspections t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN users u ON u.id=t.inspector_id', select: 't.*, v.vehicle_no, v.plate_no, v.category, u.display_name AS inspector', order: 't.inspected_on DESC, t.created_at DESC',
    fields: [{ name: 'vehicle_id', type: 'uuid', required: true }, { name: 'result', required: true, in: ['Pass', 'Fail'] }, { name: 'notes' }, { name: 'inspected_on', type: 'date' }, { name: 'next_due', type: 'date' }], immutable: ['vehicle_id'],
    beforeCreate: async (d, req, c) => { await exists(c, 'vehicles', d.vehicle_id, 'Vehicle'); d.inspected_on = d.inspected_on || lagosToday(); if (!d.next_due && d.result === 'Pass') d.next_due = addMonths(d.inspected_on, 12); d.inspector_id = req.user.id; } });
  const OFFENCES = ['Operating without permit', 'Expired permit', 'Overloading', 'Reckless driving', 'Overcharging', 'Unregistered vehicle', 'Operating in a restricted zone', 'No helmet', 'Other'];
  resource({ path: 'offences', label: 'offence', perm: 'offences', table: 'offences', numberCol: 'offence_no', prefix: 'OFN', hasCreatedBy: false, filters: ['status', 'offence_type'], search: ['t.offence_no', 'v.vehicle_no', 'v.plate_no', 'o.full_name'],
    from: 'offences t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN operators o ON o.id=t.operator_id', select: 't.*, v.vehicle_no, v.plate_no, v.category, o.full_name AS operator_name',
    fields: [{ name: 'vehicle_id', type: 'uuid', required: true }, { name: 'offence_type', required: true, in: OFFENCES }, { name: 'description' }, { name: 'location' }, { name: 'fine_amount', type: 'num' }], immutable: ['vehicle_id'],
    beforeCreate: async (d, req, c) => { const v = await exists(c, 'vehicles', d.vehicle_id, 'Vehicle'); d.operator_id = v.operator_id; d.fine_amount = d.fine_amount || 0; d.issued_by = req.user.id; } });
  app.post('/api/offences/:id/status', need('offences', true), wrap(async (req, res) => {
    const status = req.body.status, note = (req.body.note || '').trim() || null;
    if (!['Open', 'Appealed', 'Waived'].includes(status)) throw bad('Status must be Open, Appealed or Waived');
    if (status === 'Waived' && !has(req.user, 'offences_admin', true)) throw bad('Only the Legal Officer or management can waive a fine', 403);
    const o = await one('SELECT * FROM offences WHERE id=$1', [UUID.test(req.params.id) ? req.params.id : null]); if (!o) throw bad('Not found', 404);
    if (o.status === 'Paid') throw bad('A paid fine cannot be changed');
    await pool.query('UPDATE offences SET status=$1, appeal_note=COALESCE($2,appeal_note), decided_by=$3 WHERE id=$4', [status, note, req.user.id, o.id]);
    await audit(req, 'Offence set to ' + status, 'offences', o.offence_no, note); res.json({ ok: true });
  }));

  // ---------- operators ----------
  resource({ path: 'operators', label: 'operator', perm: 'operators', table: 'operators', numberCol: 'operator_no', prefix: 'OPR', filters: ['status', 'gender'], search: ['t.full_name', 't.operator_no', 't.phone', 't.nin', 't.licence_no'],
    from: 'operators t LEFT JOIN unions un ON un.id=t.union_id LEFT JOIN parks p ON p.id=t.park_id',
    select: 't.id,t.operator_no,t.full_name,t.gender,t.dob,t.phone,t.nin,t.address,t.lga,t.state_of_origin,t.licence_no,t.guarantor_name,t.guarantor_phone,t.guarantor_address,t.union_id,t.park_id,t.status,t.notes,t.created_at,(t.photo IS NOT NULL) AS has_photo,un.name AS union_name,p.name AS park_name,(SELECT count(*)::int FROM vehicles v WHERE v.operator_id=t.id) AS vehicle_count',
    fields: [{ name: 'full_name', required: true, label: 'Full name' }, { name: 'gender', in: ['Male', 'Female'] }, { name: 'dob', type: 'date', label: 'Date of birth' }, { name: 'phone', max: 30 }, { name: 'nin', max: 20, label: 'NIN' }, { name: 'address' }, { name: 'lga', label: 'LGA' }, { name: 'state_of_origin' },
      { name: 'licence_no', upper: true, label: "Driver's / rider's licence no." }, { name: 'guarantor_name' }, { name: 'guarantor_phone', max: 30 }, { name: 'guarantor_address' }, { name: 'union_id', type: 'uuid' }, { name: 'park_id', type: 'uuid' }, { name: 'status', in: ['Active', 'Suspended'] }, { name: 'notes' }],
    beforeCreate: async (d, req, c) => { await exists(c, 'unions', d.union_id, 'Union'); await exists(c, 'parks', d.park_id, 'Park'); d.status = d.status || 'Active'; } });
  app.put('/api/operators/:id/photo', need('operators', true), wrap(async (req, res) => {
    const img = String(req.body.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 450000) throw bad('Photo must be a JPEG, PNG or WEBP picture under 300 KB');
    const r = await pool.query('UPDATE operators SET photo=$1 WHERE id=$2 RETURNING operator_no', [img, UUID.test(req.params.id) ? req.params.id : null]);
    if (!r.rowCount) throw bad('Not found', 404); await audit(req, 'Photo saved', 'operators', r.rows[0].operator_no); res.json({ ok: true });
  }));
  app.get('/api/operators/:id/photo', need('operators'), wrap(async (req, res) => {
    const r = await one('SELECT photo FROM operators WHERE id=$1', [UUID.test(req.params.id) ? req.params.id : null]);
    if (!r || !r.photo) throw bad('No photo', 404);
    const m = r.photo.match(/^data:(image\/[a-z]+);base64,(.+)$/); res.set('Content-Type', m[1]).set('Cache-Control', 'private, max-age=300').send(Buffer.from(m[2], 'base64'));
  }));

  // ---------- vehicles ----------
  const PERMIT_JOIN = `LEFT JOIN LATERAL (SELECT expiry_date FROM permits WHERE vehicle_id=t.id AND status='Active' ORDER BY expiry_date DESC LIMIT 1) pm ON true`;
  const STATE_SQL = `CASE WHEN t.status='Suspended' THEN 'Suspended' WHEN t.status='Retired' THEN 'Retired' WHEN pm.expiry_date IS NULL THEN 'No permit' WHEN pm.expiry_date < ${TODAY} THEN 'Expired' ELSE 'Valid' END`;
  resource({ path: 'vehicles', label: 'vehicle', perm: 'vehicles', table: 'vehicles', numberCol: 'vehicle_no', prefix: d => d.category, filters: ['category', 'status', 'operator_id', 'park_id'], search: ['t.vehicle_no', 't.plate_no', 't.chassis_no', 't.make', 't.owner_name', 'o.full_name', 'o.operator_no'],
    from: `vehicles t JOIN operators o ON o.id=t.operator_id LEFT JOIN parks p ON p.id=t.park_id ${PERMIT_JOIN}`,
    select: `t.*, o.full_name AS operator_name, o.operator_no, o.phone AS operator_phone, p.name AS park_name, pm.expiry_date AS permit_expiry, ${STATE_SQL} AS permit_state`,
    fields: [{ name: 'category', required: true, in: Object.keys(CATS) }, { name: 'plate_no', upper: true, label: 'Plate number' }, { name: 'chassis_no', required: true, upper: true, label: 'Chassis number' }, { name: 'engine_no', upper: true }, { name: 'make' }, { name: 'model' }, { name: 'colour' }, { name: 'year', type: 'int' }, { name: 'owner_name' },
      { name: 'operator_id', type: 'uuid', required: true }, { name: 'park_id', type: 'uuid' }, { name: 'status', in: ['Active', 'Suspended', 'Retired'] }, { name: 'notes' }], immutable: ['category'],
    beforeCreate: async (d, req, c) => { const o = await exists(c, 'operators', d.operator_id, 'Operator'); if (o.status !== 'Active') throw bad('This operator is suspended and cannot register a vehicle'); await exists(c, 'parks', d.park_id, 'Park'); d.status = d.status || 'Active'; } });
  app.get('/api/vehicles/:id/history', need('vehicles'), wrap(async (req, res) => {
    const id = UUID.test(req.params.id) ? req.params.id : null;
    const [permits, inspections, offences, payments, sticker] = await Promise.all([
      pool.query(`SELECT *, CASE WHEN status='Active' AND expiry_date < ${TODAY} THEN 'Expired' WHEN status='Active' THEN 'Valid' ELSE status END AS state FROM permits WHERE vehicle_id=$1 ORDER BY expiry_date DESC`, [id]),
      pool.query('SELECT * FROM inspections WHERE vehicle_id=$1 ORDER BY inspected_on DESC LIMIT 20', [id]),
      pool.query('SELECT * FROM offences WHERE vehicle_id=$1 ORDER BY created_at DESC LIMIT 20', [id]),
      pool.query('SELECT id, receipt_no, fee_type, amount, received_at FROM payments WHERE vehicle_id=$1 ORDER BY received_at DESC LIMIT 20', [id]),
      pool.query("SELECT * FROM stickers WHERE vehicle_id=$1 AND status='Active' ORDER BY issued_at DESC LIMIT 1", [id])]);
    res.json({ permits: permits.rows, inspections: inspections.rows, offences: offences.rows, payments: payments.rows, sticker: sticker.rows[0] || null });
  }));
  app.post('/api/vehicles/:id/status', wrap(async (req, res) => {
    if (!has(req.user, 'vehicles', true) && !has(req.user, 'offences', true)) throw bad('You do not have permission for this action.', 403);
    const status = req.body.status; if (!['Active', 'Suspended', 'Retired'].includes(status)) throw bad('Status must be Active, Suspended or Retired');
    const r = await pool.query('UPDATE vehicles SET status=$1 WHERE id=$2 RETURNING vehicle_no', [status, UUID.test(req.params.id) ? req.params.id : null]);
    if (!r.rowCount) throw bad('Not found', 404); await audit(req, 'Vehicle set to ' + status, 'vehicles', r.rows[0].vehicle_no, (req.body.reason || '').slice(0, 300)); res.json({ ok: true });
  }));
  app.post('/api/vehicles/:id/sticker', need('stickers', true), wrap(async (req, res) => {
    const out = await tx(async c => {
      const v = await exists(c, 'vehicles', UUID.test(req.params.id) ? req.params.id : null, 'Vehicle'); if (!v) throw bad('Vehicle not found', 404);
      await c.query("UPDATE stickers SET status='Replaced' WHERE vehicle_id=$1 AND status='Active'", [v.id]);
      const s = (await c.query('INSERT INTO stickers(sticker_no, vehicle_id, issued_by) VALUES($1,$2,$3) RETURNING *', [await regNo(c, 'STK'), v.id, req.user.id])).rows[0];
      await audit(req, 'Sticker issued', 'stickers', s.sticker_no, v.vehicle_no, c); return s;
    }); res.status(201).json(out);
  }));

  // ---------- permits ----------
  const permitState = `CASE WHEN t.status='Active' AND t.expiry_date < ${TODAY} THEN 'Expired' WHEN t.status='Active' THEN 'Valid' ELSE t.status END`;
  resource({ path: 'permits', label: 'permit', perm: 'permits', table: 'permits', noCreate: true, noUpdate: true, hasCreatedBy: false, filters: [], search: ['t.permit_no', 'v.vehicle_no', 'v.plate_no', 'o.full_name'], order: 't.expiry_date DESC',
    from: 'permits t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN operators o ON o.id=t.operator_id', select: `t.*, ${permitState} AS state, v.vehicle_no, v.plate_no, v.category, o.full_name AS operator_name, o.phone AS operator_phone`, fields: [],
    extraWhere: req => { const s = req.query.state; if (s === 'Valid') return `t.status='Active' AND t.expiry_date >= ${TODAY}`; if (s === 'Expired') return `t.status='Active' AND t.expiry_date < ${TODAY}`; if (s === 'Expiring') return `t.status='Active' AND t.expiry_date BETWEEN ${TODAY} AND ${TODAY} + 30::int`; if (s === 'Suspended' || s === 'Cancelled') return `t.status='${s}'`; if (req.query.vehicle_id && UUID.test(req.query.vehicle_id)) return `t.vehicle_id='${req.query.vehicle_id}'`; return null; } });
  async function issuePermit(req, c, vehicleId, start, expiry, receiptNo, notes, renewedFrom) {
    const v = await exists(c, 'vehicles', vehicleId, 'Vehicle'); if (!v) throw bad('Choose a vehicle');
    if (v.status !== 'Active') throw bad('This vehicle is ' + v.status.toLowerCase() + ' and cannot get a permit');
    const o = await exists(c, 'operators', v.operator_id, 'Operator'); if (o.status !== 'Active') throw bad('The operator of this vehicle is suspended');
    if (process.env.REQUIRE_PAYMENT_FOR_PERMIT === 'true') {
      const pay = receiptNo && (await c.query("SELECT 1 FROM payments WHERE receipt_no=$1 AND vehicle_id=$2 AND fee_type IN ('Registration','Renewal')", [receiptNo, v.id])).rows[0];
      if (!pay) throw bad('A valid Registration or Renewal receipt number for this vehicle is required');
      if ((await c.query('SELECT 1 FROM permits WHERE receipt_no=$1', [receiptNo])).rows[0]) throw bad('This receipt was already used for another permit');
    }
    start = start || lagosToday(); if (!isDate(start)) throw bad('Start date is not valid');
    expiry = expiry || addDays(addMonths(start, PERMIT_MONTHS), -1); if (!isDate(expiry) || expiry < start) throw bad('Expiry date must be after the start date');
    const p = (await c.query('INSERT INTO permits(permit_no,vehicle_id,operator_id,start_date,expiry_date,receipt_no,notes,renewed_from,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
      [await regNo(c, 'PRM'), v.id, v.operator_id, start, expiry, receiptNo || null, notes || null, renewedFrom || null, req.user.id])).rows[0];
    await audit(req, renewedFrom ? 'Permit renewed' : 'Permit issued', 'permits', p.permit_no, `${v.vehicle_no} until ${expiry}`, c); return p;
  }
  app.post('/api/permits', need('permits', true), wrap(async (req, res) => {
    const b = req.body; if (!UUID.test(b.vehicle_id || '')) throw bad('Choose a vehicle');
    res.status(201).json(await tx(c => issuePermit(req, c, b.vehicle_id, (b.start_date || '').trim() || null, (b.expiry_date || '').trim() || null, (b.receipt_no || '').trim() || null, (b.notes || '').trim() || null, null)));
  }));
  app.post('/api/permits/:id/renew', need('permits', true), wrap(async (req, res) => {
    res.status(201).json(await tx(async c => {
      const old = (await c.query('SELECT * FROM permits WHERE id=$1', [UUID.test(req.params.id) ? req.params.id : null])).rows[0]; if (!old) throw bad('Permit not found', 404);
      const today = lagosToday(), oldEnd = String(old.expiry_date).slice(0, 10), start = oldEnd >= today ? addDays(oldEnd, 1) : today;
      return issuePermit(req, c, old.vehicle_id, start, null, (req.body.receipt_no || '').trim() || null, (req.body.notes || '').trim() || null, old.id);
    }));
  }));
  app.post('/api/permits/:id/status', need('permits', true), wrap(async (req, res) => {
    if (!['Active', 'Suspended', 'Cancelled'].includes(req.body.status)) throw bad('Status must be Active, Suspended or Cancelled');
    const r = await pool.query('UPDATE permits SET status=$1 WHERE id=$2 RETURNING permit_no', [req.body.status, UUID.test(req.params.id) ? req.params.id : null]);
    if (!r.rowCount) throw bad('Not found', 404); await audit(req, 'Permit set to ' + req.body.status, 'permits', r.rows[0].permit_no, (req.body.reason || '').slice(0, 300)); res.json({ ok: true });
  }));

  // ---------- fees & payments ----------
  app.get('/api/fees/schedule', need('fees'), wrap(async (req, res) => res.json((await pool.query('SELECT * FROM fee_schedule ORDER BY category, fee_type')).rows)));
  app.put('/api/fees/schedule/:id', need('fees_admin', true), wrap(async (req, res) => {
    const amount = Number(req.body.amount); if (!isFinite(amount) || amount < 0) throw bad('Amount must be a number');
    const r = await pool.query('UPDATE fee_schedule SET amount=$1 WHERE id=$2 RETURNING category, fee_type', [amount, parseInt(req.params.id, 10) || 0]);
    if (!r.rowCount) throw bad('Not found', 404); await audit(req, 'Fee changed', 'fees', `${r.rows[0].category} ${r.rows[0].fee_type}`, 'N' + amount); res.json({ ok: true });
  }));
  resource({ path: 'payments', label: 'payment', perm: 'fees', table: 'payments', noCreate: true, noUpdate: true, hasCreatedBy: false, filters: ['fee_type', 'category', 'received_by'], search: ['t.receipt_no', 'v.vehicle_no', 'v.plate_no', 'o.full_name'], sum: 't.amount', order: 't.received_at DESC',
    from: 'payments t LEFT JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN operators o ON o.id=COALESCE(t.operator_id, v.operator_id) LEFT JOIN users u ON u.id=t.received_by', select: 't.*, v.vehicle_no, v.plate_no, o.full_name AS operator_name, o.operator_no, u.display_name AS officer', fields: [],
    extraWhere: (req, params) => { const w = []; for (const [k, op] of [['from', '>='], ['to', '<=']]) if (isDate(req.query[k])) { params.push(req.query[k]); w.push(`(t.received_at AT TIME ZONE 'Africa/Lagos')::date ${op} $${params.length}`); } return w.join(' AND ') || null; } });
  app.post('/api/payments', need('fees', true), wrap(async (req, res) => {
    const b = req.body, type = b.fee_type;
    if (!['Registration', 'Renewal', 'Sticker Replacement', 'Fine', 'Other'].includes(type)) throw bad('Choose the type of payment');
    const method = ['Cash', 'Transfer', 'POS'].includes(b.method) ? b.method : 'Cash';
    const out = await tx(async c => {
      let v = null, offence = null, operatorId = null, amount = Number(b.amount);
      if (b.vehicle_id) v = await exists(c, 'vehicles', UUID.test(b.vehicle_id) ? b.vehicle_id : null, 'Vehicle');
      if (type === 'Fine') {
        offence = (await c.query('SELECT * FROM offences WHERE id=$1 FOR UPDATE', [UUID.test(b.offence_id || '') ? b.offence_id : null])).rows[0];
        if (!offence) throw bad('Choose the offence being paid'); if (offence.status === 'Paid') throw bad('This fine is already paid');
        if (offence.status === 'Waived') throw bad('This fine was waived'); amount = Number(offence.fine_amount); v = await exists(c, 'vehicles', offence.vehicle_id, 'Vehicle');
      } else if (['Registration', 'Renewal', 'Sticker Replacement'].includes(type)) {
        if (!v) throw bad('Choose the vehicle');
        if (!(amount > 0)) { amount = Number((await c.query('SELECT amount FROM fee_schedule WHERE category=$1 AND fee_type=$2', [v.category, type])).rows[0]?.amount || 0); if (!(amount > 0)) throw bad('The fee for this category is not set yet. Ask the General Manager to set it under Fees > Fee schedule.'); }
      }
      if (!(amount > 0)) throw bad('Amount must be more than zero');
      operatorId = v ? v.operator_id : (b.operator_id && UUID.test(b.operator_id) ? b.operator_id : null);
      const p = (await c.query('INSERT INTO payments(receipt_no,vehicle_id,operator_id,offence_id,category,fee_type,amount,method,reference,notes,received_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
        [await regNo(c, 'RCT'), v ? v.id : null, operatorId, offence ? offence.id : null, v ? v.category : null, type, amount, method, (b.reference || '').trim() || null, (b.notes || '').trim() || null, req.user.id])).rows[0];
      if (offence) await c.query("UPDATE offences SET status='Paid' WHERE id=$1", [offence.id]);
      await audit(req, 'Payment received', 'payments', p.receipt_no, `${type} N${amount}`, c); return p;
    });
    res.status(201).json(out);
  }));

  // ---------- lookups (for the pick-lists in forms) ----------
  const LOOK = {
    vehicles: `SELECT t.id, t.vehicle_no || ' · ' || COALESCE(t.plate_no,'no plate') || ' · ' || o.full_name AS label FROM vehicles t JOIN operators o ON o.id=t.operator_id WHERE t.vehicle_no ILIKE $1 OR t.plate_no ILIKE $1 OR t.chassis_no ILIKE $1 OR o.full_name ILIKE $1 ORDER BY t.created_at DESC LIMIT 15`,
    operators: `SELECT t.id, t.operator_no || ' · ' || t.full_name || COALESCE(' · ' || t.phone,'') AS label FROM operators t WHERE t.full_name ILIKE $1 OR t.operator_no ILIKE $1 OR t.phone ILIKE $1 OR t.nin ILIKE $1 ORDER BY t.created_at DESC LIMIT 15`,
    parks: `SELECT t.id, t.name || COALESCE(' · ' || t.zone,'') AS label FROM parks t WHERE t.name ILIKE $1 OR t.zone ILIKE $1 ORDER BY t.name LIMIT 15`,
    unions: `SELECT t.id, t.name AS label FROM unions t WHERE t.name ILIKE $1 ORDER BY t.name LIMIT 15`,
    offences: `SELECT t.id, t.offence_no || ' · ' || v.vehicle_no || ' · N' || t.fine_amount AS label FROM offences t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.status IN ('Open','Appealed') AND (t.offence_no ILIKE $1 OR v.vehicle_no ILIKE $1 OR v.plate_no ILIKE $1) ORDER BY t.created_at DESC LIMIT 15` };
  app.get('/api/lookup/:kind', wrap(async (req, res) => {
    if (!LOOK[req.params.kind]) throw bad('Not found', 404);
    res.json((await pool.query(LOOK[req.params.kind], ['%' + String(req.query.q || '').trim() + '%'])).rows);
  }));

  // ---------- dashboard ----------
  app.get('/api/dashboard', wrap(async (req, res) => {
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const [cats, state, rev, opN, open, today] = await Promise.all([
      q('SELECT category, count(*)::int n FROM vehicles GROUP BY category'),
      q(`SELECT ${STATE_SQL} AS s, count(*)::int n FROM vehicles t ${PERMIT_JOIN} GROUP BY 1`),
      q(`SELECT COALESCE(sum(amount) FILTER (WHERE (received_at AT TIME ZONE 'Africa/Lagos')::date = ${TODAY}),0)::float AS today, COALESCE(sum(amount) FILTER (WHERE date_trunc('month', received_at AT TIME ZONE 'Africa/Lagos') = date_trunc('month', now() AT TIME ZONE 'Africa/Lagos')),0)::float AS month FROM payments`),
      q("SELECT count(*)::int n, count(*) FILTER (WHERE status='Active')::int active FROM operators"),
      q("SELECT (SELECT count(*)::int FROM offences WHERE status IN ('Open','Appealed')) AS offences, (SELECT count(*)::int FROM complaints WHERE status IN ('Open','Investigating')) AS complaints"),
      q(`SELECT (SELECT count(*)::int FROM operators WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date = ${TODAY}) AS operators, (SELECT count(*)::int FROM vehicles WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date = ${TODAY}) AS vehicles, (SELECT count(*)::int FROM inspections WHERE inspected_on = ${TODAY}) AS inspections`)]);
    const expiring = (await q(`SELECT count(*)::int n FROM vehicles t ${PERMIT_JOIN} WHERE t.status='Active' AND pm.expiry_date BETWEEN ${TODAY} AND ${TODAY} + 30::int`))[0].n;
    res.json({ categories: Object.fromEntries(Object.keys(CATS).map(k => [k, (cats.find(x => x.category === k) || { n: 0 }).n])), permitStates: Object.fromEntries(state.map(x => [x.s, x.n])), expiring30: expiring, revenue: rev[0], operators: opN[0], open: open[0], today: today[0] });
  }));

  // ---------- reports ----------
  app.get('/api/reports/registrations', need('reports'), wrap(async (req, res) => {
    const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : lagosToday().slice(0, 4);
    res.json({ year, byMonth: (await pool.query("SELECT category, to_char(created_at AT TIME ZONE 'Africa/Lagos','YYYY-MM') AS month, count(*)::int AS n FROM vehicles WHERE to_char(created_at AT TIME ZONE 'Africa/Lagos','YYYY')=$1 GROUP BY 1,2 ORDER BY 2,1", [year])).rows,
      totals: (await pool.query('SELECT category, status, count(*)::int AS n FROM vehicles GROUP BY 1,2 ORDER BY 1,2')).rows });
  }));
  app.get('/api/reports/revenue', need('reports'), wrap(async (req, res) => {
    const from = isDate(req.query.from) ? req.query.from : lagosToday().slice(0, 8) + '01', to = isDate(req.query.to) ? req.query.to : lagosToday();
    const W = "WHERE (p.received_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN $1 AND $2", P = [from, to], g = async (col, extra = '') => (await pool.query(`SELECT ${col} AS label, count(*)::int AS n, sum(p.amount)::float AS total FROM payments p ${extra} ${W} GROUP BY 1 ORDER BY 1`, P)).rows;
    res.json({ from, to, byDay: await g("to_char(p.received_at AT TIME ZONE 'Africa/Lagos','YYYY-MM-DD')"), byType: await g('p.fee_type'), byCategory: await g("COALESCE(p.category,'-')"), byOfficer: await g("COALESCE(u.display_name,'-')", 'LEFT JOIN users u ON u.id=p.received_by'),
      total: (await pool.query(`SELECT COALESCE(sum(p.amount),0)::float AS t FROM payments p ${W}`, P)).rows[0].t });
  }));
  app.get('/api/reports/expiring', need('reports'), wrap(async (req, res) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days || '30', 10) || 30));
    res.json({ days, rows: (await pool.query(`SELECT t.vehicle_no, t.plate_no, t.category, o.full_name AS operator, o.phone, pm.expiry_date, (pm.expiry_date - ${TODAY}) AS days_left FROM vehicles t JOIN operators o ON o.id=t.operator_id ${PERMIT_JOIN} WHERE t.status='Active' AND pm.expiry_date <= ${TODAY} + $1::int ORDER BY pm.expiry_date LIMIT 1000`, [days])).rows });
  }));
  app.get('/api/reports/offences', need('reports'), wrap(async (req, res) => res.json({
    byType: (await pool.query("SELECT offence_type AS label, count(*)::int AS n, COALESCE(sum(fine_amount),0)::float AS fines, COALESCE(sum(fine_amount) FILTER (WHERE status='Paid'),0)::float AS paid FROM offences GROUP BY 1 ORDER BY 2 DESC")).rows,
    byStatus: (await pool.query('SELECT status AS label, count(*)::int AS n FROM offences GROUP BY 1 ORDER BY 1')).rows })));
  app.get('/api/reports/parks', need('reports'), wrap(async (req, res) => res.json({ rows: (await pool.query(`SELECT p.park_no, p.name, p.zone, p.lga, p.capacity_kkn, p.capacity_txi, p.capacity_okd,
      count(v.id) FILTER (WHERE v.category='KKN')::int AS kkn, count(v.id) FILTER (WHERE v.category='TXI')::int AS txi, count(v.id) FILTER (WHERE v.category='OKD')::int AS okd
      FROM parks p LEFT JOIN vehicles v ON v.park_id=p.id AND v.status='Active' GROUP BY p.id ORDER BY p.name`)).rows })));

  // ---------- staff, roles, audit ----------
  app.get('/api/roles', need('staff'), wrap(async (req, res) => res.json((await pool.query('SELECT role_key, name, prefix FROM roles ORDER BY id')).rows)));
  app.get('/api/staff', need('staff'), wrap(async (req, res) => {
    const { limit, page, offset } = paging(req), params = [], where = [];
    if (req.query.q) { params.push('%' + String(req.query.q).trim() + '%'); where.push(`(u.display_name ILIKE $1 OR u.email ILIKE $1 OR u.username ILIKE $1 OR u.staff_no ILIKE $1)`); }
    const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
    res.json({ total: (await pool.query(`SELECT count(*)::int n FROM users u ${W}`, params)).rows[0].n, page, limit,
      data: (await pool.query(`SELECT u.id, u.staff_no, u.display_name, u.email, u.username, u.phone, u.active, u.last_login, u.created_at, r.role_key, r.name AS role_name FROM users u JOIN roles r ON r.id=u.role_id ${W} ORDER BY u.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params)).rows });
  }));
  app.post('/api/staff', need('staff', true), wrap(async (req, res) => {
    const d = clean([{ name: 'display_name', required: true, label: 'Full name', max: 120 }, { name: 'username', max: 60 }, { name: 'email', max: 160 }, { name: 'phone', max: 30 }, { name: 'role_key', required: true }], req.body, false);
    if (!d.username && !d.email) throw bad('Give a username or an email so the staff can sign in');
    if (d.username && !/^[A-Za-z0-9._@+-]{3,60}$/.test(d.username)) throw bad('Username may only have letters, numbers and . _ @ + - (3 to 60 characters)');
    d.email = (d.email || `${d.username}@transport.local`).toLowerCase();
    const role = await one('SELECT * FROM roles WHERE role_key=$1', [d.role_key]); if (!role) throw bad('Choose a role');
    if (role.role_key === 'gm' && req.user.role_key !== 'gm') throw bad('Only the General Manager can create another General Manager', 403);
    const temp = tempPassword();
    const row = await tx(async c => {
      const r = (await c.query('INSERT INTO users(staff_no,display_name,email,username,phone,password_hash,role_id,must_change_password) VALUES($1,$2,$3,$4,$5,$6,$7,true) RETURNING id, staff_no, display_name, email, username',
        [await regNo(c, role.prefix), d.display_name, d.email, d.username, d.phone, await bcrypt.hash(temp, 12), role.id])).rows[0];
      await audit(req, 'Staff created', 'staff', r.staff_no, role.name, c); return r;
    });
    res.status(201).json({ user: row, tempPassword: temp });
  }));
  app.put('/api/staff/:id', need('staff', true), wrap(async (req, res) => {
    const id = UUID.test(req.params.id) ? req.params.id : null, u = await one('SELECT u.*, r.role_key FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1', [id]); if (!u) throw bad('Not found', 404);
    if (u.role_key === 'gm' && req.user.role_key !== 'gm') throw bad('Only the General Manager can change a General Manager', 403);
    const d = clean([{ name: 'display_name', max: 120 }, { name: 'phone', max: 30 }, { name: 'role_key' }, { name: 'active', type: 'bool' }], req.body, true);
    if (d.active === false && u.id === req.user.id) throw bad('You cannot deactivate your own account');
    const sets = [], vals = [];
    if (d.display_name) { vals.push(d.display_name); sets.push(`display_name=$${vals.length}`); }
    if ('phone' in d) { vals.push(d.phone); sets.push(`phone=$${vals.length}`); }
    if ('active' in d) { vals.push(d.active); sets.push(`active=$${vals.length}`); }
    if (d.role_key) { const role = await one('SELECT * FROM roles WHERE role_key=$1', [d.role_key]); if (!role) throw bad('Choose a role'); if (role.role_key === 'gm' && req.user.role_key !== 'gm') throw bad('Only the General Manager can make another General Manager', 403); vals.push(role.id); sets.push(`role_id=$${vals.length}`); }
    if (!sets.length) throw bad('Nothing to update');
    vals.push(id); await pool.query(`UPDATE users SET ${sets.join(',')} WHERE id=$${vals.length}`, vals);
    await audit(req, 'Staff updated', 'staff', u.staff_no, Object.keys(d).join(', ')); res.json({ ok: true });
  }));
  app.post('/api/staff/:id/reset-password', need('staff', true), wrap(async (req, res) => {
    const id = UUID.test(req.params.id) ? req.params.id : null, u = await one('SELECT u.*, r.role_key FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1', [id]); if (!u) throw bad('Not found', 404);
    if (u.role_key === 'gm' && req.user.role_key !== 'gm') throw bad('Only the General Manager can reset a General Manager password', 403);
    const temp = tempPassword(); await pool.query('UPDATE users SET password_hash=$1, must_change_password=true WHERE id=$2', [await bcrypt.hash(temp, 12), id]);
    await audit(req, 'Password reset', 'staff', u.staff_no); res.json({ tempPassword: temp });
  }));
  app.get('/api/audit', need('audit'), wrap(async (req, res) => {
    const { limit, page, offset } = paging(req), params = [], where = [];
    if (req.query.q) { params.push('%' + String(req.query.q).trim() + '%'); where.push('(action ILIKE $1 OR entity ILIKE $1 OR entity_ref ILIKE $1 OR user_name ILIKE $1 OR detail ILIKE $1)'); }
    const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
    res.json({ total: (await pool.query(`SELECT count(*)::int n FROM audit_logs ${W}`, params)).rows[0].n, page, limit, data: (await pool.query(`SELECT * FROM audit_logs ${W} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`, params)).rows });
  }));
};
