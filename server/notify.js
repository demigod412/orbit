"use strict";

const { run, get, now } = require("./db");
const { uid } = require("./crypto");
const { sendTemplate } = require("./mailer");

function notify(userId, title, detail = "", action = "", reference = "", { mail = true } = {}) {
  const id = uid("NT");
  run("INSERT INTO notifications (id, user_id, title, detail, action, reference, created_at) VALUES (?,?,?,?,?,?,?)",
    id, userId, title, detail, action, reference, now());
  if (mail) {
    const user = get("SELECT name, email FROM users WHERE id = ?", userId);
    if (user) {
      sendTemplate("notification", user.email, { name: user.name, title, detail }).then(() => {
        run("UPDATE notifications SET mailed = 1 WHERE id = ?", id);
      }).catch(() => {});
    }
  }
  return id;
}

module.exports = { notify };
