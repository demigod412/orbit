"use strict";

const config = require("./config");
const { seed } = require("./db");

(async () => {
  await seed();
  const app = require("./app");
  const server = app.listen(config.port, config.host, () => {
    console.log(`\n  Orbit Finance running at ${config.origin}`);
    console.log(`  Database: ${config.dbPath}\n`);
  });
  const stop = () => server.close(() => {
    try { require("./db").db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
