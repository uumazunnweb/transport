// Startup setup: (1) create/update the tables, (2) create the first administrator from environment variables.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { makePool } = require('./db');
const { regNo } = require('./numbers');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function withRetry(label, fn, attempts = 8, delayMs = 4000) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= attempts || /missing|must start with|prisma\+postgres|required|at least|characters/i.test(e.message)) throw e;
      console.warn(`[setup] ${label} failed (${i}/${attempts}): ${e.message} — retrying in ${delayMs / 1000}s`);
      await sleep(delayMs);
    }
  }
}

// Uses DIRECT_URL (db.prisma.io) when given, otherwise DATABASE_URL. Safe to run again and again.
async function applySchema() {
  const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
  const sql = fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8');
  const pool = makePool(url, { name: process.env.DIRECT_URL ? 'DIRECT_URL' : 'DATABASE_URL', max: 1 });
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727270202)');        // two servers starting together cannot collide
    try { await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto'); } catch (e) { /* gen_random_uuid() is built in on PostgreSQL 13+ */ }
    await client.query(sql);
    await client.query('SELECT pg_advisory_unlock(727270202)');
    console.log('[setup] Database tables are ready.');
  } finally { client.release(); await pool.end(); }
}

// First administrator comes from environment variables:
//   ADMIN_USERNAME  (or ADMIN_EMAIL)   ADMIN_PASSWORD (min 12)   ADMIN_NAME (optional)   ADMIN_EMAIL (optional)
//   ADMIN_RESET_PASSWORD=true  -> at next start the password is set again from ADMIN_PASSWORD (recovery)
async function ensureAdmin(pool) {
  const rawUser = (process.env.ADMIN_USERNAME || '').trim();
  let email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!rawUser && !email && !password) {
    const n = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    if (n === 0) console.warn('[setup] No administrator exists yet. Set ADMIN_USERNAME and ADMIN_PASSWORD in the environment, then restart.');
    return;
  }
  if (!password) throw new Error('ADMIN_PASSWORD is required when ADMIN_USERNAME / ADMIN_EMAIL is set.');
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must have at least 12 characters.');
  const username = (rawUser || email).toLowerCase();
  if (!/^[a-z0-9._@+-]{3,120}$/.test(username)) throw new Error('ADMIN_USERNAME may only contain letters, numbers and . _ @ + - (3 to 120 characters, no spaces).');
  if (!email) email = username.includes('@') ? username : `${username}@transport.local`;
  const fullName = (process.env.ADMIN_NAME || 'General Manager').trim();

  const role = (await pool.query("SELECT id FROM roles WHERE role_key='gm'")).rows[0];
  if (!role) throw new Error('The General Manager role is missing — the database tables were not created.');
  const existing = (await pool.query('SELECT id FROM users WHERE lower(email)=$1 OR lower(username)=$2', [email, username])).rows[0];
  try {
    if (!existing) {
      await pool.query('INSERT INTO users(staff_no,display_name,email,username,password_hash,role_id,active,must_change_password) VALUES($1,$2,$3,$4,$5,$6,true,$7)',
        [await regNo(pool, 'GMR'), fullName, email, username, await bcrypt.hash(password, 12), role.id, process.env.ADMIN_FORCE_PASSWORD_CHANGE === 'true']);
      console.log(`[setup] Administrator "${username}" created.`);
    } else if (process.env.ADMIN_RESET_PASSWORD === 'true') {
      await pool.query('UPDATE users SET password_hash=$1, active=true, must_change_password=false, role_id=$2, username=COALESCE(username,$3) WHERE id=$4',
        [await bcrypt.hash(password, 12), role.id, username, existing.id]);
      console.log(`[setup] Password of administrator "${username}" was reset from ADMIN_PASSWORD. Remove ADMIN_RESET_PASSWORD now.`);
    } else {
      await pool.query('UPDATE users SET username=COALESCE(username,$1) WHERE id=$2', [username, existing.id]);
      console.log(`[setup] Administrator "${username}" already exists (password unchanged).`);
    }
  } catch (e) { if (e.code !== '23505') throw e; }   // another instance created it at the same moment
}

async function setup(pool) {
  await withRetry('database setup', applySchema);
  await withRetry('administrator setup', () => ensureAdmin(pool));
}
module.exports = { setup, applySchema, ensureAdmin, withRetry };
