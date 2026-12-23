// Reading uploaded spreadsheets (lib/sheetReader.js), and every uploader
// refusing files that are not what their name says.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const { problemWith, verifySheet, readSheets, toObjects } = require("../../lib/sheetReader");

const ROOT = path.join(__dirname, "../..");
async function book(fill) {
  const wb = new ExcelJS.Workbook();
  await fill(wb);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const small = () => book((wb) => wb.addWorksheet("A").addRow(["x"]));

test("a file is judged by its content", async () => {
  const xlsx = await small();
  const exe = Buffer.concat([Buffer.from("MZ\x90\x00"), Buffer.alloc(100)]);
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
  const JSZip = require("jszip");
  const docx = await new JSZip().file("word/document.xml", "<w/>").generateAsync({ type: "nodebuffer" });
  assert.equal(problemWith(xlsx, "a.XLSX"), null);
  assert.equal(problemWith(Buffer.from("\uFEFFSvc. No.,Amount\nNN/1,5\n"), "a.csv"), null);
  for (const [buf, name, why] of [
    [exe, "a.xlsx", /not a valid Excel/], [exe, "a.csv", /not a CSV/], [docx, "a.xlsx", /not a valid Excel/],
    [xlsx, "a.csv", /not a CSV/], [Buffer.from("a,b"), "a.xlsx", /not a valid Excel/], [ole, "a.xls", /Save As/],
    [ole, "a.xlsx", /password/], [xlsx.subarray(0, 300), "a.xlsx", /not a valid Excel/], [xlsx, "a.exe", /Upload an Excel/],
  ]) assert.match(problemWith(buf, name) || "accepted", why, name);
});

test("a workbook that unpacks to a huge size is refused unread", async () => {
  const buf = Buffer.from(await small());
  // claim 4 GB for the first entry in the ZIP directory
  const at = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  buf.writeUInt32LE(0xfffffffe, at + 24);
  assert.match(problemWith(buf, "a.xlsx"), /too large/);
});

test("cells: numbers, dates, formulas, links, rich text, merged, blank rows", async () => {
  const buf = await book((wb) => {
    const ws = wb.addWorksheet("One");
    ws.mergeCells("A1:C1");
    ws.getCell("A1").value = "BANNER";
    ws.getRow(3).values = ["Svc. No.", "Amount", "Joined", "Email", "Name", "Sum", "Bad", "Acct"];
    ws.getRow(5).values = ["00123", 5000.25, new Date(Date.UTC(1985, 5, 15)), { text: "a@navy.test", hyperlink: "mailto:a@navy.test" },
      { richText: [{ text: "Do" }, { text: "e" }] }, { formula: "1+1", result: 2 }, { error: "#N/A" }, 44];
    ws.getCell("H5").numFmt = "0000";
    wb.addWorksheet("Two").addRow(["t"]);
  });
  const [one, two] = await readSheets(buf);
  assert.deepEqual([one.name, two.name, one.rows.length], ["One", "Two", 5]);
  assert.deepEqual(one.rows[0].slice(0, 3), ["BANNER", "", ""], "a merged value once");
  assert.ok(one.rows[1].every((c) => c === ""));
  assert.deepEqual(one.rows[4], ["00123", 5000.25, 31213, "a@navy.test", "Doe", 2, "", 44]);
  const [asText] = await readSheets(buf, { text: true });
  assert.deepEqual(asText.rows[4], ["00123", "5000.25", "1985-06-15", "a@navy.test", "Doe", "2", "", "0044"]);
  assert.deepEqual(toObjects([["a", "b", ""], ["", "", ""], [1, "", "z"]]), [{ a: 1 }]);
});

test("a wrong file is deleted, and the user is told why", async () => {
  const p = path.join(require("os").tmpdir(), `sheet-${process.pid}.xlsx`);
  fs.writeFileSync(p, "not a workbook");
  let status, body, went = false;
  const res = { status(s) { status = s; return this; }, json(b) { body = b; } };
  await verifySheet({ file: { path: p, originalname: "a.xlsx" } }, res, () => { went = true; });
  assert.deepEqual([status, went, fs.existsSync(p)], [400, false, false]);
  assert.match(body.error, /not a valid Excel/);
});

test("every spreadsheet upload is checked, and the old library is gone", () => {
  const files = ["file-upload-helper/personnelUpload", "file-upload-helper/paydedUpload", "file-upload-helper/variationUpload",
    "file-upload-helper/inputDocumentationUpload", "file-upload-helper/salaryscaleupload", "data-entry/payHeadAdjustments",
    "user-dashboard/emolument/admin/admin.routes"];
  for (const f of files) {
    const router = require(path.join(ROOT, "routes", `${f}.js`));
    const uploads = router.stack.filter((l) => l.route && l.route.stack.some((s) => ["multerMiddleware", "receiveFile"].includes(s.name)));
    assert.ok(uploads.length, `${f}: an upload route`);
    for (const l of uploads) {
      const names = l.route.stack.map((s) => s.name);
      const at = names.findIndex((n) => ["multerMiddleware", "receiveFile"].includes(n));
      assert.equal(names[at + 1], "verifySheet", `${f} ${l.route.path}`);
    }
  }
  assert.ok(!("xlsx" in require("../../package.json").dependencies));
  setImmediate(() => process.exit());
});
