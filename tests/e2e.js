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
  if (o.chip) await page.click(`.chip[data-value="${o.chip}"]`);
  if (o.surface) await page.fill('#f-surface', o.surface);
  await page.fill('#f-campaign', o.campaign);
  if (o.spec != null) await page.fill('#f-spec', o.spec);
  if (o.spot != null) await page.fill('#f-spot', String(o.spot));
  await page.fill('#f-start', o.start);
  await page.fill('#f-end', o.end);
}

async function confirmOk(page) {
  await page.waitForSelector('#confirm-dialog[open]');
  await page.click('#confirm-ok');
}

(async () => {
  sql("truncate public.cm_orders; update public.cm_counters set value=0; update public.app_gates set pw_hash=null, version=1, failed_count=0, window_start=null, locked_until=null where app='cinemore';");
  const browser = await chromium.launch();

  console.log('1) Betöltés, üres állapot');
  const page = await newPage(browser);
  await page.goto(BASE);
  await page.waitForSelector('#app:not([hidden])');
  check((await page.textContent('#id-code')).trim() === 'CINE001', 'következő azonosító CINE001');
  check(await page.isVisible('#setup-box'), 'kezdő sorszám doboz látszik');
  check(await page.isDisabled('#btn-docx'), 'Word gomb tiltva mentés előtt');
  await page.screenshot({ path: path.join(OUT, '01-ures.png') });

  console.log('2) Validáció üres mentésnél');
  await page.fill('#f-campaign', '');
  await page.click('#btn-save');
  check((await page.textContent('#form-error')).includes('felületet'), 'hibaüzenet üres mentésre: ' + (await page.textContent('#form-error')));
  check(sql('select count(*) from public.cm_orders') === '0', 'nincs mentés validációs hibánál');

  console.log('3) Kezdő sorszám: utolsó kiadott = 14');
  await page.fill('#setup-last', '14');
  await page.click('#btn-setup');
  await confirmOk(page);
  await page.waitForFunction(() => document.querySelector('#id-code').textContent.trim() === 'CINE015');
  check(true, 'következő azonosító CINE015');

  console.log('4) Kitöltés + előnézet');
  await fillOrder(page, { chip: 'Onscreen', campaign: 'ERSTE zsebpénz', spec: 'Mindenhol, kivéve KIDS', spot: 30, start: '2027-01-07', end: '2027-01-20' });
  check((await page.inputValue('#f-weeks')) === '2', 'hetek automatikusan: 2');
  check((await page.textContent('#sheet-scale table')).includes('2027.01.07 - 2027.01.20 (2 hét)'), 'előnézetben az időszak');
  check((await page.textContent('#sheet-scale table')).includes('30 mp'), 'előnézetben a szpot');
  await page.screenshot({ path: path.join(OUT, '02-kitoltve.png') });

  console.log('5) Mentés');
  await page.click('#btn-save');
  await confirmOk(page);
  await page.waitForSelector('#id-box.is-saved');
  check((await page.textContent('#id-code')).trim() === 'CINE015', 'mentett azonosító CINE015');
  check(!(await page.isDisabled('#btn-docx')), 'Word gomb engedélyezve mentés után');
  check(sql("select order_code||'|'||campaign_name||'|'||period_weeks from public.cm_orders") === 'CINE015|ERSTE zsebpénz|2', 'DB-ben a sor');
  check(!(await page.isVisible('#setup-box')), 'kezdő sorszám doboz eltűnt');
  await page.screenshot({ path: path.join(OUT, '03-mentve.png') });

  console.log('6) Word letöltés');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-docx')]);
  const docx = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(docx);
  check(dl.suggestedFilename() === 'cine015_megrendelo.docx', 'fájlnév: ' + dl.suggestedFilename());
  const docXml = execSync(`unzip -p "${docx}" word/document.xml`).toString();
  for (const s of ['CINE015', 'ERSTE zsebpénz', 'Mindenhol, kivéve KIDS', '30 mp', '2027.01.07 - 2027.01.20 (2 hét)', 'Dátum: ']) {
    check(docXml.includes(s), 'docx tartalmaz: ' + s);
  }
  check(!/\{\{[A-Z_]+\}\}/.test(docXml), 'docx-ben nem maradt token');
  check(!docXml.includes('w:highlight'), 'docx-ben nincs sárga kiemelés');

  console.log('7) Szerkesztés: dirty állapotban letiltott letöltés, majd mentés');
  await page.fill('#f-spot', '20');
  check(await page.isDisabled('#btn-docx'), 'Word tiltva nem mentett módosításnál');
  await page.click('#btn-save');
  await page.waitForFunction(() => !document.querySelector('#btn-docx').disabled);
  check(sql('select spot_length_sec from public.cm_orders where order_no=15') === '20', 'módosítás mentve, azonosító változatlan');

  console.log('8) XSS-próba és második lap');
  await page.click('#btn-new');
  check((await page.textContent('#id-code')).trim() === 'CINE016', 'új lapnál CINE016');
  await fillOrder(page, { surface: 'Display', campaign: '<img src=x onerror="window.__xss=1">', start: '2027-02-04', end: '2027-02-14' });
  check((await page.inputValue('#f-weeks')) === '2', '11 nap -> 2 hét (felfelé kerekítve)');
  await page.click('#btn-save');
  await confirmOk(page);
  await page.waitForSelector('#id-box.is-saved');
  check(!(await page.evaluate(() => window.__xss)), 'XSS nem fut le');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#btn-docx')]);
  const docx2 = path.join(OUT, dl2.suggestedFilename());
  await dl2.saveAs(docx2);
  const x2 = execSync(`unzip -p "${docx2}" word/document.xml`).toString();
  check(x2.includes('&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;'), 'docx-ben escape-elt szöveg');
  check(x2.includes('–'), 'üres specifikáció/szpot helyén „–”');

  console.log('9) Párhuzamos mentés két böngészőből');
  const pA = await newPage(browser), pB = await newPage(browser);
  for (const p of [pA, pB]) { await p.goto(BASE); await p.waitForSelector('#app:not([hidden])'); }
  check((await pA.textContent('#id-code')).trim() === 'CINE017' && (await pB.textContent('#id-code')).trim() === 'CINE017', 'mindkét böngésző CINE017-et lát');
  await fillOrder(pA, { chip: 'Display', campaign: 'A kampány', start: '2027-03-04', end: '2027-03-10' });
  await fillOrder(pB, { chip: 'Autókihelyezés', campaign: 'B kampány', start: '2027-03-04', end: '2027-03-10' });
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
  check((await page.$$('#orders-body tr')).length === 1, 'keresés szűr');
  await page.fill('#list-search', '');
  await page.screenshot({ path: path.join(OUT, '04-lista.png') });
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#btn-csv')]);
  const csvPath = path.join(OUT, csv.suggestedFilename()); await csv.saveAs(csvPath);
  const csvText = fs.readFileSync(csvPath, 'utf8');
  check(csvText.startsWith('﻿Azonosító;'), 'CSV BOM + fejléc');
  check(csvText.includes('CINE015;Aktív;Onscreen;ERSTE zsebpénz'), 'CSV sor tartalma');
  await page.click('#orders-body tr:last-child');
  check((await page.textContent('#id-code')).trim() === 'CINE015', 'sor megnyitása: CINE015');
  await page.click('#btn-cancel-order');
  await page.fill('#cancel-reason', 'Ügyfél visszamondta');
  await page.click('#cancel-dialog button[value=ok]');
  await page.waitForSelector('#id-box.is-cancelled');
  check(await page.isVisible('.sheet .stamp'), 'SZTORNÓ bélyegző az előnézeten');
  check(await page.isDisabled('#f-campaign') && await page.isHidden('#btn-save'), 'sztornózott lap nem szerkeszthető');
  check(sql("select status from public.cm_orders where order_no=15") === 'cancelled', 'DB: cancelled');
  await page.screenshot({ path: path.join(OUT, '05-sztorno.png') });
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
  await pL.screenshot({ path: path.join(OUT, '06-belepes.png') });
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
  await pM.screenshot({ path: path.join(OUT, '07-mobil.png'), fullPage: true });

  console.log('14) Gaplessség a végén');
  check(sql("select string_agg(order_code, ',' order by order_no) from public.cm_orders") === 'CINE015,CINE016,CINE017,CINE018', 'azonosítók: ' + sql("select string_agg(order_code, ',' order by order_no) from public.cm_orders"));

  await browser.close();
  console.log(failures ? `\n${failures} HIBA` : '\nMINDEN TESZT RENDBEN');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
