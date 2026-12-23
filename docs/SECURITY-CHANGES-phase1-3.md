# NNCPO / Navy Payroll — Security changes (Phase 1 & 3)

Status: **deployed (December 2026).** Later changes, some of which replace what is
written here: `SECURITY-CHANGES-followups.md`. No database migration is required. Automated tests: `AUTH_E2E=1 npm run test:auth` (25 tests, all passing
on MySQL/MariaDB).

This records every file added or changed for the password/login hardening and
Phase 1 + Phase 3 of the remediation plan, and what the changes affect.

---

## 1. New files

| File | Purpose |
|---|---|
| `lib/passwordReset.js` | One-time **reset code** + OTP logic: hashing, 3-minute expiry, 3-try cap, `hasLeft()` (leaver check), and input sanitising (`text`, `serviceNumber`). |
| `lib/passwordSessions.js` | Ends every session when a password changes (a token issued before the change is refused everywhere). |
| `middware/authLimits.js` | Rate limiting for the auth routes, **by IP address**. |
| `middware/requirePayrollGate.js` | Blocks self-service (personnel) logins from payroll/admin routes. |
| `lib/fileSniff.js` | Checks an upload's real content (magic bytes), not its name or declared type. |
| `test/auth/password-reset.test.js` | Reset / first-time / sessions / limits tests. |
| `test/auth/phase1.test.js` | Gate / field-scrub / class-name / enumeration / leaver tests. |
| `test/auth/filesniff.test.js` | Upload sniffer unit tests. |

## 2. Changed files

| File | What changed |
|---|---|
| `routes/auth/unifiedLogin.js` | A password can be set only with a one-time reset code; OTP capped at 3 tries; code valid 3 minutes; **first-time setup moved to email OTP** and the bank-account check disabled; login enumeration fixed (identical message + constant time via a dummy hash); leavers blocked by leaving date; `change-password` signs the user out everywhere; rate limits applied. |
| `middware/authentication.js` | Refuses a token issued before the account's last password change. |
| `routes/auth/sessionLock.js` | Unlock respects the same password-change revocation. |
| `routes/administration/users.js` | Class login / refresh refuse revoked tokens; payroll forgot routes rate-limited and inputs sanitised. |
| `routes/utilities/restore-db.js` | Restore progress stream refuses revoked tokens. |
| `config/sockets.js` | Live-notification socket refuses revoked tokens; disconnects a user when their password changes. |
| `routes/index.js` | Mounts `requirePayrollGate` before all routes. |
| `routes/administration/roles.js` | `/classes` returns display names only — never internal database names. |
| `routes/personnel-profile/personnels.js` | Strips password/reset fields from every read; refuses them on create/update. |
| `routes/user-dashboard/email/email.router.js`, `mailSystem.js` | Mail attachments checked by real content. |
| `server.js` | `trust proxy`; security headers (HSTS, `X-Frame-Options`/`frame-ancestors`, `nosniff`, referrer-policy); `/public` directory listing removed; generic error handler after the routes. |
| `proxy.js` | Forwards the real client IP (`xfwd`). |
| `public/script/personnel-user-login.js` | "First Time?" now uses the email-code flow. |
| `public/script/otp-verify.js`, `set-password.js`, `reset-password.js` | Use the one-time reset code; wording. |
| `.env.example` | Documents `TRUST_PROXY`. |
| `package.json` | Adds `test:auth`. |

## 3. Rate limiting (how it works now)

All auth routes are limited **by network (IP) address only** (`middware/authLimits.js`).

| Route | Per IP | Window | Counts |
|---|---|---|---|
| `pre-login` | 100 | 15 min | failures only |
| `forgot-password` / `-otp` | 60 | 60 min | every request (each can send mail) |
| `verify-reset-otp` / `-token` | 100 | 60 min | failures only |
| `set-password` / `reset-password` | 50 | 15 min | failures only |
| payroll forgot (`users.js`) | 50 | 15 min | failures only |

Plus **3 wrong entries** of an OTP per address, and 30 from all addresses together, which
cancels it. (Until the follow-ups: 3 in all.) The reset-link routes in this table are gone.

**Why IP, not service number.** A limit keyed to the service number could be
abused: service numbers are printed on payslips and are not secret, so an
attacker could deliberately fail an account's login to lock the real member out
of their own pay records (a denial of service). Limiting by IP blocks the source
of the attempts and leaves everyone else able to sign in. "Throttle/limit by IP"
simply means the counter is keyed to the caller's network address.

`127.0.0.1` is never limited, because behind a proxy that does not forward the
real address every user looks like `127.0.0.1` and one shared limit would lock
everyone out together. `server.js` (`trust proxy`) and `proxy.js` (`xfwd`) make
the real address available, so ordinary users are limited by their own IP.

Trade-off to note: with IP-only limits, `forgot-password` can no longer stop many
requests aimed at **one** mailbox if they come from many different IPs. The 3-try
OTP cap and the 3-minute code still limit damage.

---

## 4. What these changes affect (read before deploying)

1. **Everyone is signed out when their password changes** — including the person
   who changes it and all their other devices. By design.
2. **First-time setup now requires an email on file.** Staff with no email, or a
   wrong one, cannot self-serve; an administrator must set their email first.
   This is the biggest operational change — count affected staff before rollout.
3. **The bank-account first-time path is disabled.** Any screen or integration
   still calling `verify-identity` with an account number gets a 400 telling it
   to use the email flow.
4. **The payroll gate.** Every payroll/admin route now needs a payroll-class
   login. If a legitimate self-service page calls a route not in the gate's
   `ALLOW` list, it returns 403 — add that prefix to `ALLOW` in
   `middware/requirePayrollGate.js`. Test a normal staff account's dashboard
   (payslip, messages, emolument) end to end.
5. **Personnel API** no longer returns `password` / `reset_hash` etc.; any client
   reading those now gets nothing, and writes to those fields are ignored.
6. **`/classes`** returns the class name as both id and name (no internal db
   name). `POST /api/users/login` still resolves it; update anything that relied
   on the old db-name value.
7. **Rate limits** can return 429 under heavy retry from one IP. Behind the proxy
   this needs real-IP forwarding (restart `proxy.js` after deploy).
8. **HSTS** tells browsers to force HTTPS for 180 days — keep it only while HTTPS
   is solid. `frame-ancestors` / `X-Frame-Options` stop the app being framed by
   other sites.
9. **Pending reset links/OTPs issued before deploy stop working** (hashing and
   expiry changed) — users request a new one.
10. **Tighter timings:** reset code 3 minutes (was 10); OTP cancels after 3 wrong
    tries (was 5).

Not changed (still open, for later): the Content-Security-Policy still allows
inline scripts (needs nonces). Done since: the spreadsheet uploaders and the `xlsx`
library (`SECURITY-CHANGES-followups.md`), and Phase 2.

## 5. Deploying
- No migration.
- Test on a copy first: `AUTH_E2E=1 npm run test:auth` (needs a local MySQL; it
  creates and drops throwaway `t_auth` schemas and never touches real data).
- Branch; do not push to `master` until tested (push auto-deploys).
- Restart the proxy so IP forwarding and limits take effect.
- Avoid month-end processing.
