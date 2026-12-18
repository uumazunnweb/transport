// Registration numbers: {STATE_CODE}/{PREFIX}/{YEAR}/{6-digit serial}. One atomic counter per prefix and year.
const stateCode = () => (process.env.STATE_CODE || 'UMZ').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'UMZ';
const lagosToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
async function regNo(db, prefix) {                      // db = pool or a client inside a transaction
  const year = lagosToday().slice(0, 4);
  const r = await db.query('INSERT INTO counters(key,value) VALUES($1,1) ON CONFLICT(key) DO UPDATE SET value=counters.value+1 RETURNING value', [`${prefix}:${year}`]);
  return `${stateCode()}/${prefix}/${year}/${String(r.rows[0].value).padStart(6, '0')}`;
}
module.exports = { regNo, stateCode, lagosToday };
