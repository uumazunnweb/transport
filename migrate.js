require('dotenv').config();
const { applySchema } = require('../src/setup');
applySchema().then(() => console.log('Done.')).catch(e => { console.error(e.message); process.exit(1); });
