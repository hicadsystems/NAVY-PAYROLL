# NNCPO / Navy Payroll: follow-ups to the Phase 1-3 release

Status: **written and tested on a copy (23 December 2026); NOT deployed, not committed.**
No database migration. One package removed (`xlsx`), none added: run `npm install` on deploy.

Tests: `AUTH_E2E=1 npm run test:auth` passes 63 of 63 on MariaDB 10.11 (50 before).
The spreadsheet uploads, logo upload, password reset and all sign-in paths were also run
against the whole app, with the real role and menu matrix, in Chromium.

Item numbers (I-x) are those of `E2E-AUDIT.md`.

## 1. Sign-in and reset

| Item | Change | Files |
|---|---|---|
| I-4 | Every refused sign-in gives one answer: *"Invalid Service Number or password. If you have not set a password yet, use the 'First Time?' option."* Unknown, wrong password, first-time, plaintext, no password and leaver are the same, and each costs one argon2 check (measured: 110 to 116 ms for all). The DEBUG second check is gone. Someone who types the account's **own** password is still told what is in the way ("Account deactivated", "Use the 'First Time?' option"). | `routes/auth/unifiedLogin.js`, `utils/legacyPassword.js` |
| I-5 | `forgot-password-otp` answers before the code is sent, so neither a mail failure nor the time taken shows whether the account exists. | `routes/auth/unifiedLogin.js` |
| I-3 | The 3 wrong tries are now per code **and network address**, so a stranger cannot cancel a member's reset. 30 wrong tries from all addresses together cancel the code. | `lib/passwordReset.js`, `routes/auth/unifiedLogin.js` |
| I-7 | A 2FA e-mail that could not be sent no longer starts the 60-second wait. The user is told it was not sent (503 `NOT_SENT`). | `lib/mfa.js`, `routes/auth/mfa.js` |
| I-8 | The sign-in response and the pre-login token hold class **names**, not database names. **Part still open:** the payroll-class token does hold the database name, because `dashboard.js` and the class switch read it from there. | `routes/auth/unifiedLogin.js` |
| I-10 | The reset-link route, its token exchange and the unused SMTP start-up are removed. The code by e-mail (Termii) is the only way. | `routes/auth/unifiedLogin.js`, `lib/access/rules.js`, `server.js`, `public/script/reset-password.js` |
| extra | The sign-in pages no longer print the typed password and the token to the browser console. | `public/script/personnel-user-login.js`, `personnel-login.js` |

No longer used, and can be deleted: `providers/email.js`, `utils/email_helper.js`,
`templates/password-reset-link.html`, `templates/password-reset-otp.html`.

### The "Login successful!" popup
Shown once, when every step for the page the person lands on is passed
(`public/script/login-success.js`, used by all three places):
- staff without a second step: on the sign-in page;
- e-mail code or authenticator: on the 2FA page, after the last step (recovery codes included).
  The sign-in page shows only "Verifying…";
- payroll class: after the class login, never when the second step is still needed.

## 2. Spreadsheet uploads

- `xlsx` (SheetJS 0.18.5: prototype pollution GHSA-4r6h-8v6p-xvw6, ReDoS GHSA-5pgg-2g8v-p4x9,
  no fixed version on npm) is **removed**. `lib/sheetReader.js` reads with exceljs instead.
- Every uploader checks the content first (`verifySheet`): personnel insert and update,
  payments/deductions, variations, input documentation, salary scale, and also pay head
  adjustments and the three emolument admin uploads, which used the same library. A wrong file
  gets a 400 that says what to do, and is deleted.
- A workbook that would unpack to more than 200 MB, or has over 100,000 rows, is refused.
- The old and new readers were compared cell by cell on Excel-, openpyxl- and
  LibreOffice-made workbooks (dates, formulas, links, rich text, merged and blank rows, two
  sheets): no difference.
- **Bug fixed on the way:** payments/deductions **CSV** upload always failed (500, "csv is not
  defined"). It works now.
- Emolument personnel upload: a real Excel date is now saved as YYYY-MM-DD, as the template
  asks, not in the cell's display format.

## 3. Pages and logo

- **Unknown paths**, `/public` included, answer 404 (a small page in a browser, JSON otherwise).
  A request without a login now passes `requirePayrollGate` and is refused by the route itself;
  a new test calls every route that needs a login without one and expects 401 from each.
- **I-9:** the `emolument-form-processing` menu is gone from the dashboard, and any menu whose
  page does not exist now says "not available yet" instead of sending the user to sign in.
  (`overtime-analysis-by-dept` and `payment-statistics` also have no page; their menus are left.)
- **Logo:** `public/photos/logo.svg`, a vector tracing of `logo.png`, is the default on every web
  page. Sizes keep the crest's proportions. PDF and Excel files keep using the PNG.
- **Why it looked jagged:** the Company Profile page shrank every upload to 500 pixels, SVG
  included, and the pages squeezed it to a wrong shape. Uploads are now kept as they are: SVG up
  to 2 MB, pictures up to 2 MB and 2,000 pixels a side (larger ones are reduced to fit).
- An SVG with scripts or outside links is refused, and logos are served so that they can run
  nothing. Excel exports get a PNG of an SVG logo.
- Favicons, app icons and `site.webmanifest` are regenerated from the crest. (The Apple icon and
  manifest did exist; the manifest had no name.)

## 4. What this might break

1. **Old `.xls` files are refused**, with a message to save as `.xlsx`. exceljs cannot read them.
   Tell the people who upload before release.
2. A person refused at sign-in is no longer told *why* unless the password was right. The help
   desk should expect "it says invalid" from leavers and first-time users.
3. A member whose e-mail did not arrive sees the same page as always. Watch the log for
   `forgot-password-otp error`.
4. Reset links e-mailed by an older version do not work. (None could be sent.)
5. If a database column is too small for a logo, the upload is refused with a message.

## 5. After deploy

1. **Company Profile > click the logo > choose `public/photos/logo.svg`.** While an old low-quality
   upload is stored there, it is still shown instead of the new crest.
2. Upload one real sheet of each kind.
3. Sign in once as staff, DATA_ENTRY, MANAGER and FO.

## 6. Larger follow-ups, scoped but not done

| Item | What it takes | Size |
|---|---|---|
| CSP without `unsafe-inline` | Section files are injected with inline scripts and `onclick=` attributes. Move those into files, one section at a time, with a report-only policy first; then nonces for the rest. | Large |
| An FO changing ordinary staff e-mails unnoticed | Send a notice to the **old** address and an in-app notification, and hold password resets to a new address for, say, 24 hours. Needs a decision on people whose old mailbox is dead. | Medium |
| Dormant and leaver accounts | Nightly job: suspend payroll users who have left or not signed in for N days, write to the audit trail, start with a report-only run. Needs N and a last-sign-in column (migration). | Medium |
| Emolument admin role | Split EMOL_ADMIN into permissions as payroll roles have (`emol:` rules to menu and action rules), with a migration that gives today's admins everything. | Large |
| Database name in the payroll-class token (rest of I-8) | Put the class name in the token and resolve it in `authentication.js`, then change `dashboard.js`, class switch, refresh and lock screen together. | Medium |
