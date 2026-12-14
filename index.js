'use strict';
const { loadConfig } = require('./src/config');
const { run } = require('./src/bot');

run(loadConfig()).catch((e) => {
  console.error(`gagal start: ${e.message}`);
  process.exit(1);
});
