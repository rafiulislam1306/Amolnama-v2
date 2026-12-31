# Day Close Final Submit — Apps Script setup (Eric-er jonno)

Ei file-ta (`EodSubmit.gs`) Amolnama app theke Google Sheet-e Final Submit
korar endpoint. **Prothome obosshoi Sheet-er ekta COPY-te test koro.**
Asol Sheet-e test na kore setup koro na.

## Ki ki hobe

- App Final Submit korle Sheet-er sei diner tab-e (jemon "30") shudhu
  quantity / ERS amount / device / handover boshe. Formula, Master Database,
  Live Stock — kichui chhowa hoy na, segulo nijei calculate kore.
- Prothom write-er age puro workbook-er ekta backup copy Drive-e toiri hoy.
- Prottek submit / reversal "EOD Log" tab-e lekha thake. Reopen korle
  ager number-gulo fire ashe.

## Step 1 — Sheet-er copy banao (test-er jonno)

1. Google Drive-e "Dec 2026" Sheet kholo.
2. File → Make a copy → naam dao `Dec 2026 — EOD test copy`.
3. Baki sob step prothome ei copy-te koro. Test thik hole pore asol
   Sheet-e eki step abar koro.

## Step 2 — Script-e notun file jog koro

1. Sheet khola obosthay Extensions → Apps Script.
2. Bame file list-e `+` → Script → naam dao `EodSubmit`.
3. Repo-r `apps-script/EodSubmit.gs` file-er puro lekha copy kore
   oi notun file-e paste koro. Save koro (Ctrl+S).
4. **Purono `Code.gs` file-e kichu bodlaio na.** Monthly Setup ager motoi thakbe.

## Step 3 — Secret set koro

1. Apps Script-e bame gear icon (Project Settings) → niche
   "Script Properties" → Add script property.
2. Property: `EOD_SHARED_SECRET`
3. Value: nijer banano lomba gopon lekha (kompokkhe 16 character;
   jemon 30-40 character-er random lekha). Eta karo sathe share koro na.
4. Save properties.

Secret keno: Web App URL jana thakleo secret chhara keu Sheet-e kichu
likhte parbe na. Secret vul hole script kichui lekhe na.

## Step 4 — Web App deploy koro

1. Apps Script-e upore dan dike Deploy → New deployment.
2. Gear icon → Web app select koro.
3. Description: `Amolnama EOD Submit`
4. **Execute as: Me** (tomar account diye cholbe)
5. **Who has access: Anyone**
   - "Anyone" mane URL diye login chhara call kora jabe — kintu secret
     chhara script kichui korbe na. App theke call korar jonno eta lagbe.
6. Deploy → permission chaile tomar Google account diye Allow koro.
7. **Web App URL copy koro** (https://script.google.com/macros/s/.../exec).

## Step 5 — Amolnama app-e boshao

1. Amolnama app-e Admin (Rafi) hishebe login kore Settings kholo
   (Catalog & Inventory Setup).
2. "Day Close / Reconciliation" section-e:
   - Sheet Endpoint URL: Step 4-er URL paste koro.
   - Sheet Secret: Step 3-er secret paste koro.
   - "Day Close ON" tick dao.
3. Niche **PUBLISH ALL CHANGES** chap dao.
4. Saved URL/secret app-e ar kokhono dekhano hoy na. Field faka rekhe
   publish korle ager saved value-i thake.

## Step 6 — Copy Sheet diye test koro

1. App-e Center tab → Day Close → ekta purono din select koro.
2. Sei diner AgentWise report upload koro, difference thik koro.
3. **Final Submit** → preview dekho (quantity, Deactivation report
   theke, My SIM + device + handover app theke, ERS amount) → Continue →
   abar **Final Submit**.
4. "Submitted ✓ Sheet verified" ashle copy Sheet khule dekho:
   - Sei diner tab-e quantity bosheche kina.
   - Drive-e backup copy toiri hoyeche kina.
   - "EOD Log" tab-e submit-er line ache kina.
5. App-e **Reopen** (Admin) kore dekho Sheet-er number ager jaygay
   fire ashe kina.
6. Sob thik hole asol Sheet-e Step 2–5 abar koro (notun URL + secret
   app-e boshao).

## Problem hole / rollback

- **App ager moto korte:** Settings → "Day Close ON" tick tule
  PUBLISH koro. App ekdom ager moto; agent-der kichu bodlabe na.
- **Sheet write bondho korte:** Apps Script → Deploy → Manage
  deployments → deployment Archive/Delete koro. App theke ar Sheet-e
  lekha jabe na. (Submitted din Reopen korte hole deployment abar
  lagbe, karon Reopen Sheet-er number firiye dey.)
- **Script puropuri sorate:** Apps Script-e `EodSubmit` file delete
  koro + Script Property `EOD_SHARED_SECRET` delete koro.
  `Code.gs` / Monthly Setup-e kono effect porbe na.
- **Sheet-e vul number boshe gele:** App-e sei din Reopen koro
  (Admin) — ager number fire ashbe. Boro problem hole Drive-er
  backup copy ache.
- **Secret fash hoyeche mone hole:** Step 3-te notun secret boshao,
  app Settings-eo notun secret boshao. Purono secret diye ar kaj hobe na.

## Mone rekho

- Proti masher notun workbook-e (Monthly Setup diye banano) ei setup
  abar korte hobe: notun Sheet-e `EodSubmit` file, secret, deploy,
  notun URL app-e. Masher shesh diner hisab sesh na kore Monthly
  Setup chalio na, ar ekbar-er beshi chalio na.
- Final Submit-er age diner sob difference thik ba accept korte hobe;
  na hole app submit korte dibe na.


## Stock In / Device / Handover

- Stock In (Admin / Manager / Owner): app theke item/model, quantity,
  lifting price, invoice pathale `Stock In` tab-e ekta row jog hobe.
  Same entry abar save korle duplicate hobe na.
- Device Sale: model select + quantity + selling price + Cash/MFS.
- Cash Handover / MFS Handover alada. Expense option nai.
- Itemized Bill app-e eki naam; Sheet-e `Itemized Bill (230/Month)`.
