/* CINEMORE megrendelőlap – kliens
 *
 * Az azonosítót (CINE001, CINE002, …) kizárólag a szerver osztja ki, mentéskor
 * (public.cm_create). A böngésző csak megmutatja a következő szabad számot.
 */
(() => {
  'use strict';

  const CFG = window.CM_CONFIG;
  const LS_PW = 'cm.pw';
  const LS_PWV = 'cm.pwv';
  const DISPLAY_TYPES = CFG.displayTypes || ['TV', 'LED', 'Projektor'];
  const PRICE_KEY = { TV: 'display_tv', LED: 'display_led', Projektor: 'display_projektor' };

  const PLACEHOLDERS = {
    surface: 'Onscreen/Autókihelyezés/Display/stb',
    campaign_name: 'Pl. ERSTE zsebpénz / ONE tavasz, stb',
    campaign_spec: 'Pl. Mindenhol, kivéve KIDS/csak 18-as',
    spot: 'X mp',
    period: 'eeee.hh.nn - eeee.hh.nn (X hét)',
  };

  const state = {
    pw: null,          // jelszó (null, ha az apphoz nincs jelszó beállítva)
    gateVersion: 0,
    info: null,        // cm_info eredménye
    orders: [],
    current: null,     // a megnyitott, mentett megrendelés (null = új lap)
    priceManual: false, // a „Nettónettó ár” szövegét kézzel írták át
    fixedManual: false, // a fix árat kézzel adták meg (nem az árlistából)
    busy: false,
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---------------------------------------------------------------------------
  // Segédek
  // ---------------------------------------------------------------------------
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function todayISO() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function fmtDate(iso) {
    if (!iso) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    return m ? `${m[1]}.${m[2]}.${m[3]}` : iso;
  }
  function fmtDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function daysBetween(a, b) {
    const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
    const db = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
    return Math.round((db - da) / 86400000) + 1;
  }
  const isISODate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  function isoToUTC(iso) { return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)); }
  function utcToISO(t) { return new Date(t).toISOString().slice(0, 10); }
  function addDays(iso, n) { return utcToISO(isoToUTC(iso) + n * 86400000); }
  function isoDow(iso) { const d = new Date(isoToUTC(iso)).getUTCDay(); return d === 0 ? 7 : d; } // hétfő = 1
  function weeksOf(start, end) {
    if (!isISODate(start) || !isISODate(end) || end < start) return null;
    const days = daysBetween(start, end);
    return days % 7 === 0 ? days / 7 : null;
  }
  // Számformázás a lapra: 1 500 000 és 0,2
  function fmtInt(n) { return String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }
  function fmtDec(n) { return String(Math.round(Number(n) * 10000) / 10000).replace('.', ','); }

  function periodText(o) {
    if (!o.period_start || !o.period_end) return '';
    let s = `${fmtDate(o.period_start)} - ${fmtDate(o.period_end)}`;
    if (o.period_weeks) s += ` (${o.period_weeks} hét)`;
    return s;
  }
  function spotText(o) {
    return o.spot_length_sec ? `${o.spot_length_sec} mp` : '–';
  }
  function surfaceKind(surface) {
    const v = String(surface || '').trim().toLowerCase();
    if (v === 'onscreen') return 'onscreen';
    if (v === 'display') return 'display';
    if (v === 'autókihelyezés') return 'auto';
    return 'other';
  }
  // Felület a lapon: „Display (TV, LED)”
  function surfaceLabel(o) {
    const types = Array.isArray(o.display_types) ? o.display_types : [];
    return surfaceKind(o.surface) === 'display' && types.length ? `${o.surface} (${types.join(', ')})` : (o.surface || '');
  }
  // Kampány neve a lapon: „ERSTE zsebpénz” (a partner neve elé kerül, ha a kampánynév nem azzal kezdődik)
  function campaignLabel(o) {
    const c = o.campaign_name || '', p = o.partner || '';
    if (!p) return c;
    if (!c) return p;
    return c.toLowerCase().startsWith(p.toLowerCase()) ? c : `${p} ${c}`;
  }

  function toast(msg, kind) {
    const t = el('div', { class: 'toast' + (kind ? ' is-' + kind : ''), role: kind === 'error' ? 'alert' : 'status', text: msg });
    const box = $('#toasts');
    while (box.childElementCount >= 3) box.firstElementChild.remove();
    box.append(t);
    setTimeout(() => t.remove(), kind === 'error' ? 7000 : 4500);
  }

  function setBusy(on) {
    state.busy = on;
    document.body.style.cursor = on ? 'progress' : '';
    $('#btn-save').disabled = on;
  }

  // ---------------------------------------------------------------------------
  // API (Supabase PostgREST RPC)
  // ---------------------------------------------------------------------------
  class AuthError extends Error {}

  async function rpc(fn, args) {
    let res;
    try {
      res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { apikey: CFG.supabaseKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(args || {}),
      });
    } catch (e) {
      throw new Error('Nem érem el a szervert. Ellenőrizd az internetkapcsolatot, majd próbáld újra.');
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!res.ok) {
      const msg = data && data.message ? data.message : `Szerverhiba (${res.status}).`;
      throw new Error(msg);
    }
    if (data && typeof data === 'object' && !Array.isArray(data) && data.auth_error) {
      throw new AuthError(data.auth_error);
    }
    return data;
  }

  // Minden védett hívás ezen megy át: jelszóhiba esetén visszadob a belépéshez.
  async function call(fn, args) {
    try {
      return await rpc(fn, Object.assign({ p_password: state.pw }, args));
    } catch (e) {
      if (e instanceof AuthError) {
        forgetPassword();
        showLogin(e.message);
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Belépés
  // ---------------------------------------------------------------------------
  function storedPassword() {
    return localStorage.getItem(LS_PW) ?? sessionStorage.getItem(LS_PW);
  }
  function storedVersion() {
    return Number(localStorage.getItem(LS_PWV) ?? sessionStorage.getItem(LS_PWV) ?? -1);
  }
  function forgetPassword() {
    for (const s of [localStorage, sessionStorage]) { s.removeItem(LS_PW); s.removeItem(LS_PWV); }
    state.pw = null;
  }

  function showLogin(message) {
    $('#app').hidden = true;
    $('#boot').hidden = false;
    $('#boot-msg').textContent = 'A megrendelőlapok jelszóval védettek.';
    $('#login-form').hidden = false;
    $('#login-err').textContent = message || '';
    $('#login-pw').value = '';
    setTimeout(() => $('#login-pw').focus(), 0);
  }

  async function boot() {
    let version;
    try {
      version = await rpc('app_gate_version', { p_app: CFG.gateApp });
    } catch (e) {
      $('#boot-msg').textContent = e.message;
      return;
    }
    if (version === null || version === undefined) {
      $('#boot-msg').textContent = 'Az alkalmazás nincs regisztrálva a jelszókapuban (app_gates).';
      return;
    }
    state.gateVersion = version;
    if (version === 0) {
      state.pw = null;
      return start();
    }
    const pw = storedPassword();
    if (pw && storedVersion() === version) {
      state.pw = pw;
      return start();
    }
    forgetPassword();
    showLogin();
  }

  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pw = $('#login-pw').value;
    if (!pw) return;
    const btn = $('#login-form button[type=submit]');
    btn.disabled = true;
    $('#login-err').textContent = '';
    try {
      await rpc('cm_info', { p_password: pw });
      const store = $('#login-remember').checked ? localStorage : sessionStorage;
      forgetPassword();
      store.setItem(LS_PW, pw);
      store.setItem(LS_PWV, String(state.gateVersion));
      state.pw = pw;
      await start();
    } catch (e) {
      $('#login-err').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#btn-logout').addEventListener('click', () => {
    if (isDirty() && !confirm('Van nem mentett módosítás. Biztosan kilépsz?')) return;
    forgetPassword();
    location.reload();
  });

  async function start() {
    try {
      await Promise.all([refreshInfo(), refreshList()]);
    } catch (e) {
      if (!(e instanceof AuthError)) $('#boot-msg').textContent = e.message;
      return;
    }
    $('#boot').hidden = true;
    $('#app').hidden = false;
    $('#btn-logout').hidden = !state.pw;
    if (!$('#f-date').value) resetForm();
    renderAll();
  }

  // ---------------------------------------------------------------------------
  // Adatok frissítése
  // ---------------------------------------------------------------------------
  async function refreshInfo() {
    state.info = await call('cm_info');
    renderIdBox();
    renderSetup();
    renderPartnerOptions();
    if (!$('#app').hidden) onFormChange();
  }
  async function refreshList() {
    const rows = await call('cm_list');
    state.orders = Array.isArray(rows) ? rows : [];
    $('#count-badge').textContent = String(state.orders.length);
    renderSurfaceOptions();
    renderList();
  }

  let lastFocusRefresh = 0;
  window.addEventListener('focus', () => {
    if ($('#app').hidden || Date.now() - lastFocusRefresh < 15000) return;
    lastFocusRefresh = Date.now();
    refreshInfo().catch(() => {});
    refreshList().catch(() => {});
  });

  // ---------------------------------------------------------------------------
  // Űrlap
  // ---------------------------------------------------------------------------
  const F = {
    partner: $('#f-partner'),
    surface: $('#f-surface'),
    campaign_name: $('#f-campaign'),
    campaign_spec: $('#f-spec'),
    spot_length_sec: $('#f-spot'),
    period_start: $('#f-start'),
    period_end: $('#f-end'),
    fixed_price: $('#f-fixed'),
    price_text: $('#f-price'),
    order_date: $('#f-date'),
  };
  const typeBoxes = DISPLAY_TYPES.map((t) => el('input', { type: 'checkbox', value: t, name: 'display_type' }));
  $('#display-type-boxes').append(...typeBoxes.map((b) => el('label', { class: 'check-pill' }, b, ` ${b.value}`)));

  function readForm() {
    const v = (k) => F[k].value.replace(/\s+/g, ' ').trim();
    const surface = v('surface');
    const kind = surfaceKind(surface);
    const start = v('period_start'), end = v('period_end');
    return {
      partner: v('partner'),
      surface,
      display_types: kind === 'display' ? typeBoxes.filter((b) => b.checked).map((b) => b.value) : [],
      campaign_name: v('campaign_name'),
      campaign_spec: v('campaign_spec'),
      spot_length_sec: v('spot_length_sec') ? Number(v('spot_length_sec')) : null,
      period_start: start,
      period_end: end,
      period_weeks: weeksOf(start, end),
      fixed_price: (kind === 'display' || kind === 'auto') && v('fixed_price') !== '' ? Number(v('fixed_price')) : null,
      price_text: v('price_text'),
      order_date: v('order_date'),
    };
  }

  function fillForm(o) {
    F.partner.value = o.partner || '';
    F.surface.value = o.surface || '';
    const types = Array.isArray(o.display_types) ? o.display_types : [];
    typeBoxes.forEach((b) => { b.checked = types.includes(b.value); });
    F.campaign_name.value = o.campaign_name || '';
    F.campaign_spec.value = o.campaign_spec || '';
    F.spot_length_sec.value = o.spot_length_sec ?? '';
    renderStartOptions(o.period_start || '');
    F.period_start.value = o.period_start || '';
    renderEndOptions(o.period_end || '');
    F.period_end.value = o.period_end || '';
    F.fixed_price.value = o.fixed_price ?? '';
    F.price_text.value = o.price_text || '';
    F.order_date.value = o.order_date || '';
    // Mentett lapnál: ha a tárolt érték eltér a szabály szerint számolttól, kézi értéknek tekintjük
    const auto = autoFixed(readForm());
    state.fixedManual = o.fixed_price != null && auto.value !== o.fixed_price;
    state.priceManual = !!o.price_text && o.price_text !== autoPrice(readForm());
    clearErrors();
  }

  function resetForm() {
    state.current = null;
    fillForm({ order_date: todayISO() });
    state.priceManual = false;
    state.fixedManual = false;
    renderAll();
  }

  const COMPARE_KEYS = ['partner', 'surface', 'display_types', 'campaign_name', 'campaign_spec', 'spot_length_sec',
    'period_start', 'period_end', 'fixed_price', 'price_text', 'order_date'];
  const cmpVal = (v) => (Array.isArray(v) ? v.join(',') : String(v ?? ''));

  function isDirty() {
    const f = readForm();
    if (!state.current) {
      return !!(f.partner || f.surface || f.campaign_name || f.campaign_spec || f.spot_length_sec ||
        f.period_start || f.period_end || f.fixed_price != null);
    }
    return COMPARE_KEYS.some((k) => cmpVal(f[k]) !== cmpVal(state.current[k]));
  }

  window.addEventListener('beforeunload', (e) => {
    if (!$('#app').hidden && isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  // --- Időszak: csütörtöki kezdés, szerdai befejezés --------------------------
  const DOW_NAME = ['', 'hétfő', 'kedd', 'szerda', 'csütörtök', 'péntek', 'szombat', 'vasárnap'];
  function nearestThursday(iso) { // az adott napon vagy utána következő csütörtök
    return addDays(iso, (4 - isoDow(iso) + 7) % 7);
  }
  function renderStartOptions(keep) {
    const first = addDays(nearestThursday(todayISO()), -7 * 12);
    const opts = [el('option', { value: '', text: 'Válassz csütörtököt…' })];
    const values = [];
    for (let i = 0; i <= 12 + 104; i++) values.push(addDays(first, 7 * i));
    if (keep && isISODate(keep) && !values.includes(keep)) values.push(keep);
    values.sort().forEach((d) => opts.push(el('option', { value: d, text: `${fmtDate(d)}. ${DOW_NAME[isoDow(d)]}` })));
    F.period_start.replaceChildren(...opts);
  }
  function renderEndOptions(keep) {
    const start = F.period_start.value;
    if (!isISODate(start)) {
      F.period_end.replaceChildren(el('option', { value: '', text: 'Előbb a kezdőnapot válaszd' }));
      F.period_end.disabled = true;
      return;
    }
    F.period_end.disabled = false;
    const opts = [el('option', { value: '', text: 'Válassz szerdát…' })];
    const values = [];
    for (let w = 1; w <= 104; w++) values.push(addDays(start, 7 * w - 1));
    if (keep && isISODate(keep) && !values.includes(keep)) values.push(keep);
    values.sort().forEach((d) => {
      const w = weeksOf(start, d);
      opts.push(el('option', { value: d, text: `${fmtDate(d)}. ` + (w ? `(${w} hét)` : DOW_NAME[isoDow(d)]) }));
    });
    F.period_end.replaceChildren(...opts);
    F.period_end.value = keep && values.includes(keep) ? keep : '';
  }
  function onStartChange() {
    // Ha volt már befejezés, a kampány hossza (hetek) megmarad az új kezdőnaptól.
    const prev = state.lastPeriod || {};
    const start = F.period_start.value;
    let keep = '';
    const prevWeeks = weeksOf(prev.start || '', prev.end || '');
    if (isISODate(start) && prevWeeks) keep = addDays(start, 7 * prevWeeks - 1);
    renderEndOptions(keep);
  }
  function updatePeriod() {
    const s = F.period_start.value, e = F.period_end.value;
    state.lastPeriod = { start: s, end: e };
    const out = $('#f-weeks');
    const hint = $('#period-hint');
    const w = weeksOf(s, e);
    out.textContent = w ? `${w} hét` : '–';
    if (isISODate(s) && isoDow(s) !== 4) hint.textContent = `A kezdőnap (${fmtDate(s)}.) nem csütörtök – válassz csütörtököt.`;
    else if (isISODate(e) && isoDow(e) !== 3) hint.textContent = `A befejezés (${fmtDate(e)}.) nem szerda – válassz szerdát.`;
    else if (w) hint.textContent = `${fmtDate(s)}. csütörtök – ${fmtDate(e)}. szerda: ${w * 7} nap, ${w} hét.`;
    else hint.textContent = 'A kampány csütörtökön indul és szerdán ér véget; a hetek számát automatikusan számolom.';
  }

  // --- Árazás -----------------------------------------------------------------
  function termFor(year) {
    const terms = (state.info && Array.isArray(state.info.terms)) ? state.info.terms : [];
    return terms.find((t) => Number(t.year) === Number(year)) || null;
  }
  function pricingYear(f) {
    const iso = isISODate(f.period_start) ? f.period_start : (isISODate(f.order_date) ? f.order_date : todayISO());
    return Number(iso.slice(0, 4));
  }
  // Onscreen: a keretszerződés díja (Ft / kontaktus / mp) × szpothossz
  function onscreenRule(f) {
    const t = termFor(pricingYear(f));
    if (!t) return null;
    const rate = Number(t.rate);
    const base = `${fmtDec(rate)} Ft / kontaktus / mp`;
    const src = t.source || 'keretszerződés';
    if (f.spot_length_sec) {
      return `${fmtDec(rate * f.spot_length_sec)} Ft / kontaktus (${base} × ${f.spot_length_sec} mp), ` +
        `a mozi által riportált nézőszám alapján – ${src}`;
    }
    return `${base} × szpothossz (mp), a mozi által riportált nézőszám alapján – ${src}`;
  }
  // Fix ár az árlistából: Display típusonként, Autókihelyezés egy tételként; hetente vagy kampányonként
  function autoFixed(f) {
    const kind = surfaceKind(f.surface);
    const keys = kind === 'display' ? f.display_types.map((t) => PRICE_KEY[t]) : (kind === 'auto' ? ['auto'] : []);
    const res = { value: null, missing: [], parts: [], needWeeks: false };
    if (!keys.length) return res;
    const items = (state.info && Array.isArray(state.info.prices)) ? state.info.prices : [];
    let sum = 0;
    for (const k of keys) {
      const it = items.find((i) => i.key === k);
      const label = it ? it.label.replace(/^Display – /, '') : k;
      if (!it || it.price == null) { res.missing.push(label); continue; }
      if (it.unit === 'week') {
        if (!f.period_weeks) { res.needWeeks = true; continue; }
        sum += Number(it.price) * f.period_weeks;
        res.parts.push(`${label} ${fmtInt(it.price)} Ft/hét × ${f.period_weeks} hét`);
      } else {
        sum += Number(it.price);
        res.parts.push(`${label} ${fmtInt(it.price)} Ft/kampány`);
      }
    }
    if (!res.missing.length && !res.needWeeks) res.value = sum;
    return res;
  }
  function autoPrice(f) {
    const kind = surfaceKind(f.surface);
    if (kind === 'onscreen') return onscreenRule(f) || CFG.defaultPrice;
    if (kind === 'display' || kind === 'auto') return f.fixed_price != null ? `${fmtInt(f.fixed_price)} Ft (fix ár)` : '';
    return CFG.defaultPrice;
  }

  function updatePricing() {
    const f0 = readForm();
    const kind = surfaceKind(f0.surface);
    const fixedOn = kind === 'display' || kind === 'auto';
    $('#fixed-field').hidden = !fixedOn;
    $('#display-types').hidden = kind !== 'display';
    $('#spot-req').hidden = kind !== 'onscreen';
    $('#spot-hint').textContent = kind === 'onscreen'
      ? 'Onscreen esetén kötelező: ebből számolódik a díj.'
      : 'Csak szpotnál. Üresen hagyva „–” kerül a lapra.';

    // Fix ár
    const fh = $('#fixed-hint');
    fh.replaceChildren();
    if (fixedOn) {
      const a = autoFixed(f0);
      if (!state.fixedManual && a.value != null) F.fixed_price.value = a.value;
      if (state.fixedManual && a.value != null && Number(F.fixed_price.value) !== a.value) {
        fh.append(`Kézzel megadva. Az árlista szerint: ${fmtInt(a.value)} Ft. `,
          el('button', { type: 'button', class: 'link-btn', text: 'Vissza az árlistára', onclick: () => {
            state.fixedManual = false; onFormChange();
          } }));
      } else if (a.value != null) {
        fh.textContent = `Árlista szerint: ${a.parts.join(' + ')} = ${fmtInt(a.value)} Ft. Felülírható.`;
      } else if (kind === 'display' && !f0.display_types.length) {
        fh.textContent = 'Jelöld be a Display típusát (TV, LED, Projektor).';
      } else if (a.missing.length) {
        fh.textContent = `Az árlistában nincs megadva: ${a.missing.join(', ')}. Írd be kézzel, vagy töltsd ki a „Fix árak…” listát.`;
      } else if (a.needWeeks) {
        fh.textContent = 'Az ár hetente számolódik: előbb add meg az időszakot.';
      }
    }

    // Nettónettó ár szövege
    const f = readForm();
    const auto = autoPrice(f);
    if (!state.priceManual) F.price_text.value = auto;
    // automatikusan kitöltött mezőről a korábbi hibajelzés lekerül
    if (F.fixed_price.value !== '') F.fixed_price.removeAttribute('aria-invalid');
    if (F.price_text.value.trim()) F.price_text.removeAttribute('aria-invalid');
    const ph = $('#price-hint');
    ph.replaceChildren();
    if (state.priceManual && F.price_text.value.replace(/\s+/g, ' ').trim() !== auto) {
      ph.append('Kézzel módosítva. ', el('button', { type: 'button', class: 'link-btn', text: 'Vissza a szabály szerintire',
        onclick: () => { state.priceManual = false; onFormChange(); } }));
    } else if (kind === 'onscreen') {
      const t = termFor(pricingYear(f));
      if (t) {
        let msg = `Keretszerződés szerinti díj (${t.source || 'keretszerződés'}${t.note ? '; ' + t.note : ''}), az Etelka adataiból. Felülírható.`;
        const endT = isISODate(f.period_end) ? termFor(Number(f.period_end.slice(0, 4))) : null;
        if (endT && Number(endT.rate) !== Number(t.rate)) {
          msg += ` Figyelem: a kampány átnyúlik ${endT.year}-be, ahol a díj ${fmtDec(endT.rate)} Ft / kontaktus / mp.`;
        }
        ph.textContent = msg;
      } else {
        ph.textContent = `A(z) ${pricingYear(f)}. évre nincs Onscreen díj az Etelka keretszerződés-adatai között; írd be kézzel.`;
      }
    } else if (fixedOn) {
      ph.textContent = 'A fix árból készül; felülírható.';
    } else if (f.surface) {
      ph.textContent = 'Egyéb felület: add meg az árat.';
    }
  }

  function updateCampaignHint() {
    const f = readForm();
    const h = $('#campaign-hint');
    h.textContent = f.partner && f.campaign_name
      ? `A lapon: „${campaignLabel(f)}”.`
      : 'A lapra a partner nevével együtt kerül (pl. „ERSTE zsebpénz”).';
  }

  // Minden mezőváltozás ide fut be: időszak, árazás, előnézet.
  function onFormChange() {
    updatePeriod();
    updatePricing();
    updateCampaignHint();
    renderChips();
    renderPreview();
    renderDownloads();
  }

  Object.values(F).forEach((input) => {
    const evt = input.tagName === 'SELECT' ? 'change' : 'input';
    input.addEventListener(evt, () => {
      input.removeAttribute('aria-invalid');
      $('#form-error').textContent = '';
      if (input === F.price_text) state.priceManual = true;
      if (input === F.fixed_price) { state.fixedManual = F.fixed_price.value !== ''; if (!state.fixedManual) state.priceManual = false; }
      if (input === F.period_start) onStartChange();
      onFormChange();
    });
  });
  typeBoxes.forEach((b) => b.addEventListener('change', () => {
    $('#display-types').removeAttribute('aria-invalid');
    $('#form-error').textContent = '';
    onFormChange();
  }));

  function clearErrors() {
    $('#form-error').textContent = '';
    Object.values(F).forEach((i) => i.removeAttribute('aria-invalid'));
    $('#display-types').removeAttribute('aria-invalid');
  }

  function validate(f) {
    const errors = [];
    const bad = (key, msg) => { F[key].setAttribute('aria-invalid', 'true'); errors.push(msg); };
    const kind = surfaceKind(f.surface);
    if (!f.partner) bad('partner', 'Add meg a partnert (hirdetőt).');
    if (!f.surface) bad('surface', 'Add meg a felületet/típust.');
    if (kind === 'display' && !f.display_types.length) {
      $('#display-types').setAttribute('aria-invalid', 'true');
      errors.push('Display esetén jelölj be legalább egy típust: TV, LED vagy Projektor.');
    }
    if (!f.campaign_name) bad('campaign_name', 'Add meg a kampány nevét.');
    if (f.spot_length_sec != null && !(Number.isInteger(f.spot_length_sec) && f.spot_length_sec >= 1 && f.spot_length_sec <= 600))
      bad('spot_length_sec', 'A szpot hossza 1 és 600 mp közötti egész szám lehet.');
    else if (kind === 'onscreen' && f.spot_length_sec == null) bad('spot_length_sec', 'Onscreen esetén add meg a szpot hosszát.');
    if (!isISODate(f.period_start)) bad('period_start', 'Válaszd ki a kampány kezdetét (csütörtök).');
    else if (isoDow(f.period_start) !== 4) bad('period_start', 'A kampány csak csütörtökön indulhat.');
    if (!isISODate(f.period_end)) bad('period_end', 'Válaszd ki a kampány végét (szerda).');
    else if (isoDow(f.period_end) !== 3) bad('period_end', 'A kampány csak szerdán érhet véget.');
    else if (isISODate(f.period_start) && f.period_end < f.period_start)
      bad('period_end', 'A hirdetési időszak vége nem lehet korábbi a kezdeténél.');
    if ((kind === 'display' || kind === 'auto')) {
      if (f.fixed_price == null) bad('fixed_price', 'Add meg a fix árat (nettó Ft).');
      else if (!(Number.isInteger(f.fixed_price) && f.fixed_price >= 0)) bad('fixed_price', 'A fix ár nem negatív egész szám (Ft) lehet.');
    }
    if (!f.price_text) bad('price_text', 'Add meg a nettónettó árat.');
    if (!isISODate(f.order_date)) bad('order_date', 'Add meg a dátumot.');
    return errors;
  }

  // --- Fix árak párbeszédablak --------------------------------------------------
  $('#btn-prices').addEventListener('click', () => {
    const items = (state.info && state.info.prices) || [];
    const grid = $('#price-grid');
    grid.replaceChildren(
      el('span', { class: 'th', text: 'Tétel' }), el('span', { class: 'th', text: 'Nettó ár (Ft)' }), el('span', { class: 'th', text: 'Egység' }),
      ...items.flatMap((it) => [
        el('label', { for: `price-${it.key}`, text: it.label }),
        el('input', { id: `price-${it.key}`, type: 'number', min: '0', step: '1', inputmode: 'numeric', 'data-key': it.key,
          value: it.price ?? '', placeholder: 'nincs megadva' }),
        (() => {
          const sel = el('select', { 'data-unit': it.key, 'aria-label': `${it.label} egysége` },
            el('option', { value: 'week', text: 'hetente' }), el('option', { value: 'campaign', text: 'kampányonként' }));
          sel.value = it.unit || 'week';
          return sel;
        })(),
      ]));
    $('#prices-err').textContent = '';
    $('#prices-dialog').showModal();
  });
  $('#prices-form').addEventListener('submit', async (ev) => {
    if (!ev.submitter || ev.submitter.value !== 'ok') return; // Mégse
    ev.preventDefault();
    const items = $$('#price-grid input[data-key]').map((inp) => ({
      key: inp.dataset.key,
      price: inp.value.trim(),
      unit: $(`#price-grid select[data-unit="${inp.dataset.key}"]`).value,
    }));
    const badItem = items.find((i) => i.price !== '' && !/^\d+$/.test(i.price));
    if (badItem) { $('#prices-err').textContent = 'Az ár nem negatív egész szám (Ft) lehet.'; return; }
    $('#prices-save').disabled = true;
    try {
      const prices = await call('cm_set_prices', { p_items: items });
      state.info.prices = prices;
      $('#prices-dialog').close('ok');
      toast('Fix árak elmentve.', 'ok');
      onFormChange();
    } catch (e) {
      if (!(e instanceof AuthError)) $('#prices-err').textContent = e.message;
      else $('#prices-dialog').close();
    } finally {
      $('#prices-save').disabled = false;
    }
  });

  // --- Partnerek ----------------------------------------------------------------
  function partners() { return (state.info && Array.isArray(state.info.partners)) ? state.info.partners : []; }
  function renderPartnerOptions() {
    const list = partners();
    $('#partner-list').replaceChildren(...list.map((p) => el('option', { value: p.name })));
    $('#partner-hint').textContent = list.length ? `${list.length} mentett partner a legördülő listában.` : 'Még nincs mentett partner.';
  }
  // Ismert partnernél a nyilvántartott írásmódot használjuk (pl. „erste” → „ERSTE”).
  F.partner.addEventListener('change', () => {
    const v = F.partner.value.trim().toLowerCase();
    const hit = partners().find((p) => p.name.toLowerCase() === v);
    if (hit && hit.name !== F.partner.value) { F.partner.value = hit.name; onFormChange(); }
  });
  function renderPartnerManage() {
    const ul = $('#partner-manage');
    const list = partners();
    ul.replaceChildren(...list.map((p) => el('li', null,
      el('span', { class: 'pname', text: p.name }),
      el('span', { class: 'muted', text: p.use_count ? `${p.use_count}× használva` : 'még nem használt' }),
      el('button', { type: 'button', class: 'btn btn-sm btn-danger-ghost', text: 'Törlés', onclick: async () => {
        try {
          state.info.partners = await call('cm_partner_delete', { p_name: p.name });
          renderPartnerOptions();
          renderPartnerManage();
        } catch (e) { if (!(e instanceof AuthError)) toast(e.message, 'error'); }
      } }))));
    if (!list.length) ul.append(el('li', { class: 'muted', text: 'A lista üres.' }));
  }
  $('#btn-partners').addEventListener('click', () => {
    renderPartnerManage();
    $('#partners-dialog').showModal();
  });

  // ---------------------------------------------------------------------------
  // Mentés
  // ---------------------------------------------------------------------------
  function confirmDialog(title, text, okLabel) {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#confirm-ok').textContent = okLabel;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => {
      dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    });
  }

  $('#order-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (state.busy) return;
    clearErrors();
    const f = readForm();
    const errors = validate(f);
    if (errors.length) {
      $('#form-error').textContent = errors[0];
      const firstBad = Object.values(F).find((i) => i.getAttribute('aria-invalid') === 'true');
      if (firstBad) firstBad.focus();
      else if ($('#display-types').getAttribute('aria-invalid') === 'true') typeBoxes[0].focus();
      return;
    }
    const payload = f;

    if (!state.current) {
      const expected = state.info ? state.info.next_code : '';
      const ok = await confirmDialog(
        'Mentés és azonosító kiosztása',
        `A mentéssel a(z) ${expected} azonosító véglegesen kiosztásra kerül (ha közben valaki más is ment, a következő szabad számot kapod). ` +
        'Mentett megrendelés nem törölhető, csak sztornózható.',
        'Mentés');
      if (!ok) return;
      setBusy(true);
      try {
        const saved = await call('cm_create', { p_data: payload });
        state.current = saved;
        fillForm(saved);
        const note = expected && saved.order_code !== expected
          ? ` (közben más is mentett, ezért ezt a számot kaptad)` : '';
        toast(`Mentve: ${saved.order_code}${note}`, 'ok');
        await Promise.all([refreshInfo(), refreshList()]);
      } catch (e) {
        if (!(e instanceof AuthError)) $('#form-error').textContent = e.message;
      } finally {
        setBusy(false);
        renderAll();
      }
    } else {
      setBusy(true);
      try {
        const saved = await call('cm_update', { p_order_no: state.current.order_no, p_data: payload });
        state.current = saved;
        fillForm(saved);
        toast(`Módosítás mentve: ${saved.order_code}`, 'ok');
        await refreshList();
      } catch (e) {
        if (!(e instanceof AuthError)) $('#form-error').textContent = e.message;
      } finally {
        setBusy(false);
        renderAll();
      }
    }
  });

  $('#btn-new').addEventListener('click', () => {
    if (isDirty() && !confirm('Van nem mentett módosítás. Elveted?')) return;
    resetForm();
    refreshInfo().catch(() => {});
    F.partner.focus();
  });

  // Sztornó / visszaállítás
  $('#btn-cancel-order').addEventListener('click', () => {
    if (!state.current) return;
    const dlg = $('#cancel-dialog');
    $('#cancel-code').textContent = state.current.order_code;
    $('#cancel-reason').value = '';
    dlg.returnValue = '';
    dlg.showModal();
    dlg.addEventListener('close', async () => {
      if (dlg.returnValue !== 'ok') return;
      await setCancelled(true, $('#cancel-reason').value.trim());
    }, { once: true });
  });
  $('#btn-restore-order').addEventListener('click', async () => {
    if (!state.current) return;
    const ok = await confirmDialog('Visszaállítás', `A(z) ${state.current.order_code} megrendelés újra aktív lesz.`, 'Visszaállítás');
    if (ok) await setCancelled(false, null);
  });

  async function setCancelled(cancelled, reason) {
    setBusy(true);
    try {
      const saved = await call('cm_set_cancelled', {
        p_order_no: state.current.order_no, p_cancelled: cancelled,
        p_reason: reason || null, p_user_name: null,
      });
      state.current = saved;
      fillForm(saved);
      toast(cancelled ? `Sztornózva: ${saved.order_code}` : `Visszaállítva: ${saved.order_code}`, 'ok');
      await refreshList();
    } catch (e) {
      if (!(e instanceof AuthError)) toast(e.message, 'error');
    } finally {
      setBusy(false);
      renderAll();
    }
  }

  // Kezdő sorszám
  $('#btn-setup').addEventListener('click', async () => {
    const raw = $('#setup-last').value.trim();
    const n = Number(raw);
    if (raw === '' || !Number.isInteger(n) || n < 0 || n > 99999) {
      toast('Adj meg egy 0 és 99999 közötti egész számot.', 'error');
      return;
    }
    const last = 'CINE' + String(n).padStart(3, '0');
    const next = 'CINE' + String(n + 1).padStart(3, '0');
    const ok = await confirmDialog('Kezdő sorszám beállítása',
      n === 0 ? 'A számozás CINE001-től indul.' : `Az utolsó kézzel kiadott azonosító: ${last}. Az első mentett lap ${next} lesz.`,
      'Beállítás');
    if (!ok) return;
    try {
      state.info = Object.assign({}, state.info, await call('cm_set_last_issued', { p_last: n }));
      $('#setup-last').value = '';
      toast(`Kész. A következő azonosító: ${state.info.next_code}`, 'ok');
      renderAll();
    } catch (e) {
      if (!(e instanceof AuthError)) toast(e.message, 'error');
      refreshInfo().catch(() => {});
    }
  });

  // ---------------------------------------------------------------------------
  // Megjelenítés: űrlap állapota
  // ---------------------------------------------------------------------------
  function renderAll() {
    renderIdBox();
    renderSetup();
    renderMode();
    onFormChange();
  }

  function renderIdBox() {
    const box = $('#id-box');
    const c = state.current;
    box.classList.toggle('is-saved', !!c && c.status === 'active');
    box.classList.toggle('is-cancelled', !!c && c.status === 'cancelled');
    if (c) {
      $('#id-label').textContent = c.status === 'cancelled' ? 'Sztornózott megrendelés' : 'Mentett megrendelés';
      $('#id-code').textContent = c.order_code;
      let note = `Mentve: ${fmtDateTime(c.created_at)}`;
      if (c.updated_at && c.created_at && new Date(c.updated_at) - new Date(c.created_at) > 2000) {
        note += ` · Módosítva: ${fmtDateTime(c.updated_at)}`;
      }
      $('#id-note').textContent = note;
    } else {
      $('#id-label').textContent = 'Következő szabad azonosító';
      $('#id-code').textContent = state.info ? state.info.next_code : '—';
      $('#id-note').textContent = 'Mentéskor véglegesül, addig nincs lefoglalva.';
    }
  }

  function renderSetup() {
    const show = !state.current && state.info && state.info.can_set_start;
    $('#setup-box').hidden = !show;
    if (show) $('#setup-first').textContent = state.info.next_code;
  }

  function renderMode() {
    const c = state.current;
    const cancelled = !!c && c.status === 'cancelled';
    $('#fields').disabled = cancelled;
    $$('.chip').forEach((b) => { b.disabled = cancelled; });
    F.period_end.disabled = cancelled || !isISODate(F.period_start.value);
    $('#btn-save').hidden = cancelled;
    $('#btn-save').textContent = c ? 'Módosítások mentése' : 'Mentés és azonosító kiosztása';
    $('#btn-cancel-order').hidden = !c || cancelled;
    $('#btn-restore-order').hidden = !cancelled;
    $('#tab-form').firstChild.textContent = c ? `${c.order_code} megnyitva` : 'Új megrendelés';
    const banner = $('#cancel-banner');
    banner.hidden = !cancelled;
    if (cancelled) {
      banner.textContent = `Sztornózva ${fmtDateTime(c.cancelled_at)}` +
        (c.cancel_reason ? ` – ${c.cancel_reason}` : '') + '. A sztornózott lap nem szerkeszthető.';
    }
  }

  function renderChips() {
    const wrap = $('#surface-chips');
    const val = F.surface.value.trim().toLowerCase();
    if (!wrap.childElementCount) {
      CFG.surfaces.forEach((s) => wrap.append(el('button', {
        type: 'button', class: 'chip', text: s, 'data-value': s,
        onclick: () => {
          F.surface.value = s;
          F.surface.removeAttribute('aria-invalid');
          $('#form-error').textContent = '';
          onFormChange();
        },
      })));
    }
    $$('.chip', wrap).forEach((b) => b.classList.toggle('is-on', b.dataset.value.toLowerCase() === val));
  }

  function renderSurfaceOptions() {
    const set = new Map();
    [...CFG.surfaces, ...state.orders.map((o) => o.surface)].forEach((s) => {
      if (s && !set.has(s.toLowerCase())) set.set(s.toLowerCase(), s);
    });
    $('#surface-list').replaceChildren(...[...set.values()].map((s) => el('option', { value: s })));
  }

  function renderDownloads() {
    const c = state.current;
    const dirty = isDirty();
    const ok = !!c && !dirty;
    $('#btn-docx').disabled = !ok;
    $('#btn-print').disabled = !ok;
    $('#dl-hint').textContent = !c ? 'Letöltés mentés után' : (dirty ? 'Mentsd a módosításokat a letöltés előtt' : '');
  }

  // ---------------------------------------------------------------------------
  // A4 lap (előnézet és nyomtatás)
  // ---------------------------------------------------------------------------
  function renderSheet(o, opts) {
    const draft = !!(opts && opts.draft);
    const val = (text, ph) => (text ? text : (draft ? el('span', { class: 'ph', text: ph }) : ''));
    const s = CFG.seller, b = CFG.buyer;
    const party = (p) => el('div', { class: 'party' },
      el('p', { class: 'role', text: p.role }),
      el('p', { text: p.name }),
      el('p', { text: `Cím: ${p.address}` }),
      el('p', { text: `Adószám: ${p.taxNo}` }));

    const code = o.order_code || '';
    const codeNode = draft ? el('span', { class: 'ph' }, el('b', { text: code || 'CINE…' })) : el('b', { text: code });

    const rows = [
      ['Felület/típus:', val(surfaceLabel(o), PLACEHOLDERS.surface)],
      ['Kampány neve:', val(campaignLabel(o), PLACEHOLDERS.campaign_name)],
      ['Kampány specifikáció:', o.campaign_spec ? o.campaign_spec : (draft ? el('span', { class: 'ph', text: PLACEHOLDERS.campaign_spec }) : '–')],
      ['Szpot esetén hossz:', o.spot_length_sec ? spotText(o) : (draft ? el('span', { class: 'ph', text: PLACEHOLDERS.spot }) : '–')],
      ['Hirdetési időszak:', val(periodText(o), PLACEHOLDERS.period)],
      ['Nettónettó ár:', o.price_text || ''],
    ];

    const sheet = el('div', { class: 'sheet' },
      el('div', { class: 'bar bar-top' }),
      el('img', { class: 'logo', src: 'assets/cinemore-logo.png', alt: 'CINEMORE by AD MAX' }),
      el('h1', { text: 'MEGRENDELŐ LAP' }),
      el('p', { class: 'order-id' }, 'Megrendelés azonosító: ', codeNode),
      el('div', { class: 'parties' }, party(s), party(b)),
      el('table', null, el('tbody', null, rows.map(([k, v]) => el('tr', null, el('td', { text: k }), el('td', null, v))))),
      el('p', { class: 'date-line', text: `Dátum: ${fmtDate(o.order_date)}` }),
      el('p', { class: 'vat-note', text: 'A fenti árak az ÁFA-t nem tartalmazzák!' }),
      el('div', { class: 'signs' },
        el('div', { class: 'sign' }, s.role, el('br'), s.signName),
        el('div', { class: 'sign' }, b.role, el('br'), b.signName)),
      el('div', { class: 'bar bar-bottom' }));

    if (o.status === 'cancelled') {
      sheet.append(el('div', { class: 'stamp' }, 'SZTORNÓ', o.cancel_reason ? el('small', { text: o.cancel_reason }) : null));
    }
    return sheet;
  }

  function previewData() {
    const f = readForm();
    const c = state.current;
    return Object.assign({}, f, {
      order_code: c ? c.order_code : (state.info ? state.info.next_code : ''),
      status: c ? c.status : 'active',
      cancel_reason: c ? c.cancel_reason : null,
    });
  }

  function renderPreview() {
    const wrap = $('#sheet-scale');
    if (!wrap) return;
    const draft = !state.current;
    wrap.replaceChildren(renderSheet(previewData(), { draft }));
    fitPreview();
  }

  const MM = 96 / 25.4;
  function fitPreview() {
    const scroller = $('#preview-scroller');
    const wrap = $('#sheet-scale');
    const sheet = wrap.firstElementChild;
    if (!sheet) return;
    const cs = getComputedStyle(scroller);
    const avail = scroller.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const w = 210 * MM, h = 297 * MM;
    const scale = Math.max(0.3, Math.min(1, avail / w));
    sheet.style.transform = `scale(${scale})`;
    sheet.style.transformOrigin = 'top left';
    wrap.style.width = `${w * scale}px`;
    wrap.style.height = `${h * scale}px`;
    wrap.style.margin = '0 auto';
  }
  new ResizeObserver(() => fitPreview()).observe($('#preview-scroller'));

  // ---------------------------------------------------------------------------
  // Word (.docx) – az eredeti sablon kitöltése
  // ---------------------------------------------------------------------------
  function xmlEscape(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]))
      // XML 1.0-ban tiltott vezérlőkarakterek eltávolítása
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }

  let templateBuf = null;
  async function buildDocx(o) {
    if (!window.JSZip) throw new Error('A Word-exportáló még töltődik, próbáld újra egy pillanat múlva.');
    if (!templateBuf) {
      const res = await fetch('assets/megrendelo-sablon.docx', { cache: 'no-cache' });
      if (!res.ok) throw new Error('Nem sikerült betölteni a Word-sablont.');
      templateBuf = await res.arrayBuffer();
    }
    const zip = await window.JSZip.loadAsync(templateBuf);
    let xml = await zip.file('word/document.xml').async('string');
    const map = {
      ORDER_CODE: o.status === 'cancelled' ? `${o.order_code} – SZTORNÓZVA` : o.order_code,
      SURFACE: surfaceLabel(o),
      CAMPAIGN_NAME: campaignLabel(o),
      CAMPAIGN_SPEC: o.campaign_spec || '–',
      SPOT: spotText(o),
      PERIOD: periodText(o),
      PRICE: o.price_text,
      ORDER_DATE: fmtDate(o.order_date),
    };
    xml = xml.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in map ? xmlEscape(map[k] ?? '') : m));
    zip.file('word/document.xml', xml);
    return zip.generateAsync({
      type: 'blob',
      compression: 'DEFLATE',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
  }

  async function downloadDocx(o) {
    try {
      const blob = await buildDocx(o);
      const a = el('a', { href: URL.createObjectURL(blob), download: `${o.order_code.toLowerCase()}_megrendelo.docx` });
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (e) {
      toast(e.message || 'A Word-fájl elkészítése nem sikerült.', 'error');
    }
  }

  function printOrder(o) {
    const root = $('#print-root');
    root.replaceChildren(renderSheet(o, { draft: false }));
    const prevTitle = document.title;
    document.title = `${o.order_code.toLowerCase()}_megrendelo`;
    const img = $('img', root);
    const go = () => {
      window.addEventListener('afterprint', () => { document.title = prevTitle; root.replaceChildren(); }, { once: true });
      window.print();
    };
    if (img && !img.complete) img.addEventListener('load', go, { once: true }); else go();
  }

  $('#btn-docx').addEventListener('click', () => state.current && downloadDocx(state.current));
  $('#btn-print').addEventListener('click', () => state.current && printOrder(state.current));

  // ---------------------------------------------------------------------------
  // Lista
  // ---------------------------------------------------------------------------
  function filteredOrders() {
    const q = $('#list-search').value.trim().toLowerCase();
    const st = $('#list-status').value;
    return state.orders.filter((o) => {
      if (st !== 'all' && o.status !== st) return false;
      if (!q) return true;
      return [o.order_code, o.partner, campaignLabel(o), o.campaign_spec, surfaceLabel(o), o.price_text, periodText(o)]
        .some((v) => v && String(v).toLowerCase().includes(q));
    });
  }

  function renderList() {
    const rows = filteredOrders();
    const body = $('#orders-body');
    body.replaceChildren(...rows.map((o) => el('tr', {
      class: o.status === 'cancelled' ? 'is-cancelled' : null,
      title: 'Megnyitás',
      onclick: () => openOrder(o),
    },
      el('td', { class: 'code', text: o.order_code }),
      el('td', { text: o.partner || '' }),
      el('td', { text: o.campaign_name }),
      el('td', { text: surfaceLabel(o) }),
      el('td', { class: 'nowrap', text: periodText(o) }),
      el('td', { class: 'price-cell', text: o.fixed_price != null ? `${fmtInt(o.fixed_price)} Ft` : (surfaceKind(o.surface) === 'onscreen' ? 'keretszerződés' : ''), title: o.price_text }),
      el('td', { class: 'nowrap', text: fmtDate(o.order_date) }),
      el('td', null, el('span', {
        class: 'status ' + (o.status === 'cancelled' ? 'status-cancelled' : 'status-active'),
        text: o.status === 'cancelled' ? 'Sztornó' : 'Aktív',
      })),
      el('td', null, el('div', { class: 'row-actions' },
        el('button', { type: 'button', class: 'btn btn-sm', text: 'Word', title: 'Word (.docx) letöltése',
          onclick: (e) => { e.stopPropagation(); downloadDocx(o); } }),
        el('button', { type: 'button', class: 'btn btn-sm', text: 'Nyomtatás', title: 'Nyomtatás / PDF',
          onclick: (e) => { e.stopPropagation(); printOrder(o); } }))),
    )));
    $('#list-empty').hidden = rows.length > 0;
    $('#list-empty').textContent = state.orders.length ? 'Nincs a szűrésnek megfelelő megrendelés.' : 'Még nincs mentett megrendelés.';
    const active = state.orders.filter((o) => o.status === 'active').length;
    const cancelled = state.orders.length - active;
    $('#list-summary').textContent = `Összesen ${state.orders.length} · aktív ${active} · sztornózott ${cancelled}` +
      (state.info ? ` · következő szabad azonosító: ${state.info.next_code}` : '');
  }

  $('#list-search').addEventListener('input', renderList);
  $('#list-status').addEventListener('change', renderList);
  $('#btn-refresh').addEventListener('click', async () => {
    try { await Promise.all([refreshInfo(), refreshList()]); toast('Lista frissítve.'); }
    catch (e) { if (!(e instanceof AuthError)) toast(e.message, 'error'); }
  });

  function openOrder(o) {
    if (state.current && state.current.order_no === o.order_no && !isDirty()) { showView('form'); return; }
    if (isDirty() && !confirm('Az űrlapon nem mentett módosítás van. Elveted, és megnyitod ezt a megrendelést?')) return;
    state.current = o;
    fillForm(o);
    renderAll();
    showView('form');
    window.scrollTo({ top: 0 });
  }

  $('#btn-csv').addEventListener('click', () => {
    const cols = [
      ['Azonosító', (o) => o.order_code],
      ['Állapot', (o) => (o.status === 'cancelled' ? 'Sztornó' : 'Aktív')],
      ['Partner', (o) => o.partner || ''],
      ['Felület/típus', (o) => o.surface],
      ['Display-típus', (o) => (o.display_types || []).join(', ')],
      ['Kampány neve', (o) => o.campaign_name],
      ['Kampány neve a lapon', (o) => campaignLabel(o)],
      ['Kampány specifikáció', (o) => o.campaign_spec],
      ['Szpot hossz (mp)', (o) => o.spot_length_sec ?? ''],
      ['Időszak kezdete', (o) => fmtDate(o.period_start)],
      ['Időszak vége', (o) => fmtDate(o.period_end)],
      ['Hetek', (o) => o.period_weeks ?? ''],
      ['Fix ár (nettó Ft)', (o) => o.fixed_price ?? ''],
      ['Nettónettó ár', (o) => o.price_text],
      ['Dátum', (o) => fmtDate(o.order_date)],
      ['Mentve', (o) => fmtDateTime(o.created_at)],
      ['Utolsó módosítás', (o) => fmtDateTime(o.updated_at)],
      ['Sztornó indoka', (o) => o.cancel_reason || ''],
    ];
    const esc = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // táblázatkezelő-képletek semlegesítése
      return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [...state.orders].sort((a, b) => a.order_no - b.order_no);
    const csv = [cols.map((c) => c[0]), ...rows.map((o) => cols.map((c) => c[1](o)))]
      .map((r) => r.map(esc).join(';')).join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `cinemore_megrendelesek_${todayISO()}.csv` });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  // ---------------------------------------------------------------------------
  // Fülek
  // ---------------------------------------------------------------------------
  function showView(name) {
    $('#view-form').hidden = name !== 'form';
    $('#view-list').hidden = name !== 'list';
    $$('.tab').forEach((t) => {
      const on = t.dataset.view === name;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (name === 'form') fitPreview();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => showView(t.dataset.view)));

  boot();
})();
