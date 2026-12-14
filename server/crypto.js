"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const config = require("./config");

const scrypt = promisify(crypto.scrypt);
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

const b64 = (buf) => Buffer.from(buf).toString("base64url");

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(String(password), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `s1$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${b64(salt)}$${b64(derived)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, n, r, p, salt, digest] = String(stored || "").split("$");
    if (scheme !== "s1") return false;
    const expected = Buffer.from(digest, "base64url");
    const derived = await scrypt(String(password), Buffer.from(salt, "base64url"), expected.length, {
      N: Number(n), r: Number(r), p: Number(p)
    });
    return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const uid = (prefix) => `${prefix}-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Key material is stretched with scrypt so a weak APP_SECRET still yields a
// usable 256-bit key. v1 was a plain SHA-256 digest; v2 used the first salt and
// remains decryptable; v3 uses the current domain-separating salt. Any write
// re-encrypts as v3.
const KDF_SALT = "orbit-key-v1";
const KDF_SALT_V2 = "orbit-finance/app-secret/v1";
let stretchedKey = null;
let stretchedKeyV2 = null;

function legacyKey() {
  return crypto.createHash("sha256").update(config.secret).digest();
}

function derivedKey(salt = KDF_SALT) {
  if (salt === KDF_SALT) {
    if (!stretchedKey) {
      stretchedKey = crypto.scryptSync(String(config.secret), salt, KEY_LEN, {
        N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P
      });
    }
    return stretchedKey;
  }
  if (!stretchedKeyV2) {
    stretchedKeyV2 = crypto.scryptSync(String(config.secret), KDF_SALT_V2, KEY_LEN, {
      N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P
    });
  }
  return stretchedKeyV2;
}

function encryptSecret(plain) {
  if (!plain) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return `v3$${b64(iv)}$${b64(data)}$${b64(cipher.getAuthTag())}`;
}

function decryptSecret(payload) {
  if (!payload) return "";
  try {
    const [version, iv, data, tag] = String(payload).split("$");
    const key = version === "v3" ? derivedKey()
      : version === "v2" ? derivedKey(KDF_SALT_V2)
        : version === "v1" ? legacyKey() : null;
    if (!key) return "";
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function numericCode(digits = 6) {
  const max = 10 ** digits;
  return String(crypto.randomInt(0, max)).padStart(digits, "0");
}

module.exports = { hashPassword, verifyPassword, randomToken, sha256, safeEqual, encryptSecret, decryptSecret, numericCode, uid, b64 };
