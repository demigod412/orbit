"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const multer = require("multer");
const config = require("./config");

const KYC_DIR = path.join(config.uploadsDir, "kyc");
fs.mkdirSync(KYC_DIR, { recursive: true });

const TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf"
};
const MIME_BY_EXT = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };

const storage = multer.diskStorage({
  destination(req, file, done) {
    fs.mkdirSync(KYC_DIR, { recursive: true });
    done(null, KYC_DIR);
  },
  filename(req, file, done) {
    done(null, `${crypto.randomBytes(16).toString("hex")}.${TYPES[file.mimetype] || "bin"}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 3 },
  fileFilter(req, file, done) {
    if (!TYPES[file.mimetype]) return done(new Error("Use a JPG, PNG, WebP or PDF file."));
    done(null, true);
  }
});

function magicMatches(filePath, mimetype) {
  const buffer = Buffer.alloc(16);
  let read = 0;
  try {
    const fd = fs.openSync(filePath, "r");
    read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
  } catch { return false; }
  const bytes = buffer.subarray(0, read);
  return {
    "image/jpeg": bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    "image/png": bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    "image/webp": bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP",
    "application/pdf": bytes.subarray(0, 5).toString() === "%PDF-"
  }[mimetype] === true;
}

// Drop APP1/Exif segments from a JPEG without touching other metadata or the
// entropy-coded image data.
function stripExif(file) {
  if (!file.mimetype || file.mimetype !== "image/jpeg") return;
  const input = fs.readFileSync(file.path);
  if (input[0] !== 0xff || input[1] !== 0xd8) return;
  const parts = [input.subarray(0, 2)];
  let index = 2;
  while (index < input.length) {
    if (input[index] !== 0xff) break;
    const marker = input[index + 1];
    if (marker === 0xda) { parts.push(input.subarray(index)); break; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(input.subarray(index, index + 2));
      index += 2;
      continue;
    }
    if (index + 3 >= input.length) break;
    const length = input.readUInt16BE(index + 2);
    const end = index + 2 + length;
    if (end > input.length) break;
    const segment = input.subarray(index, end);
    const isExif = marker === 0xe1 && segment.subarray(4, 10).toString() === "Exif\u0000\u0000";
    if (!isExif) parts.push(segment);
    index = end;
  }
  const output = Buffer.concat(parts);
  if (output.length !== input.length) fs.writeFileSync(file.path, output);
}

function validate(files) {
  for (const list of Object.values(files || {})) {
    for (const file of list || []) {
      if (!magicMatches(file.path, file.mimetype)) {
        try { fs.unlinkSync(file.path); } catch { /* ignore */ }
        throw new Error(`${file.originalname || "The file"} is not a real ${TYPES[file.mimetype] ? file.mimetype.split("/")[1].toUpperCase() : "supported"} file.`);
      }
      stripExif(file);
    }
  }
}

function remove(relative) {
  if (!relative) return;
  const full = path.join(config.uploadsDir, relative);
  if (!full.startsWith(config.uploadsDir)) return;
  try { fs.unlinkSync(full); } catch { /* already gone */ }
}

function contentType(relative) {
  const ext = path.extname(String(relative)).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

module.exports = { upload, validate, remove, contentType, KYC_DIR };
