// The second sign-in step for administrators, on a real MySQL/MariaDB.
//   AUTH_E2E=1 npm run test:auth
"use strict";
const start = require("./harness");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

let h, mfa;
before(async () => {
  h = await start("t_mfa");
  mfa = require("../../lib/mfa");
  await h.person("STAFF");
  await h.person("OWNER", { role: "HICAD" });
  for (const id of ["ADM", "ADM2", "ADM3"]) await h.person(id, { role: "ADMINISTRATOR" });
  await h.person("LOW", { role: "ONLY" });
  await h.person("CLK", { role: "CLERK" });
  await h.person("FIN", { emol: "FO" });
  await h.person("EMO", { emol: "EMOL_ADMIN" });
  const id = async (t, c, v) => (await h.admin.query(`SELECT id FROM ${t} WHERE ${c} = ?`, [v]))[0][0].id;
  // a lower administrator: month end only
  await h.admin.query("INSERT INTO role_menu_permissions (role_id, menu_item_id, can_approve) VALUES (?, ?, 1)", [await id("roles", "name", "ONLY"), await id("menu_items", "menu_key", "monthly-yearly-processing")]);
});
after(() => h && h.stop());

const signIn = async (id) => {
  const r = await h.call("POST", "/auth/users/pre-login", { user_id: id, password: "Old-pass-1" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
};
const step = (path, body, token) => h.call("POST", `/auth/mfa/${path}`, body || {}, { token });
const classLogin = (id, token) => h.call("POST", "/api/users/login", { user_id: id, payroll_class: h.DB }, { token });
const unB32 = (s) => { let b = ""; for (const c of s) b += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0"); return Buffer.from(b.match(/.{8}/g).map((x) => parseInt(x, 2))); };
const codeAt = (key, d = 0) => mfa.totpAt(unB32(key), Math.floor(Date.now() / 30000) + d);
const mailed = (id) => h.mail[`${id.toLowerCase()}@e.test`];

async function enrolApp(id) {
  const t = await signIn(id);
  assert.equal((await step("email/send", {}, t)).status, 200);
  const { ticket } = (await step("email/verify", { code: mailed(id) }, t)).body;
  const { key, qr } = (await step("totp/start", { ticket }, t)).body;
  assert.match(qr, /^data:image\/png/);
  const done = await step("totp/confirm", { ticket, code: codeAt(key) }, t);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return { key, token: done.body.token, codes: done.body.recovery_codes };
}

test("RFC 6238 test values", () => {
  const s = Buffer.from("12345678901234567890");
  for (const [time, code] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [20000000000, "353130"]]) assert.equal(mfa.totpAt(s, Math.floor(time / 30)), code);
});

test("ordinary staff and clerks are not asked", async () => {
  assert.equal((await h.call("POST", "/auth/users/pre-login", { user_id: "STAFF", password: "Old-pass-1" })).body.mfa_required, false);
  const t = await signIn("CLK");
  assert.equal((await classLogin("CLK", t)).status, 200);
});

test("an administrator gets nowhere on the password alone", async () => {
  const t = await signIn("ADM");
  const r = await classLogin("ADM", t);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "MFA_REQUIRED");
  assert.equal((await step("totp/start", {}, t)).body.code, "CONFIRM_EMAIL", "a stolen password cannot add a phone");
  assert.equal((await step("totp/start", { ticket: t }, t)).status, 403, "a login token is no ticket");
});

test("authenticator: set up, sign in, and each code works once", async () => {
  const a = await enrolApp("ADM");
  assert.equal(a.codes.length, 10);
  const cls = await classLogin("ADM", a.token);
  assert.equal(cls.status, 200);
  assert.equal((await h.call("GET", "/roles", 0, { token: cls.body.token })).status, 200);
  const sealed = (await h.admin.query("SELECT totp_secret FROM user_mfa WHERE user_id = 'ADM'"))[0][0].totp_secret;
  assert.ok(!sealed.includes(a.key));

  const t = await signIn("ADM");
  assert.equal((await step("totp/verify", { code: codeAt(a.key) }, t)).status, 422, "the code used for set-up again");
  const next = codeAt(a.key, 1);
  const two = await Promise.all([step("totp/verify", { code: next }, t), step("totp/verify", { code: next }, t)]);
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 422], "two at once: one wins");
  // with an app set up, e-mail is no way in, and a new app cannot be added
  assert.equal((await step("email/send", {}, t)).status, 400);
  assert.equal((await step("totp/start", {}, t)).status, 403);
  // recovery code: once
  assert.equal((await step("recovery/verify", { code: a.codes[0].toLowerCase() }, t)).status, 200);
  assert.equal((await step("recovery/verify", { code: a.codes[0] }, t)).status, 422);
});

test("five wrong tries lock the step, right code or not", async () => {
  const a = await enrolApp("ADM2");
  const t = await signIn("ADM2");
  const r = await Promise.all(Array.from({ length: 12 }, () => step("totp/verify", { code: "000000" }, t)));
  assert.equal(r.filter((x) => x.status === 422).length, 5);
  assert.equal((await step("totp/verify", { code: codeAt(a.key, 1) }, t)).status, 429);
  await h.admin.query("UPDATE user_mfa SET locked_until = 1 WHERE user_id = 'ADM2'");
  assert.equal((await step("totp/verify", { code: codeAt(a.key, 1) }, t)).status, 200);
});

test("a lower administrator may use an e-mailed code, once", async () => {
  const t = await signIn("LOW");
  assert.equal((await classLogin("LOW", t)).status, 403);
  await step("email/send", {}, t);
  assert.equal((await step("email/send", {}, t)).status, 429, "not twice in a minute");
  const ok = await step("email/verify", { code: mailed("LOW") }, t);
  assert.equal(ok.status, 200);
  assert.equal((await classLogin("LOW", ok.body.token)).status, 200);
  assert.equal((await step("email/verify", { code: mailed("LOW") }, t)).status, 422);
  // made a top administrator: the e-mail step is no longer enough, at once
  await h.admin.query("UPDATE users SET user_role = 'ADMINISTRATOR' WHERE user_id = 'LOW'");
  assert.equal((await classLogin("LOW", ok.body.token)).status, 403);
});

test("a code that could not be sent can be asked for again at once", async () => {
  await h.person("LOW2", { emol: "FO" });
  const t = await signIn("LOW2");
  const api = require("../../providers/email.api");
  const works = api.sendOTP;
  api.sendOTP = async () => { throw new Error("mail provider is down (test)"); };
  const no = await step("email/send", {}, t);
  assert.deepEqual([no.status, no.body.code], [503, "NOT_SENT"]);
  api.sendOTP = works;
  assert.equal((await step("email/send", {}, t)).status, 200, "no wait after a failure");
  assert.equal((await step("email/send", {}, t)).status, 429, "but still one a minute");
  assert.equal((await step("email/verify", { code: mailed("LOW2") }, t)).status, 200);
});

test("emolument administrators need it too, without a payroll class", async () => {
  const t = await signIn("EMO");
  const no = await h.call("GET", "/admin/my-role", 0, { token: t });
  assert.equal(no.body.code, "MFA_REQUIRED");
  const a = await enrolApp("EMO");
  assert.notEqual((await h.call("GET", "/admin/my-role", 0, { token: a.token })).status, 403);
});

test("finance officers use an e-mailed code", async () => {
  const t = await signIn("FIN");
  assert.equal((await h.call("GET", "/fo/ship/X/stats", 0, { token: t })).body.code, "MFA_REQUIRED");
  assert.notEqual((await h.call("GET", "/tickets/mine", 0, { token: t })).body.code, "MFA_REQUIRED", "their own pages stay open");
  await step("email/send", {}, t);
  const ok = await step("email/verify", { code: mailed("FIN") }, t);
  assert.equal(ok.status, 200);
  assert.notEqual((await h.call("GET", "/fo/ship/X/stats", 0, { token: ok.body.token })).status, 403);
});

test("reset by another administrator ends the old login's second step", async () => {
  const a = await enrolApp("ADM3");
  const cls = (await classLogin("ADM3", a.token)).body.token;
  assert.equal((await h.call("GET", "/roles", 0, { token: cls })).status, 200);
  const adm = { token: h.tokenFor("ADM", { cls: true, mfa: 2 }) };
  assert.equal((await h.call("POST", "/api/users/ADM/reset-2fa", {}, adm)).status, 403, "not your own");
  assert.equal((await h.call("POST", "/api/users/ADM3/reset-2fa", {}, { token: h.tokenFor("CLK", { cls: true }) })).status, 403);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await h.call("POST", "/api/users/ADM3/reset-2fa", {}, adm)).status, 200);
  assert.equal((await h.call("GET", "/roles", 0, { token: cls })).body.code, "MFA_REQUIRED");
});

test("no passkey route is left", async () => {
  for (const p of ["passkey/options", "passkey/verify", "passkey/register/options"]) assert.equal((await step(p, {}, await signIn("ADM"))).status, 404);
});

test("a HICAD sign-in is in the audit trail", async () => {
  const a = await enrolApp("OWNER");
  assert.equal((await classLogin("OWNER", a.token)).status, 200);
  const [rows] = await h.admin.query("SELECT action FROM admin_audit_log WHERE actor = 'OWNER'");
  assert.ok(rows.some((r) => r.action.startsWith("signed in with 2FA")));
});
