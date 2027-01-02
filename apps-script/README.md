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
- Items resolve through the `Items` registry tab by code or name.
  App `Itemized Bill` writes to sheet row `Itemized Bill (230/Month)`.
  A product/service (or any item sent with a code) with no registry
  row blocks the submit. Nothing is written. Device models and
  Stock In items sent by name only (the app sends catalog names,
  not codes) write under their own name if they have no registry row.
- Devices (handset / router / modem / Alo) write model + qty +
  agent selling price to rows 39–53.
- `Cash Handover` and `MFS Handover` are never wiped by expenses.
  Handover is not an expense and is not in profit. A handover type
  the payload does not send keeps its Sheet row unchanged.
- Stock In from the app (Admin / Manager / Owner only) appends rows
  to `Stock In` columns A–I: Date, Invoice No, Item, Qty,
  Unit Lifting, Total, Commission, Supplier, StockInId.
  ERS lifting commission is auto: 2.75% formula in column G
  (Master `G2` sums column G). Non-ERS rows leave G blank.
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
   bottom, Total formula in F, ERS commission formula in G = 2.75%
   of the lifting amount, Supplier in H, StockInId in I, and Master
   `G2` includes the commission. Send the same Stock In again:
   no duplicate row.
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

## Month Setup from the app (Admin / Manager / Owner)

The Center tab Month Setup card creates the month sheet from the
app. Normal path: next month, after the current month's last day is
Final Submitted, locked and Sheet-verified. Recovery path: if the
current month sheet is missing (card probe checks), it creates the
current month from the previous month endpoint instead of skipping
ahead — e.g. Jan 2027 from Dec 2026 on 2 Jan. If the source last
day is not Final Submitted yet, the card warns opening uses the
source sheet as-is; duplicate check and opening verification in
the script still apply, and creation only runs from the previous
month workbook.

1. Center → Manager Tools → Month Setup. Check the target month.
2. Create Sheet → Confirm.
   The script pre-checks, locks, copies only (source unchanged),
   verifies opening/formulas/protection/editors, and trashes a
   partial copy if verification fails. Tapping again, or a second
   manager tapping, returns the existing sheet — never a duplicate.
3. Status must reach Verified. Then set up the new sheet endpoint:
   open the new sheet → Extensions → Apps Script (both files must be
   present) → Project Settings → Script Properties: set the shared
   secret → Deploy → Web App (Execute as Me, access Anyone) → copy
   the URL → app Settings: save the new URL + secret. Never share
   the secret. Tick the confirmation in the card.
4. Activate. Only a Verified sheet can become Active.
5. Rollback (card) returns activation to the previous month; then
   restore the previous URL + secret in Settings. The new sheet is
   kept, not deleted.

First run this whole flow on the TEST copy. Creating the real next
month sheet, deploying the script, and publishing Firestore rules
(`month_setups`) each need Eric's approval.

## Rollback

- App: Settings → turn Day Close OFF → Publish. App works as before.
- Script: paste the saved old `Code.gs` text back, and the old
  `EodSubmit.gs` text back. Deploy a new version.
- Sheet write off: Deploy → Manage deployments → Archive.
  Note: Reopen needs the deployment to restore Sheet numbers.
- Wrong numbers: Reopen the day in the app. The backup copy in
  Drive is the last resort.

## Payload contract (exact — app and script dialects both accepted)

The app (perfect-system) and script v2 shapes are both accepted;
the read-back proof is returned in the caller's dialect. Every
request also carries `secret`. Dates are `date: "DD/MM/YYYY"` +
`dateKey: "YYYY-MM-DD"` and must agree.

### Final Submit — app dialect (what the app sends)

```json
{ "v": 1, "mode": "submit", "submitId": "submit_YYYY-MM-DD_N_xxxxxxxx",
  "date": "30/12/2026", "dateKey": "2026-12-30", "tab": "30",
  "version": 1, "quantitiesHash": "<16 hex>", "by": "Rafi",
  "products": [{ "name": "No. 1 Plan", "qty": 3, "source": "Report" }],
  "services": [{ "name": "Itemized Bill (230/Month)", "qty": 5, "source": "Report" }],
  "ersAmount": 2029,
  "devices": [{ "item": "GDL G2", "qty": 2, "price": 1200, "source": "App" }],
  "handovers": [{ "name": "Cash Handover", "amount": 250, "source": "App" },
                { "name": "MFS Handover", "amount": 700, "source": "App" }],
  "mysimQty": 0, "deactivationQty": 10, "totals": { } }
```

- No `handsets`, no `expenses` field: existing expense rows
  (A57:D63) are **not touched**. Handover types not sent keep
  their Sheet row. Handover names are exact, amounts > 0, no
  duplicate type. `source`, `mysimQty`, `deactivationQty`,
  `totals` are accepted and ignored by the script.
- App quantities hash lines, in order: `YYYY-MM-DD|tab`,
  `p|name|qty` per product, `s|name|qty` per service,
  `ers||amount`, `d|item|qty|price` per device,
  `h|Cash Handover|amount` / `h|MFS Handover|amount` per handover
  in payload order.
- Proof: `{ok, duplicate, submitId, tab, cells, ersAmount,
  expenses, handovers: [{name, amount}], quantitiesHash, backup,
  repairs}` — `quantitiesHash` recomputed from the Sheet in the
  app scheme, `handovers` in app shape (`[]` stays `[]`), device
  cells carry `name` = item and `price`. This is exactly what the
  app's `verifyProof` checks.

### Final Submit — script v2 / legacy dialect

- `v: 2` (or 1), items may carry `code`.
  `devices: [{code, model, qty, sellingPrice}]` (aliases `item` /
  `price` also read), legacy `handsets: [{name, qty, price}]`,
  `expenses: [{description, amount}]` (array replaces the
  non-handover rows 57–63; omitted = rows untouched),
  `handovers: {cash, mfs}` or `[{type: "cash"|"mfs", amount}]`
  (either may be omitted = leave Sheet row unchanged; explicit
  `0` zeroes it; never send handover as an expense).
- Script quantities hash lines: `YYYY-MM-DD|tab`, `p|…`, `s|…`,
  `ers||…`, `h|name|qty|price` per handset, `d|model|qty|price`
  per device, `ho|cash|amount`, `ho|mfs|amount`,
  `e|description|amount` per expense (absent sections omitted,
  so legacy hashes stay valid).
- Proof `handovers` is `{cash, mfs}` (only sent types), or `null`
  when no handovers were sent.
- Reversal (both dialects): `{v: 1|2, mode: "reversal", submitId,
  date, dateKey, tab, reason, expectWritten, by}` restores the
  recorded prior cells; idempotent.

### Stock In — app dialect (what the app sends)

```json
{ "v": 1, "type": "stock-in",
  "stockInId": "stockin_YYYY-MM-DD_xxxxxxxxxxxx", "hash": "<16 hex>",
  "date": "30/12/2026", "dateKey": "2026-12-30",
  "item": "ERS", "qty": 1, "liftingPrice": 50000,
  "invoice": "INV-1", "total": 50000, "by": "Rafi",
  "actor": { "uid": "…", "name": "Rafi", "role": "admin" } }
```

- `hash` = hash of `dateKey|item|qty|liftingPrice|invoice|actorUid`;
  `stockInId` suffix is the first 12 hash chars. Role
  (`actor.role`) must be admin/manager/center_manager/owner;
  invoice required; date must be in the workbook's month.
- Proof: `{ok, duplicate, stockInId, hash, row, rows, backup,
  repairs}` — `stockInId` + `hash` echo exactly what the app's
  `postStockIn` checks.

### Stock In — script v2 dialect

- `{v: 1|2, mode: "stockIn", stockInId: "stock_YYYY-MM-DD_N_xxxxxxxx",
  role: "admin"|"manager"|"owner"|"center_manager", by,
  items: [{code, name, qty, unitPrice, invoice, supplier}],
  hash?}` — `liftingPrice`/`price` read as `unitPrice` aliases;
  optional `hash` over `stock|dateKey` +
  `si|code-or-name|qty|unitPrice|invoice` lines.
  `mode`/`type` spellings `stockIn` / `stock-in` are interchangeable.
- Reversal: `mode: "stockInReversal"` (alias
  `type: "stock-in-reversal"`), same `stockInId` (either id
  format), role as `role` or `actor.role`. It blanks A–I only on
  rows still carrying that id in column I (legacy app rows with
  no marker must still match their recorded invoice + item).
  Idempotent; unknown id is a safe no-op.

### Stock In sheet columns (both dialects)

`A Date · B Invoice No · C Item (sheet name) · D Qty ·
E Unit Lifting · F Total =ROUND(D*E,2) ·
G Commission =ROUND(D*E*0.0275,2) for ERS only, else blank ·
H Supplier · I StockInId`

The app's own append was A–F only; G/H/I are added by this script
so ERS commission lands in the column Master `G2` sums, and every
row stays traceable. Formula repair never hole-fills column G
(blank G between ERS rows is a non-ERS row).

- Every month workbook needs this setup again: both script files,
  secret, deploy, URL in app Settings. Finish the old month first.
