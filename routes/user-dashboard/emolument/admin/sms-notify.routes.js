/**
 * FILE: routes/user-dashboard/emolument/admin/sms-notify.routes.js
 *
 * "SMS personnel yet to fill" — the card and window on
 * Emolument Admin → Control System. Mounted at /admin. EMOL_ADMIN only.
 *
 * ─── ROUTE MAP ───────────────────────────────────────────────
 *
 *  GET  /admin/sms-notify/status            → Termii settings + balance
 *  POST /admin/sms-notify/preview           → who gets it, who is skipped
 *       Body: { formtype: ALL|OFFICERS|RATINGS|TRAINING, ship?, message?,
 *               skipAlreadySent? (default true) }
 *  POST /admin/sms-notify/test              → one SMS to { phone, message }
 *  POST /admin/sms-notify/send              → start a send (runs in the
 *       Body: same as preview                 background; 202 + batchId)
 *  GET  /admin/sms-notify/batches           → last 50 sends
 *  GET  /admin/sms-notify/batches/:id       → one send + its recipients
 *       ?status=SENT|FAILED|SKIPPED|PENDING   ?summary=1 → counts only
 *  POST /admin/sms-notify/batches/:id/retry → send to its failed / unsent
 */

"use strict";

const express = require("express");
const router = express.Router();
const pool = require("../../../../config/db");
const config = require("../../../../config");
const verifyToken = require("../../../../middware/authentication");
const { requireEmolRole } = require("../../../../middware/emolumentAuth");
const service = require("./sms-notify.service");

const DB = () => process.env.DB_OFFICERS || config.databases.officers;

router.use("/sms-notify", (req, res, next) => {
  pool.useDatabase(DB());
  next();
});
router.use("/sms-notify", verifyToken, requireEmolRole("EMOL_ADMIN"));

function handle(label, fn, { status = 200 } = {}) {
  return async (req, res) => {
    try {
      const result = await fn(req);
      if (!result.success)
        return res.status(result.code || 400).json({ error: result.message });
      const body = result.message
        ? { message: result.message, data: result.data }
        : result.data;
      return res.status(status).json(body);
    } catch (err) {
      console.error(`❌ ${label}:`, err);
      if (!res.headersSent) return res.status(500).json({ error: "Server error" });
    }
  };
}

function parseId(v) {
  const id = Number(v);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get(
  "/sms-notify/status",
  handle("GET /admin/sms-notify/status", () => service.getStatus()),
);

router.post(
  "/sms-notify/preview",
  handle("POST /admin/sms-notify/preview", (req) => service.preview(req.body || {})),
);

router.post(
  "/sms-notify/test",
  handle("POST /admin/sms-notify/test", (req) =>
    service.sendTest(req.body || {}, req.user_id, req.ip),
  ),
);

router.post(
  "/sms-notify/send",
  handle(
    "POST /admin/sms-notify/send",
    (req) => service.startSend(req.body || {}, req.user_id, req.ip),
    { status: 202 },
  ),
);

router.get(
  "/sms-notify/batches",
  handle("GET /admin/sms-notify/batches", () => service.listBatches()),
);

router.get(
  "/sms-notify/batches/:id",
  handle("GET /admin/sms-notify/batches/:id", (req) => {
    const id = parseId(req.params.id);
    if (!id) return { success: false, code: 400, message: "Invalid send id." };
    return service.getBatch(id, String(req.query.status || "").toUpperCase(), {
      summary: req.query.summary === "1",
    });
  }),
);

router.post(
  "/sms-notify/batches/:id/retry",
  handle("POST /admin/sms-notify/batches/:id/retry", (req) => {
    const id = parseId(req.params.id);
    if (!id) return { success: false, code: 400, message: "Invalid send id." };
    return service.retryBatch(id, req.user_id, req.ip);
  }),
);

module.exports = router;
