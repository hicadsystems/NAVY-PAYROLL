# NNCPO / Navy Payroll — End-to-End QA Audit (Phase 1, 2 & 3 security changes)

**Scope:** independent verification of the unreleased security work recorded in
`docs/SECURITY-CHANGES-phase1-3.md` and `docs/SECURITY-CHANGES-phase2.md`, against a
throwaway environment built from scratch. Nothing was deployed, pushed, or pointed at a
real database.

**Date:** 2026-12-23 · **Code under test:** the working copy in the connected
`NAVY-PAYROLL` folder (uncommitted edits included), not GitHub.

**Verdict in one line:** the automated suite passes (50/50) and almost every documented
control behaves as intended. Two issues that are **not** in either change log need
attention before release — one of them is **critical** (a low-privilege clerk can take
over an administrator account), the other **breaks a core admin journey in five of the
six payroll classes**. Details in §C. Both have a confirmed one-line root cause and a
suggested fix.

---

## Status since this audit

The text below is the audit as it was made. What has happened since
(details: `docs/SECURITY-CHANGES-followups.md`):

| Finding | Status |
|---|---|
| C-1, C-2, I-6 | Fixed and released with Phase 1-3 (commit 4ee31c7) |
| I-3, I-4, I-5, I-7, I-9, I-10 | Fixed in the follow-ups; not yet deployed |
| I-8 | Fixed for the sign-in response and pre-login token; the payroll-class token still holds the database name |
| B-11 note: spreadsheet uploaders not checked | Fixed in the follow-ups; `xlsx` replaced by exceljs |
| B-2: "3 wrong tries cancel the OTP" | Changed: 3 tries per address, 30 in all |
| B-10 note: CSP `unsafe-inline` | Open |

---

## A. Environment setup (reproducible)

Built entirely in a disposable Linux workspace. The real databases were never contacted;
`.env`, `.env.production`, `*.pem`, and `scripts/migratePasswords*.csv` (which contains
~36k real credential rows) were **excluded** from everything copied off the machine.

### A.1 Source
1. Archived the connected working tree (code + migrations + `test/` + `public/`),
   excluding `node_modules`, `.git`, `uploads`, `backups`, `cloud_backups`, `restores`,
   `logs`, `.env*`, `*.pem`, `bin/`, and the password CSVs.
2. Extracted into the workspace and ran `npm ci` (1176 packages; `PUPPETEER_SKIP_DOWNLOAD=1`).

### A.2 Database (local only)
- MariaDB 10.11 installed locally, bound to `127.0.0.1:3306`, user `qa` /
  `qa-local-only`, `lower_case_table_names=1` (to mimic Windows/MySQL on the target).
- Created the six class databases: `qa_officers` (master), `qa_wofficers`, `qa_ratings`,
  `qa_ratings_a`, `qa_ratings_b`, `qa_trainee`.
- Seeded the minimal schema the app boots on: `hr_employees`, `users`, `py_payrollclass`,
  `roles` / `menu_items` / `role_menu_permissions`, the `ef_*` emolument tables
  (from the repo's own early migrations), `user_mails` / `mail_attachments`, `children` /
  `nextofkin` / `spouse`, and per-class `py_payded` / `py_elementtype` / `py_stdrate`.
- **Roles and the menu matrix are the real ones**, loaded from `temp/p2_roles.csv`,
  `temp/p2_menu_items.csv`, `temp/p2_menu_per.csv` found in the connected folder
  (DATA_ENTRY, OPERATOR, PROCESSOR, MANAGER, HICAD, with their exact menu grants).
- Fixtures: ~45 invented people — HICAD1/2, MGR1, PROC1, OPER1, CLERK1/2 (payroll users);
  STAFF1-3 and NN/1001-1025 (self-service); DO1/FO1/FO2/CPO1/EADM1 (emolument roles);
  plus edge-case rows LEFTD (past leaving date, no exit type), LEFTX (exit type),
  LEFTF (future leaving date), FIRST1/2 (force_change), MD5U (legacy md5 hash),
  PLAIN1 (plaintext), NOPW1 (no password).
- Wrote `.env.local` pointing only at `127.0.0.1` with throwaway `JWT_SECRET`, `MFA_KEY`,
  `AUDIT_KEY`. `config.mysql.host` resolves to `127.0.0.1` (verified), so the test
  harnesses' localhost guard is satisfied.

### A.3 Migration (as documented in PHASE2-LOCAL-TEST.md)
```
npm run migrate:status officers     # only 20261223_090000_access_control_phase2.sql pending
npm run migrate:up officers         # batch 2, OK
node scripts/access-admin.js check  # roster prints (but see finding C-2 / I-6)
```
`migrate:down officers` then `migrate:up officers` was also exercised: the `can_*` columns
and `roles.is_system/mfa_level` drop and re-add cleanly, and the 2FA + audit tables are
**retained on rollback**, exactly as the migration's `-- DOWN` comment promises.

### A.4 Server + clients
- `SERVER_MODE=localhost node server.js`. Boot log is clean apart from the intended
  `⛔ Phase 2 migration has not run …` line **before** the migration (see B, release order).
- Outbound mail is contained: a small preload stub routes Termii/SMTP calls to a local
  `outbox.jsonl` so OTP/2FA codes can be read back; no network egress.
- API-level checks: Node `fetch` against `http://127.0.0.1:5500` (scripts `a1`–`a10`).
- Browser clickthroughs: headless Chrome via Playwright (`b1`–`b8`), screenshots in
  `shots/`.
- A second instance was run from a copy of the **pre-Phase-2 code** (`git HEAD`) on the
  same migrated DB, to tell intended behaviour changes from regressions.

> Note on "500 noise": a throwaway fixture DB cannot contain every legacy lookup/table the
> 15-year-old codebase references. A crawler recorded each `ER_NO_SUCH_TABLE` /
> `ER_BAD_FIELD_ERROR` and added the missing **fixture** column/table, re-crawling until
> stable. Every 500 below that is **not** so attributed is a genuine app response, and each
> finding in §C was reproduced after the fixture schema was complete.

---

## B. Audited items — results

Legend: **PASS** (works as intended) · **intended-change** (a documented, deliberate
behaviour change — now refused/different by design) · **BROKEN** (fails and is not a
documented intended impact).

### 1. First-time setup via email OTP → reset code → set password → login — **PASS / intended-change**
- `pre-login` for a `force_change` account is refused with *"Use the 'First Time?' option…"* (401).
- **Old bank-account path disabled (intended-change):** `POST /auth/users/verify-identity`
  with `account_number` → **400** `{reason:"use_email"}`. ✔ (change log §4.3)
- `forgot-password-otp` → 6-digit code mailed → `verify-reset-otp` → `{reset_code, expires_in:180}`
  → `set-password` → 200 → login with new password → 200.
- reset_code is **single-use**: second `set-password` with the same code → 403 `code_invalid`.
- Verified both via API (`a1`) and in a real browser end to end (`b1`): First Time? modal →
  OTP page → set-password → login lands on the self-service dashboard. Screenshots
  `shots/03-…08`.

### 2. Forgot-password OTP; 3-minute code; OTP cancels after 3 wrong tries — **PASS** (with weakness I-3)
- `reset_code` lifetime measured in the DB = **180 s** exactly. ✔ ("code 3 minutes (was 10)")
- 3 wrong OTP entries → `invalid, invalid, locked`; a correct code after that → still
  `locked`; requesting a **new** OTP resets the counter → 200. Reproduced in the browser too
  (`shots/08-otp-locked`: *"Too many incorrect attempts. Request a new code."*).
- The e-mailed OTP itself is valid 30 min, but it is **not** accepted as proof of identity —
  only the exchanged `reset_code` is (confirmed: old `reset-password` format rejected).
- ⚠️ The 3-try cancel is keyed by **service number**, trippable from any IP — see **I-3**.

### 3. Sign-out-everywhere on password change — **PASS**
After `change-password`, every pre-change token is rejected with 401 on: a payroll route,
a self-service route, class login (`/api/users/login`), unlock (`/api/session/unlock` →
`SESSION_ENDED`), `change-password` again, `/auth/mfa/status`, the restore progress SSE
stream, **and the live notification socket** (an open socket is force-disconnected within
~1 s of the change; a new socket with the old token is refused `Invalid token`). The old
page cookie 302-redirects `dashboard.html` to the sign-in page. A different user is
unaffected. (`a2`)

### 4. Login enumeration: identical message + similar timing — **PARTIAL** (see I-4)
- The specific documented case **holds**: unknown service number vs. known-with-wrong-password
  are byte-for-byte identical — `401 {"error":"Invalid Service Number or password"}` — because
  the unknown path runs a dummy argon2 verify.
- **But** `force_change`/plaintext accounts answer with a *different* message
  (*"Use the 'First Time?' option…"*), leavers with *"Account deactivated"*, and **timing
  differs sharply** by account state (argon2 real ≈ 2× the dummy; md5/force_change/leaver
  ≈ 2–3 ms vs ≈ 120 ms). So account **existence/state is still enumerable**. Not listed as
  intended → logged as **I-4**.

### 5. Leaver blocked by leaving date as well as exit type — **PASS / intended-change**
- `LEFTD` (DateLeft in the past, **no** exit type) → login 403 *"Account deactivated"*. ✔
  This is the new rule (`hasLeft()` checks `DateLeft` numerically, not just `exittype`).
- `LEFTX` (exit type set) → 403; `LEFTF` (future leaving date) → 200 (correctly still active).
- Leaver `forgot-password-otp` returns the generic 200 and sends nothing. (`a1`)

### 6. requirePayrollGate — **PASS**
- Swept **all 406** payroll/admin route+method pairs with a self-service (pre-login) token:
  **every one → 403** `"Log in to a payroll class to use this."` No leaks.
- Swept **all 159** self-service / emolument / public routes with the appropriate pre-login
  or emol token: **none wrongly blocked** by the gate. (The one entry my sweep flagged,
  `GET /api/restore-db/progress/:sessionId`, is a genuine admin SSE route — rule `handler`,
  token in the query string — and the gate correctly requires a payroll token for it; not a
  self-service page.)
- Every legitimate self-service page reaches its handler: payslip
  (`/payslip/generate`, `/adm/payslip/access`), messages (`inbox/sent/search/storage`),
  emolument form (`/form/load`, `/form/options`), notifications, preferences, tickets,
  documents, branding, display-name, own emolument history. A staff member reading
  **another** person's emolument history → 403. Path-normalisation tricks
  (`/PERSONNEL/…`, `//personnel`, `/%70ersonnel`, `..%2f`) do not bypass the gate. (`a4`)
- Browser: ordinary staff dashboard (Home/Payslip/Email/Emolument/Payroll tabs) loads with
  zero 4xx/5xx and no JS errors (`shots/10-staff-*`, `m1.png`).

### 7. Personnel reads never leak password/reset fields; writes can't change them — **PASS**
- 18 read endpoints (lists, paged, search, by-id, profile, grade-step, personnel reports,
  file-update, duplicates, regno, payroll-change, user list) scrubbed clean even after
  planting `token='SECRET-TOKEN'`, `reset_hash='SECRETHASH'` in rows — none appear in any
  response.
- Writes: `password`, `PASSWORD`, `Password`, `reset_hash`, `RESET_EXPIRES_AT`,
  `force_change`, `TOKEN` are all stripped/ignored on `PUT /personnel/employees/:id` (secret
  columns unchanged); crafted keys (`` password` ``, `" password"`, `hr_employees.password`,
  `"town=1, password"`) → 400 `BAD_FIELD`. `POST /personnel/employees` with `password` →
  created with `password = NULL`. The capitalised-`PASSWORD` bypass called out in change
  log §2.1 is closed. (`a2`)
  **However** the same body-as-columns surface is exploitable through a *different* key —
  see the critical finding **C-1**.

### 8. /classes exposes no internal DB names; class login still resolves — **PASS** (minor note I-8)
- `GET /classes` (anonymous) → display names only, as both id and name; no `qa_*`. ✔
- `/db_classes` / `/dbclasses` require a payroll token (403 for self-service, 401 anon).
- Class login by display name works; a class the user isn't assigned → 403.
- Minor: the **pre-login response's** `available_classes` (payroll admins only) and the JWT
  (`created_in`) still carry the internal db name — logged as **I-8** (low).

### 9. IP-only rate limits — **PASS**
Measured exact thresholds, all by IP:
| route | observed | documented |
|---|---|---|
| pre-login | 100 fail → 101st = 429 | 100 / 15 min |
| forgot-password(-otp) | 60 → 61st = 429 (counts all) | 60 / 60 min |
| verify-reset-otp | 100 fail → 429 | 100 / 60 min |
| set-password | 50 fail → 429 | 50 / 15 min |
| payroll verify-identity | 50 → 429 | 50 / 15 min |
- A limited IP cannot sign in even with the **right** password (429), but the same account
  from **another IP** → 200: so an attacker can't lock an account out of login. ✔
- `127.0.0.1` is never limited (130 failures, 0×429). ✔
- Real-IP forwarding confirmed through an actual `http-proxy` with `xfwd:true` in front:
  a spoofed left-most `X-Forwarded-For` does not evade the limit (the trusted proxy's
  appended address is used), and a second client through the same tunnel is not caught in
  the first client's limit. (`a4`, `prox.js`)

### 10. Security headers present; /public listing off — **PASS**
On `/`, `/health`, `/classes`, assets, and 401 responses:
`Strict-Transport-Security: max-age=15552000; includeSubDomains`, `X-Frame-Options:
SAMEORIGIN`, `content-security-policy: … frame-ancestors 'self' …`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: same-origin`. Directory listing is gone: `/public`, `/sections/`,
`/script/`, `/photos/`, `/uploads/`, `/more-assets/` → 401/redirect, no index. `/.env.local`,
`/package.json`, `/test.html` are not served. (`a4`)
*(Observation, already known/"still open": the CSP keeps `script-src 'unsafe-inline'` — the
nonce work is explicitly deferred in both change logs, so not counted against this item.)*

### 11. Mail attachment rejects a disguised file — **PASS**
`fileSniff` checks magic bytes, not name/MIME. Verified: EXE renamed `.pdf` → 400; HTML
renamed `.png` → 400; text renamed `.docx` → 400; plus `.exe`, `.txt`, `.csv` rejected by the
allow-list. Genuine PNG/PDF/XLSX accepted. A refused upload leaves **no file on disk**. A real
PNG attachment then sends STAFF1→STAFF2, STAFF2 downloads it (correct content-type +
filename), and a third party (STAFF3) is refused both the attachment (403) and the message
(404). The 3 unit tests in `test/auth/filesniff.test.js` also pass. (`a5`)
*(Known/deferred: the **spreadsheet batch** uploaders are not yet wired to `fileSniff` — both
change logs list this as outstanding, so out of scope here.)*

### 12. Regression — core payroll admin journeys still work — **PASS**
- Login → 2FA → pick class → dashboard, for HICAD, MANAGER, PROCESSOR, OPERATOR, DATA_ENTRY
  (screenshots `shots/13-15`, `20-dash-*`, `m2.png`). The class picker, personnel list,
  reference tables, reports and backup/restore screens open.
- **Every menu each role is granted was opened in the browser** and its content fetched;
  after the fixture lookup tables were completed, **no application 500s remained** on the
  OFFICERS dashboard for any of the five roles. Menu visibility matches the grant matrix
  (DATA_ENTRY 16/74 menus shown … HICAD 73/74).
- Backup → produced a file → listed → downloaded (187 KB). HICAD restore screens all 200.
  A single-table restore (`py_payded` deleted then restored from a server backup) brought the
  10 rows back; **roles / menu_items / role_menu_permissions / admin_audit_log / user_mfa /
  user_mfa_recovery are not offered for restore** (change log §1 "never restored"). (`a7`, `a8`)
- Class **switch** works (HICAD → RATINGS, 200).
- Personnel **edit saved** through the real multi-step form in the browser for an **OFFICERS**
  member (`PUT` 200). ⚠️ The same save **fails in other classes** — see **C-2**.

---

## C. Issues that are NOT in either change log (flag before release)

### C-1 — CRITICAL · BROKEN (new) · clerk → administrator account takeover via `empl_id`
**What:** `PUT /personnel/employees/:id` builds its `UPDATE hr_employees SET …` from the
request-body keys. Phase 2 strips secret columns and the exact key `Empl_ID`
(`delete req.body.Empl_ID`), but **not** the lower-case `empl_id` — and MySQL column names
are case-insensitive, so `empl_id` in the body **renames the primary key (the service
number)**. The admin-account guard (`lib/access/input.js` → `changes()`) only treats a record
as protected when the body contains an **`email`** key, so a plain rename slips past it.

**Repro (caller = CLERK1, role DATA_ENTRY — the lowest payroll role; evidence `ev/takeover-app.txt`):**
```
0. MGR1 with the attacker's password          -> 401 (as expected)
1. PUT /personnel/employees/MGR1   {"empl_id":"MGR1_OLD"}                     -> 200  (frees "MGR1")
2. PUT /personnel/employees/STAFF3 {"empl_id":"MGR1","email":"evil@…"}        -> 200  (STAFF3's row, which the
                                                                                      clerk controls, becomes "MGR1")
3. pre-login  MGR1 / <attacker password>                                      -> 200
4. /auth/mfa/email/send                                                       -> 200 (code to evil@…)
5. enrol attacker's authenticator, /api/users/login                          -> 200, role MANAGER
6. GET /api/users (as MANAGER)                                               -> 200
```
A DATA_ENTRY clerk ends up holding a **MANAGER** payroll session on an account they fully
control, with 2FA pointed at their own mailbox/phone. This defeats the central goal of Phase 2
(change log §2.2 "a clerk … could change an administrator's e-mail and then reset their
password … now needs Control User > Edit"). The e-mail route is guarded; the **rename** route
is not.

**Root cause:** mutable primary key + the admin-account trigger keyed only on `email`.
**Suggested fix:** in `lib/access/input.js`, for `PUT /personnel/employees/:id` strip any
case-variant of `empl_id` from the body (and ideally treat a service-number rename as an
`email`-level protected change). I verified a two-line fix (strip `empl_id` in `input.js`)
turns step 3 back to **401** and the rename to a no-op (`ev/takeover-fix.txt`).
**Confirmed pre-existing on HEAD too** (`empl_id` rename succeeds on the old code), so it is
long-standing — but Phase 2 is the release that claims to close clerk→admin takeover, so it
should be fixed here.

### C-2 — HIGH · BROKEN (new) · personnel edit/delete fails in every non-master class
**What:** `middware/emolumentAuth.js → fetchEmolRoles()` reads
`SELECT … FROM ef_user_roles` on the **session** database (`pool.query`). `ef_user_roles`
lives only in the master DB (`qa_officers`). Phase 2 now calls `fetchEmolRoles` from
`lib/access/input.js` (`maySetSignIn`) and from `lib/access/guard.js`/`pageGate`. So whenever a
payroll admin is working **in any class other than the master** (W/OFFICERS, RATINGS,
RATINGS A/B, JUNIOR/TRAINEE), those calls hit a non-existent table and 500.

**Impact (reproduced API `ev/a3-class.json` and in-browser `b5`):**
- `PUT /personnel/employees/:id` **including `email`** (the standard edit form always sends
  `email`) → **500** `ACCESS_ERROR "Could not check your access."` in W/OFFICERS and RATINGS;
  OFFICERS is fine. In the browser the *Update Personnel* button returns 500
  (`shots/41-saved-RATINGS`).
- `DELETE /personnel/employees/:id` → 500 in non-master classes (it calls `maySetSignIn`).
- `PUT /regno/update-regno` (change service number) → 500.
- Page gate: opening an emolument/ship page right after another user set the session DB
  context to a non-master class → 500 (`Page check failed: qa_wofficers.ef_user_roles doesn't
  exist`), i.e. a cross-request DB-context dependency as well.
- Same root cause makes the documented release step **`node scripts/access-admin.js check`
  exit 1** with `❌ No database selected` after printing the roster (`ev/a8.json`, I-6).

So editing or deleting **any** personnel record in five of the six payroll classes is broken
for payroll admins. Not listed as an intended impact.
**Root cause:** `ef_user_roles` not master-qualified in `fetchEmolRoles`.
**Suggested fix:** query the master DB explicitly, e.g.
`pool.rawQuery(\`SELECT … FROM \\\`${pool.getMasterDb()}\\\`.ef_user_roles …\`)`. I applied
exactly this in a copy and re-ran: non-master personnel edit-with-email and delete return 200,
the page gate no longer 500s, and `access-admin.js check` exits cleanly
(`ev/a3-class.json` after fix; `/home/claude/fix`).

---

## D. Other gaps and notes (lower severity, none in the change logs)

- **[FIXED (follow-ups)] I-3 (medium) — password-reset DoS by service number.** The 3-wrong-try OTP cancel
  (`lib/passwordReset.js`, in-memory `attempts` keyed by service number) can be tripped from
  **any IP**: a stranger who knows a member's (non-secret, payslip-printed) service number can
  send 3 wrong codes and cancel that member's pending reset for the OTP window. This is the
  very abuse the change log's rate-limit rationale says it avoided — it holds for *login* (IP
  only; verified normal login still works during the lockout) but not for the *reset* path.
  Consider also rate-limiting the cancel by IP, or only cancelling the specific pending code.

- **[FIXED (follow-ups)] I-4 (low-med) — enumeration not fully closed** (see B-4). Distinct messages for
  force_change/plaintext/leaver accounts, plus timing that separates argon2 / md5 /
  short-circuit paths. Amplified by a **leftover DEBUG block**: `unifiedLogin.js` lines
  167-172 call `recomputeLikeStored()` on every pre-login with a stored hash, doing a **second
  argon2 verify per login** (roughly doubling the time for real argon2 accounts and widening
  the timing signal). Recommend removing the DEBUG recompute and giving force_change/leaver a
  constant-time response.

- **[FIXED (follow-ups)] I-5 (low) — enumeration via mail-provider failure.** When Termii errors,
  `forgot-password-otp` returns **500** for a real account but **200** (generic) for an
  unknown one (`ev/a1.json`), so existence leaks during a provider outage. The magic-link
  `/forgot-password` route stays generic in the same situation; make the OTP route match.

- **[FIXED (4ee31c7)] I-6 — `access-admin.js check` crashes** at the end (exit 1, `❌ No database selected`).
  Same root cause as C-2 (`fetchEmolRoles`); the documented release step 7 would show an
  error. Fixed by the C-2 fix.

- **[FIXED (follow-ups)] I-7 (low, UX) — 2FA e-mail resend cooldown starts on a failed send.** `mfa.emailStart`
  writes `email_sent=now` before the send; if the send throws, the user must wait 60 s before
  retrying (`ev/a6.json`). Roll back `email_sent` on send failure.

- **[PARTLY FIXED (follow-ups)] I-8 (low) — db names still exposed to authenticated payroll users** via the pre-login
  `available_classes.db_name` and the JWT `created_in`. `/classes` itself is clean (the
  documented claim holds); this is a consistency note.

- **[FIXED (follow-ups)] I-9 (low, pre-existing) — dangling menu `emolument-form-processing`.** The menu is
  granted but has no `sections/emolument-form-processing.html`. On HEAD it showed an "under
  development" placeholder; under the Phase-2 page gate a permitted-but-missing section file
  falls through static into the API router and returns **401 → redirect to login**, which is
  confusing. Either add the file, remove the menu, or have the gate 404 missing sections.

- **[FIXED (follow-ups)] I-10 (low, pre-existing) — reset-link (SMTP) send is dead.** `emailService.startup()` is
  commented out in `server.js` (both HEAD and the new code), so `/auth/users/forgot-password`
  (the magic-link flow) throws *"EmailProvider not initialized"*. The **active UI uses the OTP
  flow** (Termii), which works, and the token-exchange logic (`verify-reset-token`) is correct,
  so impact is limited — but the legacy link route can't send.

---

## E. Phase-2 specifics verified as designed (PASS)

- **Release order / migration gate.** Before the migration, Phase-2 code refuses all payroll
  and admin access (`⛔ … migration has not run`; class login 500/403, personnel/messages 500)
  while **self-service still works** (login 200, page files served) — matching the intended
  "nobody shut out in between" §4. After `migrate:up`, everything opens. `migrate:down` then
  `migrate:up` is clean and keeps the audit/2FA tables.
- **Per-action permissions.** DATA_ENTRY/PROCESSOR/MANAGER/HICAD each get exactly their
  granted menu×action set: e.g. CLERK2 403 on `/pfa`, `/salarysummary`, `/api/users`,
  `/monthend`, but 200 on personnel and backup; PROCESSOR 403 on `/pay/elementtypes`;
  MANAGER 200 there but 403 on `/roles/menu-items` and `/admin-audit`; HICAD 200 on both.
  A route with no rule is denied (covered by `rbac.test.js`, 50/50 incl. 9,758 route×role
  checks).
- **Live role/permission changes** take effect on the next request (old token, new refusal) —
  no re-login needed (verified: PROC1 downgraded → 403 immediately; untick Payroll Class
  Backup → CLERK2 403 at once; suspend → INACTIVE on the live token).
- **Escalation prevented:** nobody can change their own role or role-permissions; can't grant
  a role/permission they don't hold; can't create/change a HICAD user; a role in use can't be
  deleted.
- **HICAD hidden:** absent from MANAGER's user list and role list; `GET /api/users/HICAD1`
  → 404 for a MANAGER; creating a HICAD user → "no role called HICAD".
- **2FA levels** exactly per the matrix: none (staff, DO), e-mail (DATA_ENTRY, OPERATOR,
  PROCESSOR, FO, CPO), app/strong (MANAGER, HICAD, EMOL_ADMIN). Enforced: class login before
  the step → 403 MFA_REQUIRED; own payslip/messages still reachable without it. E-mail code
  one-use, 60 s resend, 5-wrong lock (15 min). Authenticator setup requires an e-mailed code
  first; app code one-use (replay → 422); 10 recovery codes, each one-use; admin 2FA reset
  (in-app and `access-admin.js reset-2fa`) ends the old login's step at once. No passkey route.
  Full enrol + sign-in verified in the browser (`shots/14-*`).
- **Audit trail:** every admin change/export/sign-in/refusal recorded (no passwords/codes);
  chain `verify` = intact + triggers present; direct `UPDATE`/`DELETE` on `admin_audit_log`
  blocked by triggers (*"The audit trail cannot be changed"*); dropping a trigger and editing a
  row is then **detected** (`Entry 3 has been changed`); an admin action is refused if it can't
  be recorded (`AUDIT_DOWN` 503); CSV export works and neutralises formula-injection.
- **Closed holes confirmed fixed:** capitalised-`PASSWORD` personnel bypass (§2.1, B-7);
  a clerk/FO changing an **administrator's e-mail** (§2.2) → 403 `ADMIN_ACCOUNT` (MANAGER
  can't change FO1's e-mail; *can* edit other fields); most payroll routes now enforce the
  menu (§2.3); the Phase-1 gate correctly allows `/adm/payslip` (§2.4).
- **Lock screen** works with a 2FA session (lock → 423 on payroll routes → unlock → 200).

---

## F. Evidence index
Repro scripts and outputs live in the QA workspace (not committed): `a1`–`a10` (API),
`b1`–`b8` (browser), `ev/*.json` (structured results), `shots/*.png` (screenshots),
`takeover-app.txt` / `takeover-fix.txt` (C-1), `test-auth.txt` (50/50 suite),
`snap_migrated.sql` (seeded+migrated DB snapshot). The two fixes referenced in C-1/C-2 were
applied only to a throwaway copy to confirm the root cause; **no change was written to the
connected folder.**
