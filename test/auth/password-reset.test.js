// Password reset, first login and sign-out, against a real MySQL/MariaDB.
//
//   AUTH_E2E=1 npm run test:auth
//
// It DROPS and recreates the throwaway schema t_auth on the MYSQL_HOST from
// your .env, so it only runs when AUTH_E2E=1 and that host is this machine.
// Your real databases are never touched, and no e-mail is sent.
"use strict";
process.env.AUDIT_HEAD_FILE = require("path").join(require("os").tmpdir(), "t_auth-audit-head.json");

const config = require("../../config");
const LOCAL = ["localhost", "127.0.0.1", "::1"];
if (process.env.AUTH_E2E !== "1" || !LOCAL.includes(String(config.mysql.host))) {
  console.log("skipped: set AUTH_E2E=1 and use a local MYSQL_HOST to run the password reset test");
  process.exit(0);
}
const DB = "t_auth";
process.env.DB_OFFICERS = DB;
config.jwt.secret = config.jwt.secret || "test-secret";
for (const k of Object.keys(config.databases)) config.databases[k] = DB;

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const argon = require("argon2");
const mysql = require("mysql2/promise");

let admin, server, base, lastOtp;
let mailDown = false;
let ipCounter = 0;

/** Each call comes from a new address unless `ip` is given. */
async function call(method, path, body, { ip, token } = {}) {
  ipCounter += 1;
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": ip || `10.1.${ipCounter >> 8}.${ipCounter & 255}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const auth = (path, body, opts) => call("POST", `/auth/users/${path}`, body, opts);
const checkOtp = (user_id, otp, opts) =>
  call("PATCH", "/auth/users/verify-reset-otp", { user_id, otp }, opts);
const setPassword = (user_id, reset_code, new_password = "New-pass-1") =>
  auth("set-password", { user_id, reset_code, new_password });
const login = (user_id, password, opts) => auth("pre-login", { user_id, password }, opts);
const whoami = (token) => call("GET", "/auth/users/me/display-name", undefined, { token });
const wrong = (otp) => String((Number(otp) + 1) % 1000000).padStart(6, "0");

async function person(id, { password = "Old-pass-1", account = "0123456789" } = {}) {
  await admin.query(
    `INSERT INTO hr_employees (Empl_ID, Surname, OtherName, Title, email, BankACNumber, password, force_change)
     VALUES (?, 'Test', 'Officer', 'Lt', ?, ?, ?, ?)`,
    [id, `${id.toLowerCase()}@example.test`, account, password && (await argon.hash(password)), password ? 0 : 1],
  );
}
async function requestOtp(id) {
  lastOtp = null;
  const r = await auth("forgot-password-otp", { user_id: id, email: `${id.toLowerCase()}@example.test` });
  assert.equal(r.status, 200);
  return lastOtp;
}
const row = async (id) =>
  (await admin.query("SELECT * FROM hr_employees WHERE Empl_ID = ?", [id]))[0][0];

before(async () => {
  admin = await mysql.createConnection({
    host: config.mysql.host, port: config.mysql.port, user: config.mysql.user,
    password: config.mysql.password, multipleStatements: true,
  });
  await admin.query(`
    DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB} CHARACTER SET utf8mb4; USE ${DB};
    CREATE TABLE hr_employees (
      Empl_ID VARCHAR(50) PRIMARY KEY, Surname VARCHAR(50), OtherName VARCHAR(50), Title VARCHAR(20),
      email VARCHAR(100), gsm_number VARCHAR(20), payrollclass VARCHAR(10), BankACNumber VARCHAR(20),
      exittype VARCHAR(20), password VARCHAR(255), force_change TINYINT(1), token TEXT,
      password_changed_at DATETIME, reset_hash CHAR(64), reset_expires_at DATETIME, DateLeft VARCHAR(20));
    CREATE TABLE users (user_id VARCHAR(50) PRIMARY KEY, full_name VARCHAR(100), email VARCHAR(100),
      user_role VARCHAR(50), primary_class VARCHAR(50), status VARCHAR(20), expiry_date DATE, token TEXT);
    CREATE TABLE ef_personalinfos (serviceNumber VARCHAR(50));
    CREATE TABLE ef_user_roles (user_id VARCHAR(50), role VARCHAR(50), scope_type VARCHAR(20),
      scope_value VARCHAR(50), is_active TINYINT);
    CREATE TABLE py_payrollclass (db_name VARCHAR(50), classname VARCHAR(50), status VARCHAR(20));
    INSERT INTO py_payrollclass VALUES ('${DB}', 'OFFICERS', 'active');
    CREATE TABLE roles (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50), description VARCHAR(100), is_super_admin TINYINT DEFAULT 0, is_system TINYINT DEFAULT 0, mfa_level VARCHAR(10));
    INSERT INTO roles (name) VALUES ('CLERK');
    CREATE TABLE menu_items (id INT, menu_key VARCHAR(50));
    CREATE TABLE role_menu_permissions (role_id INT, menu_item_id INT, can_view INT, can_create INT, can_edit INT, can_delete INT, can_approve INT, can_export INT);
    CREATE TABLE user_mfa (user_id VARCHAR(50) PRIMARY KEY, reset_at BIGINT DEFAULT 0);
    CREATE TABLE admin_audit_log (id BIGINT PRIMARY KEY, at VARCHAR(30), actor VARCHAR(50), actor_role VARCHAR(50), ip VARCHAR(45), action VARCHAR(150), target VARCHAR(300), status SMALLINT, detail TEXT, prev_hash CHAR(64), hash CHAR(64));`);

  const pool = require("../../config/db");
  for (let i = 0; i < 100; i++) {
    try { await pool.rawQuery("SELECT 1"); if (pool.getMasterDb()) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  require("../../providers/email.api").sendOTP = async ({ code }) => {
    if (mailDown) throw new Error("mail provider is down (test)");
    lastOtp = code;
  };

  const app = express();
  app.set("trust proxy", "loopback"); // as server.js does behind proxy.js
  app.use(express.json());
  app.use("/auth/users", require("../../routes/auth/unifiedLogin"));
  app.use("/api/users", require("../../routes/administration/users"));
  app.use("/api/session", require("../../routes/auth/sessionLock"));
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  setImmediate(() => process.exit());
});

test("a service number alone cannot set a password", async () => {
  await person("NN/001");
  for (const path of ["set-password", "reset-password"]) {
    for (const reset_code of [undefined, "", "x".repeat(64), { reset_hash: 1 }, ["a"]]) {
      const r = await auth(path, { user_id: "NN/001", new_password: "Hacked-1", reset_code });
      assert.equal(r.status, 403, `${path} ${JSON.stringify(reset_code)}`);
    }
  }
  assert.equal((await login("NN/001", "Old-pass-1")).status, 200);
});

test("OTP: gives a code that works once, for that person only", async () => {
  await person("NN/002");
  await person("NN/003");
  const otp = await requestOtp("NN/002");
  const ok = await checkOtp("nn/002", otp); // case does not matter
  assert.equal(ok.status, 200);
  assert.equal((await checkOtp("NN/002", otp)).status, 400, "OTP is used up");

  assert.equal((await setPassword("NN/003", ok.body.reset_code)).status, 403, "someone else's code");
  const both = await Promise.all([1, 2].map(() => setPassword("NN/002", ok.body.reset_code)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 403], "two at once: one wins");
  assert.equal((await login("NN/002", "New-pass-1")).status, 200);
  assert.equal((await login("NN/002", "Old-pass-1")).status, 401);
});

test("the OTP itself is not accepted as proof (old reset-password format)", async () => {
  await person("NN/004");
  const otp = await requestOtp("NN/004");
  const tries = [
    { token: `NN/004:${otp}`, new_password: "Hacked-1" },
    { user_id: "NN/004", token: `NN/004:${otp}`, new_password: "Hacked-1" },
    { user_id: "NN/004", reset_code: otp, new_password: "Hacked-1" },
  ];
  for (const t of tries) assert.notEqual((await auth("reset-password", t)).status, 200);
});

test("OTP: an address gets 3 wrong tries, even when sent at once", async () => {
  await person("NN/005");
  const otp = await requestOtp("NN/005");
  const ip = "10.3.0.5";
  const r = await Promise.all(Array.from({ length: 8 }, () => checkOtp("NN/005", wrong(otp), { ip })));
  assert.equal(r.filter((x) => x.body.reason === "invalid").length, 2);
  assert.equal(r.filter((x) => x.body.reason === "locked").length, 6);
  assert.equal((await checkOtp("NN/005", otp, { ip })).body.reason, "locked", "not even the right code");

  const again = await requestOtp("NN/005");
  assert.equal((await checkOtp("NN/005", again, { ip })).status, 200, "a new code works");
});

test("OTP: a stranger cannot cancel someone else's reset", async () => {
  await person("NN/015");
  const otp = await requestOtp("NN/015");
  for (let i = 0; i < 5; i++) await checkOtp("NN/015", wrong(otp), { ip: "10.3.1.1" });
  assert.equal((await checkOtp("NN/015", otp, { ip: "10.3.1.2" })).status, 200, "the member's own code still works");
});

test("OTP: 30 wrong tries from anywhere cancel the code", async () => {
  await person("NN/016");
  const otp = await requestOtp("NN/016");
  const r = [];
  for (let i = 0; i < 31; i++) r.push((await checkOtp("NN/016", wrong(otp), { ip: `10.3.2.${i + 1}` })).body.reason);
  assert.deepEqual([r[28], r[29], r[30]], ["invalid", "locked", "locked"]);
  assert.equal((await checkOtp("NN/016", otp, { ip: "10.3.3.1" })).body.reason, "locked");
  assert.equal((await row("NN/016")).reset_hash, null);
});

test("a mail failure looks the same as an unknown account", async () => {
  await person("NN/017");
  mailDown = true;
  const known = await auth("forgot-password-otp", { user_id: "NN/017", email: "nn/017@example.test" });
  mailDown = false;
  const unknown = await auth("forgot-password-otp", { user_id: "NN/NONE", email: "x@example.test" });
  assert.deepEqual([known.status, known.body.message], [200, unknown.body.message]);
  assert.equal(unknown.status, 200);
});

test("the reset-link routes are gone", async () => {
  for (const p of ["forgot-password", "verify-reset-token"]) assert.equal((await auth(p, { user_id: "NN/001", email: "x@e.test", token: "x" })).status, 404);
});

test("codes expire", async () => {
  await person("NN/006");
  const past = () =>
    admin.query("UPDATE hr_employees SET reset_expires_at = '2020-01-01' WHERE Empl_ID = 'NN/006'");
  let otp = await requestOtp("NN/006");
  await past();
  assert.equal((await checkOtp("NN/006", otp)).body.reason, "expired");

  otp = await requestOtp("NN/006");
  const { body } = await checkOtp("NN/006", otp);
  assert.equal(body.expires_in, 180);
  await past();
  assert.equal((await setPassword("NN/006", body.reset_code)).body.reason, "code_expired");
});

test("first login: set a password via the email code; the account-number path is closed", async () => {
  await person("NN/008", { password: null, account: "1112223334" });
  const closed = await auth("verify-identity", { user_id: "NN/008", ac_number: "1112223334" });
  assert.equal(closed.status, 400);
  assert.equal(closed.body.reason, "use_email");
  assert.equal(closed.body.reset_code, undefined);
  const otp = await requestOtp("NN/008");
  const ok = await checkOtp("NN/008", otp);
  assert.equal(ok.status, 200);
  assert.equal((await setPassword("NN/008", ok.body.reset_code)).status, 200);
  assert.equal((await login("NN/008", "New-pass-1")).status, 200);
});

test("a new password signs the user out everywhere", async () => {
  await person("NN/009");
  await admin.query(
    `INSERT INTO users VALUES ('NN/009','Test','t@example.test','CLERK','${DB}','active',NULL,NULL)`);
  const pre = (await login("NN/009", "Old-pass-1")).body.token;
  const cls = await call("POST", "/api/users/login", { user_id: "NN/009", payroll_class: DB }, { token: pre });
  assert.equal(cls.status, 200);
  assert.equal((await whoami(pre)).status, 200);
  assert.equal((await whoami(cls.body.token)).status, 200);

  await new Promise((r) => setTimeout(r, 1100)); // tokens carry whole seconds
  const { body } = await checkOtp("NN/009", await requestOtp("NN/009"));
  assert.equal((await setPassword("NN/009", body.reset_code)).status, 200);

  assert.equal((await whoami(pre)).status, 401, "self-service login");
  assert.equal((await whoami(cls.body.token)).status, 401, "payroll login");
  assert.equal(
    (await call("POST", "/api/users/login", { user_id: "NN/009", payroll_class: DB }, { token: pre })).status,
    401, "old login cannot open a payroll class");
  assert.equal(
    (await call("POST", "/api/session/unlock", { password: "New-pass-1" }, { token: pre })).status, 401);
  assert.equal(
    (await auth("change-password", { old_password: "New-pass-1", new_password: "Other-1" }, { token: pre })).status,
    401);

  const fresh = (await login("NN/009", "New-pass-1")).body.token;
  assert.equal((await whoami(fresh)).status, 200, "signing in again works");
});

test("change-password signs out too", async () => {
  await person("NN/010");
  const { token } = (await login("NN/010", "Old-pass-1")).body;
  await new Promise((r) => setTimeout(r, 1100));
  const r = await auth("change-password", { old_password: "Old-pass-1", new_password: "New-pass-1" }, { token });
  assert.equal(r.status, 200);
  assert.equal((await whoami(token)).status, 401);
});

test("upgrading an old md5 password at login keeps the user signed in", async () => {
  await person("NN/011");
  const md5 = crypto.createHash("md5").update("Old-pass-1").digest("hex");
  await admin.query("UPDATE hr_employees SET password = ? WHERE Empl_ID = 'NN/011'", [md5]);
  const { token } = (await login("NN/011", "Old-pass-1")).body;
  assert.match((await row("NN/011")).password, /^\$argon2/);
  assert.equal((await whoami(token)).status, 200);
});

test("login limit is by IP, not service number", async () => {
  await person("NN/012");
  let tripped = false;
  for (let i = 0; i < 105; i++) {
    if ((await login("NN/012", "bad", { ip: "10.7.7.7" })).status === 429) { tripped = true; break; }
  }
  assert.ok(tripped, "one IP is limited after enough failures");
  // the account itself is not locked: it still signs in from another address
  assert.equal((await login("NN/012", "Old-pass-1", { ip: "10.7.8.8" })).status, 200);
});

test("login limit per address: 100 failures, and 127.0.0.1 is never limited", async () => {
  const statuses = async (ip, n) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push((await login(`XX/${ip}/${i}`, "bad", { ip })).status);
    return out;
  };
  const many = await statuses("10.9.9.9", 101);
  assert.deepEqual([many[99], many[100]], [401, 429]);
  assert.ok((await statuses("127.0.0.1", 120)).every((s) => s === 401));
});

test("forgot password is limited by IP, not service number", async () => {
  await person("ZZ/1");
  for (let i = 0; i < 6; i++) {
    const r = await auth("forgot-password-otp", { user_id: "ZZ/1", email: "zz/1@example.test" });
    assert.equal(r.status, 200, "request " + i);
  }
});

test("tokens dated before a password change in the future are not refused", async () => {
  await person("NN/014");
  await admin.query(
    "UPDATE hr_employees SET password_changed_at = NOW() + INTERVAL 1 HOUR WHERE Empl_ID = 'NN/014'");
  const token = jwt.sign({ user_id: "NN/014" }, config.jwt.secret);
  assert.equal((await whoami(token)).status, 200);
});
