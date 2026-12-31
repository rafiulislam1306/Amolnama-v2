# Sheet Scripts — Setup for Eric (TEST copy first)

Two files:

- `EodSubmit.gs` — Day Close Final Submit + Stock In endpoint (v2).
- `MonthlyTemplateAndCalc.gs` — Create Next Month + Stock In price fill.
  This replaces the old `Code.gs`.

**Do every step first on the TEST copy (`Dec 2026 TEST`).**
Do not touch the real `Dec 2026` sheet until the TEST copy passes
and you approve.

## What v2 does

- Before any write, formulas on all sheets are checked. Daily tabs
  1–31 are checked against the Template tab. Blank or wrong formulas
  are restored and logged in `EOD Log`.
- Items resolve through the `Items` registry tab by code.
  App `Itemized Bill` writes to sheet row `Itemized Bill (230/Month)`.
  An item with no registry row blocks the submit. Nothing is written.
- Devices (handset / router / modem / Alo) write model + qty +
  agent selling price to rows 39–53.
- `Cash Handover` and `MFS Handover` are never wiped by expenses.
  Handover is not an expense and is not in profit.
- Stock In from the app (Admin / Manager / Owner only) appends rows
  to `Stock In`. ERS lifting commission is auto: 2.75% in column H.
- Backup copy before the first write, `EOD Log` record, read-back
  check, and Reopen reversal work as before.

## Step 1 — Open the TEST copy

1. Open Google Drive.
2. Open `Dec 2026 TEST`.
3. Confirm the tab list has: daily tabs `1`–`31`, `Master Database`,
   `Stock In`, `Master_Template` (or `Template`), `Commission Master`,
   and `Items`.

`Items` tab columns, row 1 headers exactly:

`Code | Sheet Name | App Name | Category | Lifting source | Fixed selling price | Commission rule | Active`

Every sellable item needs one row. Example:

`SVC-IB | Itemized Bill (230/Month) | Itemized Bill | Service | | | No commission | Yes`

## Step 2 — Replace Code.gs (Monthly script)

1. In the TEST sheet: Extensions → Apps Script.
2. Open `Code.gs`. Select all, copy it, and save the old text in a
   safe note. This is your rollback.
3. Delete the old text in `Code.gs`.
4. Paste the full text of `apps-script/MonthlyTemplateAndCalc.gs`.
5. Save (Ctrl+S).

## Step 3 — Add or replace EodSubmit.gs

1. If an `EodSubmit` file already exists, open it, select all, delete.
   If not: left file list → `+` → Script → name it `EodSubmit`.
2. Paste the full text of `apps-script/EodSubmit.gs`.
3. Save (Ctrl+S).

## Step 4 — Secret

1. Apps Script → gear icon (Project Settings) → Script Properties.
2. If `EOD_SHARED_SECRET` already exists, keep it.
3. If not, add it: property `EOD_SHARED_SECRET`, value = a long
   secret text (30–40 random characters). Do not share it.
4. Save properties.

## Step 5 — Deploy a new Web App version

1. Apps Script → Deploy → Manage deployments.
2. Edit (pencil) the existing Web App deployment, or New deployment
   → gear → Web app.
3. Description: `Amolnama EOD Submit v2`
4. Execute as: **Me**. Who has access: **Anyone**.
   "Anyone" only lets the app call the URL. Without the secret,
   the script writes nothing.
5. Deploy. Allow permission with your Google account if asked.
6. Copy the Web App URL (`https://script.google.com/macros/s/.../exec`).
   Editing the existing deployment keeps the same URL. A new
   deployment gives a new URL — then update the app Settings too.

## Step 6 — Test on the TEST copy

Do these in order. Stop if any step fails.

1. **Formula repair test:** In TEST tab `3`, clear one formula cell
   outside the blue input area (for example a handset total formula).
   Submit that day from the app. Check: formula is back, and
   `EOD Log` has a `repair` row.
2. **Submit test:** App → Day Close → Final Submit one day.
   Check the day tab: quantities, device model/qty/price,
   `Itemized Bill (230/Month)` qty, expenses.
3. **Handover test:** Check `Cash Handover` and `MFS Handover` rows
   keep their amounts after submit. Submit again after Reopen.
   Handover amounts must not be wiped.
4. **Reopen test:** Reopen the day in the app. Sheet numbers return
   to the old values.
5. **Stock In test:** From the app (Admin/Manager/Owner), send one
   small Stock In with one ERS row. Check `Stock In`: new row at the
   bottom, Total formula in F, ERS commission in H = 2.75% of the
   lifting amount. Send the same Stock In again: no duplicate row.
6. **Monthly test:** In the TEST sheet, menu `Monthly Setup` →
   `Create Next Month`. Enter month `1`, year `2027`.
   Check the report: opening matched count, formula mismatches `0`,
   protection OK. Open the new file and check daily tabs, opening
   rows in `Stock In`, and editors. Run it again with the same
   month: it must block with "already exists".
   Delete the test `Jan 2027` file after checking.
7. **Stock In price test:** In `Stock In`, type an item code in
   column C on a new row. The name fills in, and column E price
   fills only if it was blank. Type a price first, then the code:
   your typed price must stay.

## Step 7 — Real sheet (only after you approve)

Repeat Steps 2–5 on the real `Dec 2026` sheet. Then do one real
Final Submit on a fresh day, in date order, and check the day tab,
`EOD Log`, and Master stock before continuing.

## Rollback

- App: Settings → turn Day Close OFF → Publish. App works as before.
- Script: paste the saved old `Code.gs` text back, and the old
  `EodSubmit.gs` text back. Deploy a new version.
- Sheet write off: Deploy → Manage deployments → Archive.
  Note: Reopen needs the deployment to restore Sheet numbers.
- Wrong numbers: Reopen the day in the app. The backup copy in
  Drive is the last resort.

## Notes for the app payload (v2)

- Submit: `v: 2`, items may carry `code`. `devices: [{code, model,
  qty, sellingPrice}]`. `handovers: {cash, mfs}` (amounts, either
  may be omitted = leave Sheet row unchanged; never send handover
  as an expense).
- Quantities hash: v1 lines unchanged. New lines, only when present:
  `d|model|qty|price`, `ho|cash|amount`, `ho|mfs|amount`,
  placed after handset lines and before expense lines.
- Stock In: `mode: "stockIn"`, `stockInId: "stock_YYYY-MM-DD_N_xxxxxxxx"`,
  `role: "admin" | "manager" | "owner" | "center_manager"`,
  `items: [{code, name, qty, unitPrice, invoice, supplier}]`,
  optional `hash` over `stock|dateKey` + `si|code-or-name|qty|unitPrice|invoice` lines.
- Stock In reversal: `mode: "stockInReversal"` with the same
  `stockInId` and role. It blanks only rows still carrying that ID.
- Every month workbook needs this setup again: both script files,
  secret, deploy, URL in app Settings. Finish the old month first.
