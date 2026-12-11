// Unit tests for the pure helpers behind "SMS personnel yet to fill".
//   node --test test/emolument/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const u = require("../../routes/user-dashboard/emolument/admin/sms-notify.util");

test("normalizePhone: common Nigerian formats", () => {
  for (const raw of [
    "08031234567",
    "0803 123 4567",
    "0803-123-4567",
    "+2348031234567",
    "2348031234567",
    "23408031234567",
    "8031234567",
    " 08031234567 ",
  ]) {
    assert.deepEqual(u.normalizePhone(raw), { ok: true, phone: "2348031234567" }, raw);
  }
  assert.deepEqual(u.normalizePhone("09161234567"), { ok: true, phone: "2349161234567" });
  assert.deepEqual(u.normalizePhone("07012345678"), { ok: true, phone: "2347012345678" });
});

test("normalizePhone: two numbers in one cell → first usable", () => {
  assert.equal(u.normalizePhone("08030000101/ 07030000202").phone, "2348030000101");
  assert.equal(u.normalizePhone("0803000010/ 07030000202").phone, "2347030000202");
  assert.equal(u.normalizePhone("08030000101, 07030000202").phone, "2348030000101");
  assert.equal(u.normalizePhone("08030000101 or 07030000202").phone, "2348030000101");
});

test("normalizePhone: rejects what the spreadsheet showed", () => {
  for (const raw of [
    "0808000000303", // 13 digits
    "0803000040", // 10 digits starting with 0
    "081000000505", // 12 digits
    "80830000606", // 11 digits, no leading 0
    "someone@example.com",
    "01234567890", // landline-style
    "08231234567", // not a mobile prefix
  ]) {
    assert.deepEqual(u.normalizePhone(raw), { ok: false, reason: "BAD_NUMBER" }, raw);
  }
  assert.deepEqual(u.normalizePhone(""), { ok: false, reason: "NO_NUMBER" });
  assert.deepEqual(u.normalizePhone(null), { ok: false, reason: "NO_NUMBER" });
  assert.deepEqual(u.normalizePhone("   "), { ok: false, reason: "NO_NUMBER" });
});

test("pickPhone: falls back to the second number", () => {
  assert.equal(u.pickPhone("bad", "08031234567").phone, "2348031234567");
  assert.equal(u.pickPhone("08031234567", "08099999999").phone, "2348031234567");
  assert.deepEqual(u.pickPhone(null, ""), { ok: false, raw: "", reason: "NO_NUMBER" });
  assert.equal(u.pickPhone("123", null).reason, "BAD_NUMBER");
  assert.equal(u.pickPhone("123", null).raw, "123");
});

test("normalizeMessage: phone punctuation becomes plain", () => {
  assert.equal(
    u.normalizeMessage("You’re “not” filled — fill now…  "),
    "You're \"not\" filled - fill now...",
  );
  assert.equal(u.normalizeMessage("a b\tc\r\nd"), "a b c\nd");
});

test("smsInfo: counts SMS per person", () => {
  assert.equal(u.smsInfo("a".repeat(160)).smsCount, 1);
  assert.equal(u.smsInfo("a".repeat(161)).smsCount, 2);
  assert.equal(u.smsInfo("a".repeat(306)).smsCount, 2);
  assert.equal(u.smsInfo("a".repeat(307)).smsCount, 3);
  assert.equal(u.smsInfo("a".repeat(459)).tooLong, false);
  assert.equal(u.smsInfo("a".repeat(460)).tooLong, true);
  // extension characters count twice
  assert.equal(u.smsInfo("[".repeat(80)).units, 160);
  assert.equal(u.smsInfo("[".repeat(81)).smsCount, 2);
  assert.deepEqual(u.smsInfo("hi \u{1F600}").badChars, ["\u{1F600}"]);
});

test("validateMessage: draft message is one SMS and valid", () => {
  const draft =
    "NN EMOLUMENT 2027: You have not filled your emolument form. Portal reopens Mon 14 Dec for those yet to fill only, till 18 Dec. Please fill promptly.";
  assert.equal(u.validateMessage(draft), null);
  assert.equal(u.smsInfo(draft).smsCount, 1);
  assert.match(u.validateMessage(""), /Type the message/);
  assert.match(u.validateMessage("hi \u{1F600}"), /Remove these characters/);
  assert.match(u.validateMessage("a".repeat(500)), /too long/);
});

test("buildRecipientList: skips no number, bad number, repeats, already sent", () => {
  const rows = [
    { serviceNumber: "NN/1", Rank: "Cdr", Surname: "A", OtherName: "B", gsm_number: "08031234567" },
    { serviceNumber: "NN/2", Surname: "C", gsm_number: null, gsm_number2: "" },
    { serviceNumber: "NN/3", Surname: "D", gsm_number: "0803000040" },
    { serviceNumber: "NN/4", Surname: "E", gsm_number: "+234 803 123 4567" },
    { serviceNumber: "NN/5", Surname: "F", gsm_number: "08099999999" },
    { serviceNumber: "NN/6", Surname: "G", gsm_number: "bad", gsm_number2: "07011111111" },
  ];
  const { send, skipped } = u.buildRecipientList(rows, { alreadySent: new Set(["NN/5"]) });
  assert.deepEqual(send.map((r) => r.serviceNumber), ["NN/1", "NN/6"]);
  assert.equal(send[0].name, "Cdr A B");
  assert.equal(send[1].phone, "2347011111111");
  const why = Object.fromEntries(skipped.map((s) => [s.serviceNumber, s.reason]));
  assert.deepEqual(why, {
    "NN/2": "NO_NUMBER",
    "NN/3": "BAD_NUMBER",
    "NN/4": "REPEATED",
    "NN/5": "ALREADY_SENT",
  });
  assert.equal(skipped.find((s) => s.serviceNumber === "NN/4").sameAs, "NN/1");
  assert.deepEqual(u.countByReason(skipped), {
    NO_NUMBER: 1,
    BAD_NUMBER: 1,
    REPEATED: 1,
    ALREADY_SENT: 1,
  });
});

test("buildRecipientList: a number that already got the message is not sent again", () => {
  // NN/1 already received it; NN/2 shares NN/1's phone → must not be sent.
  const rows = [
    { serviceNumber: "NN/1", gsm_number: "08031234567" },
    { serviceNumber: "NN/2", gsm_number: "0803 123 4567" },
    { serviceNumber: "NN/3", gsm_number: "08099999999" },
  ];
  const r1 = u.buildRecipientList(rows, { alreadySent: new Set(["NN/1"]) });
  assert.deepEqual(r1.send.map((r) => r.serviceNumber), ["NN/3"]);
  assert.equal(r1.skipped.find((s) => s.serviceNumber === "NN/2").reason, "REPEATED");
  // The number got it before, under someone no longer on the list.
  const r2 = u.buildRecipientList(rows.slice(1), {
    alreadySentPhones: new Set(["2348031234567"]),
  });
  assert.deepEqual(r2.send.map((r) => r.serviceNumber), ["NN/3"]);
  assert.equal(r2.skipped[0].reason, "ALREADY_SENT");
});

test("filters and chunking", () => {
  assert.equal(u.normalizeFormtype("trainees"), "TRAINING");
  assert.equal(u.normalizeFormtype("officer"), "OFFICERS");
  assert.equal(u.normalizeFormtype(undefined), "ALL");
  assert.equal(u.normalizeFormtype("nonsense"), null);
  assert.equal(u.normalizeShip("All"), null);
  assert.equal(u.normalizeShip(" NNS ARADU "), "NNS ARADU");
  assert.deepEqual(u.chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.equal(u.localFormat("2348031234567"), "08031234567");
});
