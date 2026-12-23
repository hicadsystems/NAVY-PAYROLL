# NNCPO / Navy Payroll: Security changes (Phase 2)

Status: **deployed (December 2026).** Later changes: `SECURITY-CHANGES-followups.md`.
Needs one database migration and one new npm package (`qrcode`).

Tests: `AUTH_E2E=1 npm run test:auth` passes 50 of 50 on MariaDB 10.6, including
9,758 route × role checks. The 2FA set-up, role editor, user list, audit page
and page refusals were also run in a real browser.

## 1. What changed

### Permissions per action
- `role_menu_permissions` has view, create, edit, delete, approve and export.
  **Approve** also covers verifying, locking and running something that commits
  (calculation, month end, restore, go live).
- Role Management > Configure Roles is now a table of tick boxes.
- Nobody can change their own role, give a role something they do not have, or
  give someone a role stronger than their own.
- A role still in use cannot be deleted.

### Every route checked
- `lib/access/rules.js` lists all routes and who may call each.
  `lib/access/guard.js` applies it. **A route with no line is refused**, and the
  test fails until it has one.
- Role, status and expiry are read from the database on every call, so a change
  applies at once.
- `requirePermission(menu, action)` is there for a route written by hand.
- The Phase 1 gate stays in place.

### Pages
- Page files need a sign-in; each section needs View on its menu
  (`middware/pageGate.js`). Scripts, styles and pictures stay open.
- Menus and buttons follow the role. Buttons are matched by their wording; put
  `data-right="edit"` (or `"none"`) on a button to set it by hand.

### HICAD, the one super admin
HICAD is the implementation team's role: one account per person, never shared.

- HICAD may do everything on every payroll page. It is a full list of rights, not
  a way round the checks: it needs its 2FA and all it does is in the audit trail.
- HICAD accounts and the role are hidden from everyone else. HICAD members see and
  manage each other in Create User and Control User: give or take away the role,
  suspend, reset 2FA. Not their own account. If everyone is locked out, use
  `scripts/access-admin.js owner | set-role | suspend | reset-2fa` on the server.
- Only HICAD can restore master data or program code. Roles, permissions, 2FA
  and the audit trail are never restored from a backup file.
- No other role can be a super admin; the tick box is gone. Roles ticked before get
  every permission tick instead, to trim like any other role.
- An administrator cannot change, suspend, delete or reset 2FA for a top
  administrator who can do more than they can.

### 2FA for administrators
| Who | Second step |
|---|---|
| HICAD, and any role that can change users, roles or permissions or run a restore; emolument admins | Authenticator app |
| Other administrators (month end, backup, payslip sync and similar) | E-mailed code (OTP), or the app if set up |
| Finance Officers and Central Pay Officers | E-mailed code (OTP) |
| Everyone else, Duty Officers included | None |

- No passkeys: people open the system by IP address, where browsers refuse them.
- First set-up needs a code sent to the registered e-mail, so a stolen password
  alone cannot register a new phone.
- Codes work once; five wrong tries lock the step for 15 minutes.
- Ten one-time recovery codes. Another administrator can reset 2FA in Control
  User; for HICAD, only another HICAD member.
- An administrator who skips the step can still use their own payslip and messages.
- All codes go through Termii, by the same call as set and reset password. SMTP is
  not used. HICAD sign-ins are in the audit trail.

### Audit trail
- Administration > Admin Audit Trail: every change, export, administrator
  sign-in and refused change, with who, when and from where. Passwords and codes
  are not kept.
- Entries are chained with a key and the database refuses edits and deletes.
  "Check for tampering" shows any edit, gap or removal.
- An administrator action is refused if it cannot be recorded.
- Limit: someone holding the database, the server's files **and** AUDIT_KEY could
  still rewrite it. Copying the head file to another machine closes that.

## 2. Existing holes found and closed
1. **Personnel edit, create and lookup built SQL from field names in the
   request.** `PASSWORD` in capitals, or a crafted name, got past the Phase 1
   protection and could set someone's password. Salary scale and company profile
   updates had the same pattern.
2. **A clerk or Finance Officer could change an administrator's e-mail** and then
   reset their password. That now needs Control User > Edit. For an FO or CPO an
   emolument admin may too.
   Still open: an FO can change an ordinary person's e-mail and then reset their
   password. The change is in the audit trail, but the person is not told.
3. Most payroll routes accepted any payroll login, whatever its menus.
4. The Phase 1 gate blocked `/adm/payslip`, which would have broken the Admin tab
   on the payslip page.

## 3. What this might break
1. **HICAD accounts should be personal.** Suspend the shared `HICAD` login once each
   team member has their own, and move Navy staff to a normal role.
2. **Roles that relied on open routes** are refused where they lack the menu. Try
   each role on a copy.
3. **Everyone must sign in again** after release to open pages.
4. All four existing roles hold an administrator page, so **all of them get a second
   step**: DATA_ENTRY, OPERATOR and PROCESSOR an e-mailed code, MANAGER the app.
   **Administrators need an e-mail on their personnel record** before first sign-in.
   The same goes for FOs and CPOs (144 people, all with an address
   on record on 23 December 2026): if they cannot open that mailbox they cannot open their officer pages. Tell them before release.
5. **Until the migration runs, all payroll and administrator access is refused.**
   Staff self-service still works.
6. New menu items (Admin Audit Trail, and any of Pay Head Adjustments, Validation,
   Back Up, Restore, Payslip Sync, Consolidated Payslip, Exited Members missing
   from your table) go only to roles that were ticked Super admin. Tick them for others.
7. `SYNC_ADMIN_ROLES`, `SYNC_MENU_KEYS` are no longer read, nor is
   `SUPER_ADMIN_ROLES`: HICAD is the only super admin.
8. The phone and the server must agree on the time (to within 30 seconds or so),
   or authenticator codes fail. Keep the server's clock synchronised.
9. Some buttons may be hidden wrongly because of their wording: see `data-right`.
10. Every payroll change writes one more row. Watch the size of `admin_audit_log`.
11. The database user needs the TRIGGER privilege once, at first start.
12. GET `/payded/completed/all` and `/payded/validation/duplicates` have never been
    reachable (an earlier route takes them). Left as they were.

## 4. Release
A push to `master` deploys and restarts the app by itself. The migration does not run
by itself, so run it FIRST: the present version keeps working with the new columns, and
nobody is shut out in between.

1. Before the day: finish `docs/PHASE2-LOCAL-TEST.md`. Check that each HICAD member can
   open the mailbox on their **personnel record** (`hr_employees.email`): the first 2FA
   code goes there. Tell managers, the other payroll roles, FOs and CPOs.
2. On the server, add `MFA_KEY` and `AUDIT_KEY` (new values) to the app's .env. The
   deploy never touches .env files. Keep a sealed copy of both.
3. Back up the live officers database.
4. Copy `config/sql/migrations/20261223_090000_access_control_phase2.sql` to the same
   folder on the server. There, run `npm run migrate:status officers`. If anything else is
   pending, stop. Then `npm run migrate:up officers`.
5. Merge to `master`. When the deploy is done, restart the proxy too (`proxy.js` changed
   in Phase 1).
6. Look in the app's log for lines starting with a red no-entry sign or a warning sign.
7. HICAD signs in and sets up 2FA, then the managers. `node scripts/access-admin.js check`.
8. Try one login of each kind: staff, DATA_ENTRY, MANAGER, FO.

Going back: put the old code back first (revert on `master`), then
`npm run migrate:down officers`. The 2FA and audit tables are kept.

Not at month end.

## 5. Not done
- ~~Spreadsheet uploaders: `fileSniff` and replacing the `xlsx` library.~~ Done, see `SECURITY-CHANGES-followups.md`.
- Removing `unsafe-inline` from the Content-Security-Policy.
- Closing dormant and leaver accounts automatically.
- Stopping an FO from changing ordinary staff e-mails without the person's say (later).
- One person entering and another approving the same payment (decided: not for now).
- Emolument admins still have one all-or-nothing role on the server.
- The remediation-plan documents have not been updated. (Those in this repo now are.)
