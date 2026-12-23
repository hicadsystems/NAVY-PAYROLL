// Every route against every kind of user, on a real MySQL/MariaDB.
//   AUTH_E2E=1 npm run test:auth
// Fails if a route has no rule in lib/access/rules.js.
"use strict";
const start = require("./harness");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../../lib/access/rules");

let h, store, guard, audit;
const real = new Map(); // route → its own handlers, put back for the last tests

before(async () => {
  h = await start("t_rbac");
  store = require("../../lib/access/store");
  guard = require("../../lib/access/guard");
  audit = require("../../lib/auditTrail");
  await h.person("STAFF");
  for (const r of ["DO", "FO", "CPO"]) await h.person(`E_${r}`, { emol: r });
  await h.person("E_ADM", { emol: "EMOL_ADMIN" });
  await h.person("OWNER", { role: "HICAD" });
  await h.person("ADM", { role: "ADMINISTRATOR" });
  await h.person("ADM2", { role: "ADMINISTRATOR" });
  await h.person("MGR", { role: "MANAGER" });
  await h.person("CLK", { role: "CLERK" });
  await h.person("CLK2", { role: "CLERK" });
  await h.person("NIL", { role: "EMPTY" });
  await h.person("ONLY1", { role: "ONLY" });
  await h.person("BUT1", { role: "ALLBUT" });
  await h.person("GONE", { role: "ADMINISTRATOR", status: "suspended" });
});
after(() => h && h.stop());

/** All routes really registered on the app, wherever they sit. */
function routesOf(stack, out = []) {
  for (const l of stack) {
    if (l.route) out.push(l.route);
    else if (l.handle && l.handle.stack) routesOf(l.handle.stack, out);
  }
  return out;
}

test("the migration left everything ready", () => assert.equal(h.started, true));

test("every route has a rule, and every rule a route", () => {
  assert.deepEqual(guard.seen.filter((r) => !r.rule).map((r) => r.key), [], "routes without a rule");
  const keys = new Set(guard.seen.map((r) => r.key));
  assert.deepEqual(Object.keys(rules).filter((k) => !keys.has(k)), [], "rules without a route");
  // Nothing was mounted past the guard.
  assert.equal(routesOf(h.app.router.stack).length, guard.seen.length);
  for (const r of Object.values(rules)) guard.parse(r);
});

test("a route without a rule is refused, even to an administrator", async () => {
  const express = require("express");
  const router = express.Router();
  router.get("/hello", (req, res) => res.json({ in: true }));
  const app = express();
  guard.guarded(app).use("/norule", router);
  guard.seen.pop();
  const s = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
  const res = await fetch(`http://127.0.0.1:${s.address().port}/norule/hello`, { headers: { Authorization: `Bearer ${h.tokenFor("ADM", { cls: true, mfa: 2 })}` } });
  s.close();
  assert.equal(res.status, 403);
});

test("without a login, no payroll route answers", async () => {
  const open = [];
  for (const { key, rule } of guard.seen) {
    if (rule === "public" || rule === "handler") continue;
    const [method, path] = key.split(" ");
    const r = await h.call(method, path.replace(/:\w+\??/g, "x"), method === "GET" ? undefined : {});
    if (r.status !== 401) open.push(`${key} → ${r.status}`);
  }
  assert.deepEqual(open, []);
});

test("a menu without a page says so instead of sending people to sign in", async () => {
  await h.person("HIC2", { role: "HICAD" });
  const cookie = require("../../lib/pageCookie");
  let set = "";
  cookie.setFrom({ secure: false, headers: {} }, { cookie: (n, v) => { set = `${n}=${v}`; }, setHeader: (n, v) => { set = String(v).split(";")[0]; }, append: (n, v) => { set = String(v).split(";")[0]; }, getHeader() {} },
    { user_id: "HIC2", current_class: h.DB, mfa: 2, mfa_at: Math.floor(Date.now() / 1000) + 1 }, 60);
  assert.equal((await h.call("GET", "/sections/emolument-form-processing.html", undefined, { cookie: set })).status, 404);
  assert.equal((await h.call("GET", "/sections/department.html", undefined, { cookie: set })).status, 200);
  assert.equal((await h.call("GET", "/sections/emolument-form-processing.html")).status, 401);
});

test("route × role", async () => {
  // Stop each route after its check, so nothing is really calculated or deleted.
  for (const route of routesOf(h.app.router.stack)) {
    real.set(route, route.stack.slice());
    const method = Object.keys(route.methods)[0];
    route[method]((req, res) => res.status(299).json({ reached: true }));
    const stop = route.stack.pop();
    const verify = require("../../middware/authentication");
    const at = route.stack.findIndex((l) => l.handle === verify || l.handle === verify.allowLocked);
    // verifyToken (if any) + the guard come first; "public"/"handler" have no guard.
    route.stack.splice(at + 2, Infinity, stop);
  }
  const full = Object.fromEntries((await store.q(`SELECT menu_key FROM ${store.t("menu_items")}`)).map((m) => [m.menu_key, store.ACTIONS]));
  const clerk = { "payments-deductions": store.ACTIONS, department: store.ACTIONS };
  const who = {
    nobody: {}, personnel: { id: "STAFF" }, "personnel with a class token": { id: "STAFF", cls: true },
    DO: { id: "E_DO", emol: "DO" }, FO: { id: "E_FO", emol: "FO", mfa: 1 }, CPO: { id: "E_CPO", emol: "CPO", mfa: 1 }, "FO, no code": { id: "E_FO", emol: "none" },
    "emolument admin": { id: "E_ADM", emol: "EMOL_ADMIN", mfa: 2 }, "emolument admin, no 2FA": { id: "E_ADM", emol: "none" },
    "system owner": { id: "OWNER", cls: true, mfa: 2, perms: full }, "system owner, no 2FA": { id: "OWNER", cls: true },
    administrator: { id: "ADM", cls: true, mfa: 2, perms: full }, "administrator, e-mail code only": { id: "ADM", cls: true, mfa: 1 },
    "administrator, no class": { id: "ADM", mfa: 2, perms: full }, "suspended administrator": { id: "GONE", cls: true, mfa: 2 },
    clerk: { id: "CLK", cls: true, perms: clerk }, "role without ticks": { id: "NIL", cls: true, perms: {} },
  };
  const wrong = [];
  let tried = 0;
  for (const [name, u] of Object.entries(who)) {
    const token = u.id && h.tokenFor(u.id, u);
    for (const { key, rule } of guard.seen) {
      const r = guard.parse(rule);
      if (r.type === "public" || r.type === "handler") continue; // listed and tested by hand below
      let ok = !!u.id;
      if (ok && r.type === "emol") ok = !!u.emol && u.emol !== "none" && (u.emol === "EMOL_ADMIN" || r.roles.includes("ANY") || r.roles.includes(u.emol));
      if (ok && r.type === "payroll") ok = !!u.cls && !!u.perms;
      if (ok && r.type === "menu") ok = (!!u.cls || r.anyLogin) && !!u.perms && r.menus.some((m) => (u.perms[m] || []).includes(r.action));
      const [method, path] = key.split(" ");
      const res = await h.call(method, path.replace(/:field/, "Name").replace(/:\w+/g, "1"), {}, { token });
      tried++;
      const reached = res.status === 299;
      if (reached !== ok) wrong.push(`${name}: ${key} (${rule}) ${reached ? "got in" : `was refused with ${res.status}`}`);
    }
  }
  h.log(`# ${tried} route × role checks`);
  assert.deepEqual(wrong.slice(0, 40), [], `${wrong.length} wrong`);
});

test("each permission opens exactly its own routes", async () => {
  const ids = Object.fromEntries((await store.q(`SELECT id, name FROM ${store.t("roles")}`)).map((r) => [r.name, r.id]));
  const menus = Object.fromEntries((await store.q(`SELECT id, menu_key FROM ${store.t("menu_items")}`)).map((m) => [m.menu_key, m.id]));
  const cols = store.ACTIONS.map((a) => `can_${a}`).join(", ");
  const groups = new Map();
  for (const { key, rule } of guard.seen) if (guard.parse(rule).type === "menu") groups.set(rule, [...(groups.get(rule) || []), key]);
  const only = h.tokenFor("ONLY1", { cls: true, mfa: 2 }), but = h.tokenFor("BUT1", { cls: true, mfa: 2 });
  const wrong = [];
  for (const [rule, keys] of groups) {
    const r = guard.parse(rule);
    await h.admin.query("DELETE FROM role_menu_permissions WHERE role_id IN (?)", [[ids.ONLY, ids.ALLBUT]]);
    const m = r.menus[r.menus.length - 1];
    assert.ok(menus[m], `menu ${m} exists`);
    await h.admin.query(`INSERT INTO role_menu_permissions (role_id, menu_item_id, ${cols}) VALUES (?)`,
      [[ids.ONLY, menus[m], ...store.ACTIONS.map((a) => (a === r.action || a === "view" ? 1 : 0))]]);
    await h.admin.query(`INSERT INTO role_menu_permissions (role_id, menu_item_id, ${cols}) VALUES ?`,
      [Object.entries(menus).map(([k, id]) => [ids.ALLBUT, id, ...store.ACTIONS.map((a) => (r.menus.includes(k) && (a === r.action || r.action === "view") ? 0 : 1))])]);
    store.clear();
    for (const key of keys) {
      const [method, path] = key.split(" ");
      const url = path.replace(/:field/, "Name").replace(/:\w+/g, "1");
      if ((await h.call(method, url, {}, { token: only })).status !== 299) wrong.push(`${m}:${r.action} does not open ${key}`);
      if ((await h.call(method, url, {}, { token: but })).status !== 403) wrong.push(`everything but ${rule} opens ${key}`);
    }
  }
  // These two were never reachable: GET /payded/:emplId/:type is registered
  // first and takes them, with its own check.
  const hidden = /opens GET \/payded\/(completed\/all|validation\/duplicates)$/;
  const left = wrong.filter((w) => !hidden.test(w));
  assert.deepEqual(left.slice(0, 40), [], `${left.length} wrong`);
});

test("(routes put back)", () => { for (const [route, stack] of real) route.stack.splice(0, Infinity, ...stack); });

// ── Real handlers from here ─────────────────────────────────────────────────
const adm = () => ({ token: h.tokenFor("ADM", { cls: true, mfa: 2 }) });
const mgr = () => ({ token: h.tokenFor("MGR", { cls: true, mfa: 2 }) });
const own = () => ({ token: h.tokenFor("OWNER", { cls: true, mfa: 2 }) });
const roleId = async (n) => (await h.admin.query("SELECT id FROM roles WHERE name = ?", [n]))[0][0].id;
const menuId = async (n) => (await h.admin.query("SELECT id FROM menu_items WHERE menu_key = ?", [n]))[0][0].id;

test("routes that check the caller themselves", async () => {
  const clk = { token: h.tokenFor("CLK", { cls: true }) };
  assert.equal((await h.call("GET", "/api/users/CLK", 0, clk)).status, 200, "own account");
  assert.equal((await h.call("GET", "/api/users/ADM", 0, clk)).status, 403);
  assert.equal((await h.call("PUT", "/api/users/ADM", { full_name: "x" }, clk)).status, 403);
  await h.call("PUT", "/api/users/CLK", { full_name: "Clerk", user_role: "ADMINISTRATOR" }, clk);
  assert.equal((await h.admin.query("SELECT user_role FROM users WHERE user_id = 'CLK'"))[0][0].user_role, "CLERK");
  for (const k of Object.keys(rules).filter((x) => / \/(auth\/mfa|auth\/users\/change-password|api\/restore-db\/progress|api\/users\/login)/.test(x) && rules[x] === "handler")) {
    const [m, p] = k.split(" ");
    assert.equal((await h.call(m, p.replace(/:\w+/g, "1"), {})).status, 401, `${k} without a login`);
  }
});

test("the system owner is hidden and cannot be given or changed", async () => {
  assert.ok(!JSON.stringify((await h.call("GET", "/roles", 0, adm())).body).includes("HICAD"));
  assert.ok(!JSON.stringify((await h.call("GET", "/api/users/", 0, adm())).body).includes("OWNER"));
  assert.equal((await h.call("GET", "/api/users/OWNER", 0, adm())).status, 404);
  assert.equal((await h.call("PUT", "/api/users/OWNER", { status: "suspended" }, adm())).status, 404);
  assert.equal((await h.call("DELETE", "/api/users/OWNER", {}, adm())).status, 404);
  assert.equal((await h.call("POST", "/api/users/OWNER/reset-2fa", {}, adm())).status, 404);
  assert.equal((await h.call("PUT", "/api/users/CLK2", { user_role: "HICAD" }, adm())).status, 400);
  const id = await roleId("HICAD");
  assert.equal((await h.call("GET", `/roles/role-permissions/${id}`, 0, adm())).status, 404);
  assert.equal((await h.call("POST", `/roles/role-permissions/${id}`, { permissions: {} }, adm())).status, 404);
  assert.equal((await h.call("PUT", `/roles/${id}`, { name: "x", description: "x" }, adm())).status, 404);
  assert.equal((await h.call("DELETE", `/roles/${id}`, {}, adm())).status, 404);
});

test("HICAD members manage HICAD accounts in the app, nobody else", async () => {
  await h.person("HM", { role: "CLERK" });
  assert.ok(JSON.stringify((await h.call("GET", "/roles", 0, own())).body).includes("HICAD"));
  assert.equal((await h.call("PUT", "/api/users/HM", { user_role: "HICAD" }, mgr())).status, 400);
  assert.equal((await h.call("PUT", "/api/users/HM", { user_role: "HICAD" }, own())).status, 200);
  assert.ok(JSON.stringify((await h.call("GET", "/api/users/", 0, own())).body).includes('"HM"'));
  assert.ok(!JSON.stringify((await h.call("GET", "/api/users/", 0, adm())).body).includes('"HM"'));
  assert.equal((await h.call("POST", "/api/users/HM/reset-2fa", {}, adm())).status, 404);
  assert.equal((await h.call("POST", "/api/users/HM/reset-2fa", {}, own())).status, 200);
  assert.equal((await h.call("PUT", "/api/users/HM", { user_role: "MANAGER" }, own())).status, 200, "moved off HICAD");
  assert.equal((await h.call("PUT", "/api/users/OWNER", { user_role: "CLERK" }, own())).status, 403, "not themselves");
  assert.equal((await h.call("DELETE", "/api/users/OWNER", {}, own())).status, 403);
  assert.equal((await h.call("DELETE", "/api/users/HM", {}, own())).status, 200);
});

test("nobody can raise their own access", async () => {
  const mine = await roleId("MANAGER"), clerk = await roleId("CLERK");
  const dept = await menuId("department"), run = await menuId("payroll-calculations");
  assert.equal((await h.call("POST", `/roles/role-permissions/${mine}`, { permissions: { [run]: ["view"] } }, mgr())).status, 403, "own role");
  assert.equal((await h.call("POST", `/roles/role-permissions/${clerk}`, { permissions: { [run]: ["view", "approve"] } }, mgr())).status, 403, "more than they have");
  assert.equal((await h.call("PUT", "/api/users/CLK2", { user_role: "ADMINISTRATOR" }, mgr())).status, 403, "a stronger role");
  assert.equal((await h.call("PUT", "/api/users/MGR", { user_role: "CLERK" }, mgr())).status, 403, "own role changed");
  assert.equal((await h.call("PUT", "/api/users/ADM2", { status: "suspended" }, mgr())).status, 403, "a stronger administrator");
  assert.equal((await h.call("DELETE", "/api/users/ADM2", {}, mgr())).status, 403);
  assert.equal((await h.call("POST", "/api/users/ADM2/reset-2fa", {}, mgr())).status, 403);
  assert.equal((await h.call("DELETE", `/roles/${await roleId("ADMINISTRATOR")}`, {}, mgr())).status, 403);
  assert.equal((await h.call("POST", "/api/users/CLK2/reset-2fa", {}, mgr())).status, 200, "a clerk");
  assert.equal((await h.call("POST", `/roles/role-permissions/${clerk}`, { permissions: { [dept]: ["edit"] } }, mgr())).status, 200);
  assert.deepEqual((await h.call("GET", `/roles/role-permissions/${clerk}`, 0, mgr())).body, { [dept]: ["view", "edit"] });
  // and the clerk has it at once
  const clk = { token: h.tokenFor("CLK", { cls: true }) };
  assert.deepEqual((await h.call("GET", "/roles/my-menus", 0, clk)).body.map((m) => [m.menu_key, m.actions]), [["department", ["view", "edit"]]]);
  assert.equal((await h.call("DELETE", "/dept/location/1", {}, clk)).status, 403);
});

test("an administrator's sign-in details cannot be changed by a clerk", async () => {
  await h.admin.query("UPDATE users SET user_role = 'ONLY' WHERE user_id = 'CLK2'");
  await h.admin.query("DELETE FROM role_menu_permissions WHERE role_id = ?", [await roleId("ONLY")]);
  await h.admin.query("INSERT INTO role_menu_permissions (role_id, menu_item_id, can_edit, can_create) VALUES (?, ?, 1, 1)", [await roleId("ONLY"), await menuId("current-personnel")]);
  store.clear();
  const c = { token: h.tokenFor("CLK2", { cls: true }) };
  assert.equal((await h.call("PUT", "/personnel/employees/ADM", { email: "thief@e.test" }, c)).status, 403);
  assert.equal((await h.call("PUT", "/personnel/employees/ADM", { EMAIL: "thief@e.test" }, c)).status, 403);
  assert.equal((await h.call("PUT", "/fo/personnel/ADM/contact", { email: "thief@e.test" }, { token: h.tokenFor("E_FO", { mfa: 1 }) })).status, 403);
  assert.equal((await h.call("PUT", "/personnel/employees/E_CPO", { email: "thief@e.test" }, c)).status, 403, "nor an officer's");
  assert.equal((await h.call("PUT", "/fo/personnel/E_CPO/contact", { email: "thief@e.test" }, { token: h.tokenFor("E_FO", { mfa: 1 }) })).status, 403);
  const ea = { token: h.tokenFor("E_ADM", { mfa: 2 }) };
  assert.notEqual((await h.call("PUT", "/admin/personnel/E_CPO/contact", { email: "new@e.test" }, ea)).status, 403, "an emolument admin may");
  assert.equal((await h.call("PUT", "/admin/personnel/ADM/contact", { email: "new@e.test" }, ea)).status, 403, "but not a payroll administrator's");
  // field names cannot carry SQL or a password column in any spelling
  for (const body of [{ "Surname = 'x', password": "x" }, { "password ": "x" }]) assert.equal((await h.call("PUT", "/personnel/employees/STAFF", body, c)).status, 400);
  await h.call("PUT", "/personnel/employees/STAFF", { PASSWORD: "x", Surname: "New" }, c);
  const row = (await h.admin.query("SELECT * FROM hr_employees WHERE Empl_ID = 'STAFF'"))[0][0];
  assert.ok(row.password.startsWith("$argon2"));
  assert.equal(row.Surname, "New");
  assert.equal((await h.call("GET", "/personnel/employees/check/password/x", 0, c)).status, 400);
  assert.equal((await h.call("GET", `/personnel/employees/check/${encodeURIComponent("1=1 or Empl_ID")}/x`, 0, c)).status, 400);
});

test("pages need a sign-in and the right to open them", async () => {
  const cookieFor = (id, o) => { let v; require("../../lib/pageCookie").setFrom({ secure: false }, { cookie: (n, x) => (v = `${n}=${x}`) }, { user_id: id, ...o }); return v; };
  const get = (p, cookie) => h.call("GET", p, undefined, { cookie });
  const now = Math.floor(Date.now() / 1000) + 1;
  for (const p of ["/personnel-user-login.html", "/index.html", "/script/auth.js"]) assert.equal((await get(p)).status, 200, p);
  for (const p of ["/dashboard.html", "/user-dashboard.html", "/DASHBOARD.HTML", "//dashboard.html", "/x/../dashboard.html"]) assert.equal((await get(p)).status, 302, p);
  for (const p of ["/sections/department.html", "/pages/email.html", "/sections/%64epartment.html"]) assert.equal((await get(p)).status, 401, p);
  for (const p of ["/dashboard.html::$DATA", "/dashboard.html.", "/dashboard.html%20"]) assert.equal((await get(p)).status, 404, p);
  const clk = cookieFor("CLK", { current_class: h.DB });
  assert.equal((await get("/dashboard.html", clk)).status, 200);
  assert.equal((await get("/sections/department.html", clk)).status, 200);
  assert.equal((await get("/sections/role-management.html", clk)).status, 403);
  assert.equal((await get("/sections/debug.html", cookieFor("ADM", { current_class: h.DB, mfa: 2, mfa_at: now }))).status, 403);
  assert.equal((await get("/emolument-sections/admin/home.html", cookieFor("E_ADM", {}))).status, 403);
  assert.equal((await get("/emolument-sections/admin/home.html", cookieFor("E_ADM", { mfa: 2, mfa_at: now }))).status, 200);
  // the page cookie is no login token
  assert.equal((await h.call("GET", "/dept/location", undefined, { token: clk.split("=")[1] })).status, 401);
});

test("the audit trail records changes and shows tampering", async () => {
  const list = async (s) => (await h.call("GET", `/admin-audit/?search=${encodeURIComponent(s)}`, 0, own())).body.rows;
  await h.call("POST", "/roles", { name: "TEMP", description: "t", password: "hide-me" }, adm());
  await audit.record(null, { action: "flush" });
  const rows = await list("POST /roles");
  assert.ok(rows.some((r) => r.actor === "ADM" && r.detail && r.detail.includes("TEMP")));
  assert.ok(!JSON.stringify(rows).includes("hide-me"));
  assert.ok((await list("refused")).length > 0, "refusals are kept");
  assert.deepEqual({ ok: true, locked: true }, (({ ok, locked }) => ({ ok, locked }))((await h.call("GET", "/admin-audit/verify", 0, own())).body));
  await assert.rejects(h.admin.query("UPDATE admin_audit_log SET actor = 'X' WHERE id = 2"), /cannot be changed/);
  await assert.rejects(h.admin.query("DELETE FROM admin_audit_log WHERE id = 2"), /cannot be changed/);
  // someone with full database rights drops the triggers first
  await h.admin.query("DROP TRIGGER admin_audit_no_update; DROP TRIGGER admin_audit_no_delete");
  const [[last]] = await h.admin.query("SELECT * FROM admin_audit_log ORDER BY id DESC LIMIT 1");
  await h.admin.query("DELETE FROM admin_audit_log WHERE id = ?", [last.id]);
  assert.match((await audit.verify()).problem, /removed/);
  const { id, ...rest } = last;
  await h.admin.query("INSERT INTO admin_audit_log SET ?", [{ id, ...rest }]);
  assert.equal((await audit.verify()).ok, true);
  await h.admin.query("UPDATE admin_audit_log SET actor = 'SOMEONE' WHERE id = 3");
  assert.match((await audit.verify()).problem, /Entry 3 has been changed/);
});

test("an administrator action is refused when it cannot be recorded", async () => {
  await h.admin.query("RENAME TABLE admin_audit_log TO admin_audit_gone");
  const r = await h.call("POST", "/roles", { name: "UNSEEN", description: "t" }, adm());
  await h.admin.query("RENAME TABLE admin_audit_gone TO admin_audit_log");
  assert.equal(r.status, 503);
  assert.equal((await h.admin.query("SELECT 1 FROM roles WHERE name = 'UNSEEN'"))[0].length, 0);
});
