"use strict";
/**
 * Identify an uploaded file by its leading bytes (magic number), not by its
 * name or the browser-reported MIME type, both of which the client controls.
 * Spreadsheet uploads: lib/sheetReader.js, which uses this.
 */
const fs = require("fs");

function detectKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return "pdf"; // %PDF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "gif"; // GIF
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  // Office Open XML (docx/xlsx/pptx) are ZIP archives.
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return "zip";
  // Legacy OLE compound files (.doc/.xls).
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return "ole";
  return null;
}

// Plain text / CSV: no NUL byte in the first `bytes`.
function looksText(buf, bytes = 4096) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false;
  for (let i = 0; i < Math.min(buf.length, bytes); i++) if (buf[i] === 0) return false;
  return true;
}

function headOf(path, bytes = 16) {
  let fd;
  try {
    fd = fs.openSync(path, "r");
    const b = Buffer.alloc(bytes);
    const n = fs.readSync(fd, b, 0, bytes, 0);
    return b.subarray(0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** True when the file's real content is one of the allowed kinds. */
async function validateUpload(path, allowed) {
  const head = headOf(path, 4096);
  if (!head) return false;
  const kind = detectKind(head);
  if (kind && allowed.includes(kind)) return true;
  if (allowed.includes("text") && !kind && looksText(head)) return true;
  return false;
}

const MAIL_KINDS = ["pdf", "jpg", "png", "gif", "webp", "zip", "ole"];
const SHEET_KINDS = ["zip", "ole", "text"]; // xlsx, xls, csv

module.exports = { detectKind, looksText, headOf, validateUpload, MAIL_KINDS, SHEET_KINDS };
