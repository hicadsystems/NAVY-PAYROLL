"use strict";
/**
 * Phase 1 containment.
 *
 * A self-service (personnel) login holds a pre-login token with no
 * current_class. A payroll/admin login holds a token with current_class,
 * issued by POST /api/users/login after a class is chosen.
 *
 * Self-service and public routes are listed in ALLOW. Every other route is a
 * payroll/admin route and is refused unless the caller holds a payroll-class
 * token. Routes keep their own role checks on top of this; this gate only
 * stops a plain personnel login from reaching payroll routes at all.
 */
const jwt = require("jsonwebtoken");
const config = require("../config");
const SECRET = config.jwt.secret;

const ALLOW = [
  "/health", "/api/maintenance", "/api/session", "/auth",
  "/company/branding",
  "/api/users", "/roles", "/classes", "/db_classes", "/dbclasses",
  "/payslip", "/adm/payslip", "/messages", "/notifications", "/preferences", "/stats",
  "/form", "/do", "/fo", "/cpo", "/documents", "/tickets", "/audit", "/system", "/admin", "/reports",
];

function allowed(p) {
  return ALLOW.some((a) => p === a || p.startsWith(a + "/"));
}
function tokenOf(req) {
  const h = req.headers["authorization"];
  if (h && h.startsWith("Bearer ")) return h.slice(7);
  if (req.query && typeof req.query.token === "string") return req.query.token;
  return null;
}

module.exports = function requirePayrollGate(req, res, next) {
  if (req.method === "OPTIONS" || allowed(req.path)) return next();
  const token = tokenOf(req);
  // No token: fall through. Payroll routes still enforce auth via their own
  // verifyToken/permission guard (so they still answer 401); a path matching no
  // route reaches the 404 handler below instead of a bare "No token provided".
  if (!token) return next();
  let decoded;
  try {
    decoded = jwt.verify(token, SECRET);
  } catch {
    return res.status(401).json({ message: "Please Log In" });
  }
  if (!decoded.current_class) {
    return res.status(403).json({ message: "Log in to a payroll class to use this." });
  }
  next();
};
