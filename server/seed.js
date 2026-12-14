"use strict";

const { seed, db } = require("./db");

seed().then(() => {
  console.log("Seed complete.");
  db.close();
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
