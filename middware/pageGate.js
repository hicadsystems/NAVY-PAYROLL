"use strict";
// ============================================================================
// middware/pageGate.js
//
// Which page files a browser may open. Deny by default:
//
//   scripts, styles, fonts, pictures   open
//   sign-in and password pages         open
//   sections/<menu>.html               a payroll login whose role may view it
//   dashboard.html                     an active payroll login with a class
//   emolument-sections/admin/          EMOL_ADMIN
//   ship-sections/do|fo|cpo/           that emolument role
//   every other page                   any sign-in
//   any other kind of file             refused
//
// The browser sends no login token for a page, so this reads the page cookie
// set at sign-in (lib/pageCookie.js). Data is still checked route by route.
// ============================================================================

const fs = require("fs");
const path = require("path");
const pageCookie = require("../lib/pageCookie");
const passwordSessions = require("../lib/passwordSessions");
const { authorise } = require("../lib/access/guard");

const ASSET = /\.(js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|webmanifest)$/;
const OPEN = new Set(["/", "/index.html", "/personnel-login.html", "/personnel-user-login.html", "/otp-verify.html", "/reset-password.html", "/set-password.html"]);
// Sections that are not a menu of their own.
const SECTION = {
  "role-permissions": ["role-management"],
  "view-personnel": ["current-personnel", "old-personnel"],
  "add-personnel": ["add-personnel", "current-personnel"],
  "payded-batch-list": ["payments-deductions-upload"],
  "exited-members": ["listof-exited-members"],
  "close-open-payroll": ["monthly-yearly-processing"],
  "irregular-one-off-payments": ["irregular-one-off-payments", "irregular-one-off-calculations"],
};
const ANYONE = new Set(["settings", "notifications", "support"]);
const EXT = /\.html$/;
const PUBLIC = path.join(__dirname, "../public");

function ruleFor(p) {
  if (p === "/dashboard.html") return { type: "payroll" };
  let m = /^\/sections\/([a-z0-9-]+)\.html$/.exec(p);
  if (m) return ANYONE.has(m[1]) ? { type: "payroll" } : { type: "menu", menus: SECTION[m[1]] || [m[1]], action: "view" };
  if (p.startsWith("/sections/")) return null;
  if (p.startsWith("/emolument-sections/admin/") || p === "/pages/emolument-admin.html") return { type: "emol", roles: ["EMOL_ADMIN"] };
  m = /^\/ship-sections\/(do|fo|cpo)\//.exec(p);
  if (m) return { type: "emol", roles: [m[1].toUpperCase()] };
  if (p.startsWith("/ship-sections/")) return { type: "emol", roles: ["ANY"] };
  return { type: "login" };
}

module.exports = async function pageGate(req, res, next) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  let p;
  try { p = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
  // Windows opens DASHBOARD.HTML, dashboard.html. and dashboard.html::$DATA as
  // the same file: judge the plain name, and refuse the odd spellings.
  p = path.posix.normalize(p.replace(/\\/g, "/")).toLowerCase();
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (OPEN.has(p) || ASSET.test(p)) return next();
  if (!name.includes(".")) return next(); // a route, not a file (static serves no folders)
  if (/[:\u0000]|[. ]$/.test(name)) return res.status(404).end();
  if (!EXT.test(name)) { // a route with a dot in it; never a file of an unknown kind
    req.noStatic = true;
    return next();
  }
  const page = !/^\/(sections|pages|emolument-sections|ship-sections)\//.test(p);
  const no = (code, message, status = 403) => {
    res.setHeader("Cache-Control", "no-store");
    if (page && status === 401) return res.redirect(302, "/personnel-user-login.html");
    if (page) return res.redirect(302, code === "MFA_REQUIRED" ? "/verify-2fa.html" : "/user-dashboard.html");
    return res.status(status).type("html").send(`<div class="p-8 text-center text-gray-700" data-refused="${code}">${message}${code === "MFA_REQUIRED" ? ' <a href="/verify-2fa.html" target="_top">Confirm now</a>' : ""}</div>`);
  };
  try {
    const who = pageCookie.read(req);
    if (!who || (await passwordSessions.isRevoked(who))) return no("LOGIN", "Please sign in again.", 401);
    const rule = ruleFor(p);
    if (!rule) return no("FORBIDDEN", "This page is not available.");
    const bad = await authorise({ user_id: who.user_id, current_class: who.current_class, token_payload: who }, rule);
    if (bad) return no(bad.code, bad.message, bad.status);
    res.setHeader("Cache-Control", "no-store");
    // A menu can name a section that has no page. Say so here: further on it
    // would meet a route's 401 and send a signed-in person to the login page.
    if (p.startsWith("/sections/") && !fs.existsSync(path.join(PUBLIC, p)))
      return res.status(404).type("html").send('<div class="p-8 text-center text-gray-700">This page is not available yet.</div>');
    next();
  } catch (err) {
    console.error("Page check failed:", err.message);
    res.status(500).end();
  }
};
module.exports.ruleFor = ruleFor;
