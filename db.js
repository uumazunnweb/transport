// Database connection helper — works with Prisma Postgres (Prisma Console), and any standard PostgreSQL.
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);               // DATE as plain text (no timezone shifting)
types.setTypeParser(1700, v => parseFloat(v));   // NUMERIC as number

function checkUrl(url, name) {
  if (!url) throw new Error(`${name} is missing. In Render > Environment add ${name} (the postgres:// connection string from Prisma Console).`);
  if (/^prisma\+postgres:/i.test(url)) throw new Error(`${name} starts with prisma+postgres:// — that string is for Prisma Client only. In Prisma Console choose "Connect to your database" and copy the postgres://... connection string instead.`);
  if (!/^postgres(ql)?:\/\//i.test(url)) throw new Error(`${name} must start with postgres:// (copy it from Prisma Console > your database > Connect to your database).`);
  return url;
}

// Prisma Postgres connection strings already end with ?sslmode=require, so the URL decides SSL.
// Troubleshooting switch: DB_SSL_NO_VERIFY=true accepts the server certificate without verifying it.
function poolConfig(url, extra = {}) {
  checkUrl(url, extra.name || 'DATABASE_URL');
  let cs = url, ssl;
  if (process.env.DB_SSL_NO_VERIFY === 'true') {
    const u = new URL(url); u.searchParams.delete('sslmode'); cs = u.toString(); ssl = { rejectUnauthorized: false };
  } else if (!/sslmode=/i.test(url) && process.env.DB_SSL === 'true') {
    ssl = true;
  }
  const { name, ...rest } = extra;
  return { connectionString: cs, ssl, connectionTimeoutMillis: 20000, idleTimeoutMillis: 30000, ...rest };
}
const makePool = (url, extra) => new Pool(poolConfig(url, extra));

module.exports = { makePool };
