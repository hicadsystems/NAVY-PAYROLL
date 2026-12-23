"use strict";
// ============================================================================
// lib/sheetReader.js
//
// The one way uploaded spreadsheets are checked and read (.xlsx and .csv).
// It replaced the xlsx (SheetJS 0.18.5) package, which has known security
// advisories and no fixed release on npm.
//
//   router.post("/x", verifyToken, upload.single("file"), verifySheet, handler)
//       refuses (400) a file whose content is not what its name says, and
//       deletes it. Works with multer's disk and memory storage.
//
//   await readSheets(pathOrBuffer)      → [{ name, rows }], rows as arrays:
//       rows[0] is row 1 of the sheet and rows[r][0] is column A; blank cells
//       are "". Numbers stay numbers, dates are Excel serial numbers, formulas
//       give their saved result.
//   await readSheets(x, { text: true }) → the same, every cell as text, dates
//       as YYYY-MM-DD.
//   toObjects(rows)                     → objects keyed by the first row
//
// Old .xls files (Excel 97-2003) cannot be read: the user is asked to save
// them as .xlsx.
// ============================================================================

const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const { detectKind, looksText } = require("./fileSniff");

const MB = 1024 * 1024;
const MAX_UNPACKED = 200 * MB; // a small .xlsx can unpack to gigabytes
const MAX_ROWS = 100_000;
const MAX_COLS = 1_000;

const NOT_XLSX = "This file is not a valid Excel workbook. Open it in Excel and save it as Excel Workbook (.xlsx).";
const OLD_XLS = "Old Excel files (.xls) are not accepted. Open the file in Excel, choose Save As > Excel Workbook (.xlsx) and upload that.";
const PROTECTED = "This file is password-protected or in the old Excel format. Remove the password and save it as Excel Workbook (.xlsx).";
const NOT_CSV = "This file is not a CSV text file. In Excel, choose Save As > CSV, or upload the .xlsx file.";
const TOO_BIG = "This workbook is too large to read. Copy the rows into the template and upload that.";

/** Names and unpacked sizes in a ZIP, from its directory; null if damaged. */
function zipEntries(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) return null;
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(at + 28);
    out.push({ name: buf.toString("utf8", at + 46, at + 46 + nameLen), size: buf.readUInt32LE(at + 24) });
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}

/** null when the content fits the file name, or the message for the user. */
function problemWith(buf, filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  const kind = detectKind(buf);
  if (ext === ".xls") return OLD_XLS;
  if (ext === ".csv") return !kind && looksText(buf, buf.length) ? null : NOT_CSV;
  if (ext !== ".xlsx") return "Upload an Excel workbook (.xlsx) or a CSV file (.csv).";
  if (kind === "ole") return PROTECTED;
  if (kind !== "zip") return NOT_XLSX;
  const entries = zipEntries(buf);
  if (!entries || !entries.some((e) => e.name === "xl/workbook.xml")) return NOT_XLSX;
  if (entries.reduce((n, e) => n + e.size, 0) > MAX_UNPACKED) return TOO_BIG;
  return null;
}

/** Express middleware, straight after multer. No file: left to the handler. */
async function verifySheet(req, res, next) {
  if (!req.file) return next();
  try {
    const buf = req.file.buffer || (await fs.promises.readFile(req.file.path));
    const problem = problemWith(buf, req.file.originalname);
    if (!problem) return next();
    if (req.file.path) await fs.promises.unlink(req.file.path).catch(() => {});
    return res.status(400).json({ success: false, error: problem, message: problem });
  } catch (err) {
    return next(err);
  }
}

// ── Cells ───────────────────────────────────────────────────────────────────
const EPOCH = Date.UTC(1899, 11, 30);
const toSerial = (d) => Math.round(((d.getTime() - EPOCH) / 86400000) * 1e8) / 1e8;

function plain(v) {
  if (v === null || v === undefined) return "";
  if (typeof v !== "object" || v instanceof Date) return v;
  if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
  if ("formula" in v || "sharedFormula" in v) return plain(v.result);
  if ("hyperlink" in v) return plain(v.text);
  return ""; // #N/A, #REF! and the like
}
function valueOf(cell) {
  // In a merged area only the first cell holds the value
  if (cell.isMerged && cell.master !== cell) return "";
  return plain(cell.value);
}
function asText(v, numFmt) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v !== "number") return String(v);
  if (/^0+$/.test(numFmt || "") && Number.isInteger(v)) return String(v).padStart(numFmt.length, "0"); // 0044… shown with its zeros
  return String(v);
}
function asRaw(v) {
  if (!(v instanceof Date)) return v;
  return Number.isNaN(v.getTime()) ? "" : toSerial(v);
}

/** All sheets of an .xlsx, in the workbook's order. */
async function readSheets(source, { text = false } = {}) {
  const buf = Buffer.isBuffer(source) ? source : await fs.promises.readFile(source);
  const problem = problemWith(buf, "x.xlsx");
  if (problem) throw new Error(problem);
  const wb = new ExcelJS.Workbook();
  try {
    // Only the cells matter; the rest is slow to read (a rule on a whole
    // column is a million cells) and is where unusual files fail.
    await wb.xlsx.load(buf, {
      ignoreNodes: ["dataValidations", "conditionalFormatting", "extLst", "drawing", "legacyDrawing", "picture",
        "tableParts", "autoFilter", "sheetProtection", "pageSetup", "headerFooter", "printOptions", "rowBreaks", "colBreaks"],
    });
  } catch (err) {
    console.error("Spreadsheet could not be read:", err.message);
    throw new Error(NOT_XLSX);
  }
  return wb.worksheets.map((ws) => {
    const cells = []; // [row, col, value], blanks left out
    let lastRow = 0, lastCol = 0;
    ws.eachRow({ includeEmpty: false }, (row, r) => {
      row.eachCell({ includeEmpty: false }, (cell, c) => {
        const raw = valueOf(cell);
        const v = text ? asText(raw, cell.numFmt) : asRaw(raw);
        if (v === "") return;
        cells.push([r, c, v]);
        if (r > lastRow) lastRow = r;
        if (c > lastCol) lastCol = c;
      });
    });
    if (lastRow > MAX_ROWS || lastCol > MAX_COLS) throw new Error(TOO_BIG);
    const rows = Array.from({ length: lastRow }, () => new Array(lastCol).fill(""));
    for (const [r, c, v] of cells) rows[r - 1][c - 1] = v;
    return { name: ws.name, rows };
  });
}

/** Rows as objects keyed by the first non-blank row; blank cells left out. */
function toObjects(rows) {
  const at = rows.findIndex((r) => r.some((c) => c !== ""));
  if (at < 0) return [];
  const heads = rows[at].map((h) => String(h).trim());
  return rows.slice(at + 1).filter((r) => r.some((c) => c !== "")).map((r) => {
    const obj = {};
    heads.forEach((h, i) => { if (h && r[i] !== "" && r[i] !== undefined && !(h in obj)) obj[h] = r[i]; });
    return obj;
  });
}

module.exports = { problemWith, verifySheet, readSheets, toObjects };
