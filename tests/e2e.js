// Végponttól végpontig teszt: lásd tests/README.md
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const OUT = process.env.OUT_DIR || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080/index.html';
const CSP = fs.readFileSync(path.join(__dirname, '..', 'public', '_headers'), 'utf8').match(/Content-Security-Policy: (.+)/)[1].trim();
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:8787';
const PSQL = `psql -h ${process.env.PGHOST || '/var/lib/postgresql/cmtest'} -p ${process.env.PGPORT || 54329} -U postgres -qtA -c`;
const sql = (q) => execSync(`${PSQL} "${q}"`).toString().trim();

let failures = 0;
function check(cond, msg) {
  if (cond) console.log('  OK  ', msg);
  else { failures++; console.log('  FAIL', msg); }
}

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'hu-HU', acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { failures++; console.log('  PAGEERROR', e.message); });
  page.on('console', (m) => { if (m.type() === 'error') console.log('  console.error:', m.text()); });
  page.on('dialog', (d) => d.accept());
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) { failures++; console.log('  CSP', m.text()); } });
  await page.route('http://127.0.0.1:8080/**', async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, headers: { ...r.headers(), 'content-security-policy': CSP } });
  });
  await page.route('https://yykrimvaagjqqovkdjfo.supabase.co/rest/v1/rpc/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const r = await fetch(MOCK + u.pathname, { method: 'POST', body: req.postData() || '{}' });
    await route.fulfill({ status: r.status, contentType: 'application/json', body: await r.text() });
  });
  return page;
}

async function fillOrder(page, o) {
  if (o.partner != null) { await page.fill('#f-partner', o.partner); await page.dispatchEvent('#f-partner', 'change'); }
  if (o.chip) await page.click(`.chip[data-value="${o.chip}"]`);
  if (o.surface) await page.fill('#f-surface', o.surface);
  for (const t of o.types || []) await page.check(`#display-type-boxes input[value="${t}"]`);
  await page.fill('#f-campaign', o.campaign);
  if (o.spec != null) await page.fill('#f-spec', o.spec);
  if (o.spot != null) await page.fill('#f-spot', String(o.spot));
  await page.selectOption('#f-start', o.start);
  await page.selectOption('#f-end', o.end);
  if (o.fixed != null) await page.fill('#f-fixed', String(o.fixed));
}

async function confirmOk(page) {
  await page.waitForSelector('#confirm-dialog[open]');
  await page.click('#confirm-ok');
}

(async () => {
  sql("truncate public.cm_orders; update public.cm_counters set value=0; delete from public.cm_partners where source='order'; update public.cm_partners set use_count=0, last_used_at=null; update public.cm_price_items set price=null, unit='week'; update public.app_gates set pw_hash=null, version=1, failed_count=0, window_start=null, locked_until=null where app='cinemore';");
  const browser = await chromium.launch();

  console.log('1) Betöltés, üres állapot');
  const page = await newPage(browser);
  await page.goto(BASE);
  await page.waitForSelector('#app:not([hidden])');
  check((await page.textContent('#id-code')).trim() === 'CINE001', 'következő azonosító CINE001');
  check(await page.isVisible('#setup-box'), 'kezdő sorszám doboz látszik');
  check(await page.isDisabled('#btn-docx'), 'Word gomb tiltva mentés előtt');
  await page.screenshot({ path: path.join(OUT, '01-ures.png') });

  console.log('2) Validáció üres mentésnél, mezők');
  await page.click('#btn-save');
  check((await page.textContent('#form-error')).includes('partnert'), 'hibaüzenet üres mentésre: ' + (await page.textContent('#form-error')));
  check(sql('select count(*) from public.cm_orders') === '0', 'nincs mentés validációs hibánál');
  check(!(await page.$('#f-user')), 'nincs „Kitöltő neve” mező');
  check(await page.$eval('#f-weeks', (e) => e.tagName) === 'OUTPUT', 'a hét nem beviteli mező');
  const starts = await page.$$eval('#f-start option', (os) => os.map((o) => o.value).filter(Boolean));
  check(starts.length > 50 && starts.every((d) => new Date(d + 'T00:00:00Z').getUTCDay() === 4), `kezdőnap csak csütörtök (${starts.length} opció)`);
  check(await page.isDisabled('#f-end'), 'vége tiltva, amíg nincs kezdet');
  await page.selectOption('#f-start', '2027-01-07');
  const ends = await page.$$eval('#f-end option', (os) => os.map((o) => o.value).filter(Boolean));
  check(ends.length === 104 && ends.every((d) => new Date(d + 'T00:00:00Z').getUTCDay() === 3) && ends[0] === '2027-01-13', 'vége csak szerda, első: ' + ends[0]);
  const partnerOpts = await page.$$eval('#partner-list option', (os) => os.map((o) => o.value));
  check(partnerOpts.join(',') === 'ERSTE,K&H,ONE', 'partnerlista az Etelkából: ' + partnerOpts.join(','));

  console.log('3) Kezdő sorszám: utolsó kiadott = 14');
  await page.fill('#setup-last', '14');
  await page.click('#btn-setup');
  await confirmOk(page);
  await page.waitForFunction(() => document.querySelector('#id-code').textContent.trim() === 'CINE015');
  check(true, 'következő azonosító CINE015');

  console.log('4) Onscreen kitöltés + árszabály');
  await fillOrder(page, { partner: 'erste', chip: 'Onscreen', campaign: 'zsebpénz', spec: 'Mindenhol, kivéve KIDS', start: '2027-01-07', end: '2027-01-20' });
  check((await page.inputValue('#f-partner')) === 'ERSTE', 'partner nyilvántartott írásmódra: ERSTE');
  await page.click('#btn-save');
  check((await page.textContent('#form-error')).includes('szpot'), 'Onscreen szpot kötelező');
  await page.fill('#f-spot', '30');
  check((await page.textContent('#f-weeks')).trim() === '2 hét', 'hetek automatikusan: 2 hét');
  const price = await page.inputValue('#f-price');
  check(price.startsWith('6 Ft / kontaktus (0,2 Ft / kontaktus / mp × 30 mp)') && price.includes('4. sz. melléklet 4. pont'), 'Onscreen díj (2027): ' + price);
  const tbl = await page.textContent('#sheet-scale table');
  check(tbl.includes('2027.01.07 - 2027.01.20 (2 hét)') && tbl.includes('ERSTE zsebpénz') && tbl.includes('30 mp'), 'előnézet: időszak, kampány partnerrel, szpot');
  await page.screenshot({ path: path.join(OUT, '02-kitoltve.png') });

  console.log('5) Mentés');
  await page.click('#btn-save');
  await confirmOk(page);
  await page.waitForSelector('#id-box.is-saved');
  check((await page.textContent('#id-code')).trim() === 'CINE015', 'mentett azonosító CINE015');
  check(!(await page.isDisabled('#btn-docx')), 'Word gomb engedélyezve mentés után');
  check(sql("select order_code||'|'||partner||'|'||campaign_name||'|'||period_weeks from public.cm_orders") === 'CINE015|ERSTE|zsebpénz|2', 'DB-ben a sor');
  check(sql("select use_count from public.cm_partners where name='ERSTE'") === '1', 'partner használata rögzítve');
  check(!(await page.isVisible('#setup-box')), 'kezdő sorszám doboz eltűnt');
  check(!(await page.textContent('#price-hint')).includes('Kézzel'), 'mentett lapon az ár nem „kézi”');
  await page.screenshot({ path: path.join(OUT, '03-mentve.png') });

  console.log('6) Word letöltés');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-docx')]);
  const docx = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(docx);
  check(dl.suggestedFilename() === 'cine015_megrendelo.docx', 'fájlnév: ' + dl.suggestedFilename());
  const docXml = execSync(`unzip -p "${docx}" word/document.xml`).toString();
  for (const s of ['CINE015', 'ERSTE zsebpénz', 'Onscreen', 'Mindenhol, kivéve KIDS', '30 mp', '2027.01.07 - 2027.01.20 (2 hét)', '6 Ft / kontaktus', 'Dátum: ']) {
    check(docXml.includes(s), 'docx tartalmaz: ' + s);
  }
  check(!/\{\{[A-Z_]+\}\}/.test(docXml), 'docx-ben nem maradt token');
  check(!docXml.includes('w:highlight'), 'docx-ben nincs sárga kiemelés');

  console.log('7) Szerkesztés: dirty állapotban letiltott letöltés, majd mentés');
  await page.fill('#f-spot', '20');
  check(await page.isDisabled('#btn-docx'), 'Word tiltva nem mentett módosításnál');
  check((await page.inputValue('#f-price')).startsWith('4 Ft / kontaktus'), 'ár követi a szpothosszt');
  await page.click('#btn-save');
  await page.waitForFunction(() => !document.querySelector('#btn-docx').disabled);
  check(sql('select spot_length_sec from public.cm_orders where order_no=15') === '20', 'módosítás mentve, azonosító változatlan');

  console.log('8) Display: típus kötelező, fix árlista, XSS');
  await page.click('#btn-new');
  check((await page.textContent('#id-code')).trim() === 'CINE016', 'új lapnál CINE016');
  await fillOrder(page, { partner: 'Kabiri', chip: 'Display', campaign: '<img src=x onerror="window.__xss=1">', start: '2027-02-04', end: '2027-02-17' });
  check(await page.isVisible('#display-types'), 'Display-típus pipák látszanak');
  await page.click('#btn-save');
  check((await page.textContent('#form-error')).includes('legalább egy típust'), 'Display típus kötelező');
  await page.check('#display-type-boxes input[value="TV"]');
  await page.check('#display-type-boxes input[value="LED"]');
  check((await page.textContent('#fixed-hint')).includes('nincs megadva: TV, LED'), 'üres árlista jelzése');
  await page.click('#btn-prices');
  await page.fill('#price-display_tv', '300000');
  await page.fill('#price-display_led', '200000');
  await page.screenshot({ path: path.join(OUT, '04-fix-arak.png') });
  await page.click('#prices-save');
  await page.waitForSelector('#prices-dialog:not([open])', { state: 'attached' });
  await page.waitForFunction(() => document.querySelector('#f-fixed').value !== '');
  check((await page.inputValue('#f-fixed')) === '1000000', 'fix ár az árlistából: 2 hét × 500 000');
  check((await page.inputValue('#f-price')) === '1 000 000 Ft (fix ár)', 'ár szövege: ' + (await page.inputValue('#f-price')));
  check((await page.textContent('#sheet-scale table')).includes('Display (TV, LED)'), 'előnézet: Display (TV, LED)');
  await page.screenshot({ path: path.join(OUT, '05-display.png') });
  await page.click('#btn-save');
  await confirmOk(page);
  await page.waitForSelector('#id-box.is-saved');
  check(!(await page.evaluate(() => window.__xss)), 'XSS nem fut le');
  check(sql("select array_to_string(display_types, ',')||'|'||fixed_price from public.cm_orders where order_no=16") === 'TV,LED|1000000', 'DB: típusok és fix ár');
  check((await page.$$eval('#partner-list option', (os) => os.map((o) => o.value))).includes('Kabiri'), 'új partner a legördülőben');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#btn-docx')]);
  const docx2 = path.join(OUT, dl2.suggestedFilename());
  await dl2.saveAs(docx2);
  const x2 = execSync(`unzip -p "${docx2}" word/document.xml`).toString();
  check(x2.includes('Kabiri &lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;'), 'docx-ben escape-elt szöveg');
  check(x2.includes('Display (TV, LED)') && x2.includes('1 000 000 Ft (fix ár)'), 'docx: felület és fix ár');

  console.log('9) Párhuzamos mentés két böngészőből');
  const pA = await newPage(browser), pB = await newPage(browser);
  for (const p of [pA, pB]) { await p.goto(BASE); await p.waitForSelector('#app:not([hidden])'); }
  check((await pA.textContent('#id-code')).trim() === 'CINE017' && (await pB.textContent('#id-code')).trim() === 'CINE017', 'mindkét böngésző CINE017-et lát');
  await fillOrder(pA, { partner: 'ONE', chip: 'Display', types: ['Projektor'], campaign: 'A kampány', start: '2027-03-04', end: '2027-03-10', fixed: 150000 });
  await fillOrder(pB, { partner: 'Suzuki', chip: 'Autókihelyezés', campaign: 'B kampány', start: '2027-03-04', end: '2027-03-10', fixed: 800000 });
  await pA.click('#btn-save'); await pB.click('#btn-save');
  await Promise.all([confirmOk(pA), confirmOk(pB)]);
  await Promise.all([pA.waitForSelector('#id-box.is-saved'), pB.waitForSelector('#id-box.is-saved')]);
  const codes = [(await pA.textContent('#id-code')).trim(), (await pB.textContent('#id-code')).trim()].sort();
  check(codes.join(',') === 'CINE017,CINE018', 'különböző azonosítók: ' + codes.join(','));
  const toastTexts = (await pA.$$eval('.toast', (t) => t.map((x) => x.textContent))).concat(await pB.$$eval('.toast', (t) => t.map((x) => x.textContent)));
  check(toastTexts.some((t) => t.includes('közben más is mentett')), 'a későbbi mentő figyelmeztetést kap');

  console.log('10) Lista, keresés, sztornó');
  await page.click('#tab-list');
  await page.click('#btn-refresh');
  await page.waitForFunction(() => document.querySelectorAll('#orders-body tr').length === 4);
  check(true, '4 sor a listában');
  await page.fill('#list-search', 'ERSTE');
  check((await page.$$('#orders-body tr')).length === 1, 'keresés partnerre szűr');
  await page.fill('#list-search', '');
  await page.screenshot({ path: path.join(OUT, '06-lista.png') });
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#btn-csv')]);
  const csvPath = path.join(OUT, csv.suggestedFilename()); await csv.saveAs(csvPath);
  const csvText = fs.readFileSync(csvPath, 'utf8');
  check(csvText.startsWith('﻿Azonosító;'), 'CSV BOM + fejléc');
  check(csvText.includes('CINE015;Aktív;ERSTE;Onscreen;;zsebpénz;ERSTE zsebpénz'), 'CSV sor tartalma');
  check(csvText.includes('CINE016;Aktív;Kabiri;Display;TV, LED'), 'CSV: Display-típus');
  await page.click('#orders-body tr:last-child');
  check((await page.textContent('#id-code')).trim() === 'CINE015', 'sor megnyitása: CINE015');
  check((await page.inputValue('#f-start')) === '2027-01-07' && (await page.inputValue('#f-end')) === '2027-01-20', 'megnyitáskor a dátumok visszatöltve');
  await page.click('#btn-cancel-order');
  await page.fill('#cancel-reason', 'Ügyfél visszamondta');
  await page.click('#cancel-dialog button[value=ok]');
  await page.waitForSelector('#id-box.is-cancelled');
  check(await page.isVisible('.sheet .stamp'), 'SZTORNÓ bélyegző az előnézeten');
  check(await page.isDisabled('#f-campaign') && await page.isHidden('#btn-save'), 'sztornózott lap nem szerkeszthető');
  check(sql("select status from public.cm_orders where order_no=15") === 'cancelled', 'DB: cancelled');
  await page.screenshot({ path: path.join(OUT, '07-sztorno.png') });
  await page.click('#btn-restore-order');
  await confirmOk(page);
  await page.waitForSelector('#id-box.is-saved');
  check(sql("select status from public.cm_orders where order_no=15") === 'active', 'visszaállítás működik');

  console.log('11) Nyomtatási kép (PDF)');
  await page.evaluate(() => { window.print = () => {}; });
  await page.click('#btn-print');
  await page.emulateMedia({ media: 'print' });
  await page.pdf({ path: path.join(OUT, 'print.pdf'), preferCSSPageSize: true, printBackground: true });
  await page.emulateMedia({ media: 'screen' });
  const pages = execSync(`pdfinfo "${path.join(OUT, 'print.pdf')}" | grep Pages`).toString();
  check(/Pages:\s+1\b/.test(pages), 'nyomtatás 1 oldal: ' + pages.trim());

  console.log('12) Jelszó');
  sql("update public.app_gates set pw_hash = extensions.crypt('titkos123', extensions.gen_salt('bf')), version = version + 1 where app='cinemore';");
  const pL = await newPage(browser);
  await pL.goto(BASE);
  await pL.waitForSelector('#login-form:not([hidden])');
  check(sql("select failed_count from public.app_gates where app='cinemore'") === '0', 'betöltés nem növeli a hibaszámlálót');
  await pL.fill('#login-pw', 'rossz');
  await pL.click('#login-form button[type=submit]');
  await pL.waitForFunction(() => document.querySelector('#login-err').textContent.length > 0);
  check((await pL.textContent('#login-err')).includes('Hibás jelszó'), 'rossz jelszó üzenet');
  check(sql("select failed_count from public.app_gates where app='cinemore'") === '1', 'hibás próbálkozás számolva');
  await pL.screenshot({ path: path.join(OUT, '09-belepes.png') });
  await pL.fill('#login-pw', 'titkos123');
  await pL.click('#login-form button[type=submit]');
  await pL.waitForSelector('#app:not([hidden])');
  check((await pL.textContent('#id-code')).trim() === 'CINE019', 'belépés után CINE019');
  await pL.reload();
  await pL.waitForSelector('#app:not([hidden])');
  check(true, 'újratöltés után megjegyzett jelszóval belép');
  // a régi böngésző (jelszó nélkül) mentéskor visszadobódik a belépéshez
  await pA.click('#btn-new');
  await pA.waitForSelector('#login-form:not([hidden])');
  check(true, 'jelszócsere után a régi munkamenet belépést kér');

  console.log('13) Mobil nézet');
  const pM = await newPage(browser, { viewport: { width: 390, height: 844 } });
  sql("update public.app_gates set pw_hash = null where app='cinemore';");
  await pM.goto(BASE);
  await pM.waitForSelector('#app:not([hidden])');
  await pM.screenshot({ path: path.join(OUT, '08-mobil.png'), fullPage: true });

  console.log('14) Gaplessség a végén');
  check(sql("select string_agg(order_code, ',' order by order_no) from public.cm_orders") === 'CINE015,CINE016,CINE017,CINE018', 'azonosítók: ' + sql("select string_agg(order_code, ',' order by order_no) from public.cm_orders"));

  await browser.close();
  console.log(failures ? `\n${failures} HIBA` : '\nMINDEN TESZT RENDBEN');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
