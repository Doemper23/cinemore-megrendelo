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
  const LS_USER = 'cm.user';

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
    weeksManual: false,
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

  function periodText(o) {
    if (!o.period_start || !o.period_end) return '';
    let s = `${fmtDate(o.period_start)} - ${fmtDate(o.period_end)}`;
    if (o.period_weeks) s += ` (${o.period_weeks} hét)`;
    return s;
  }
  function spotText(o) {
    return o.spot_length_sec ? `${o.spot_length_sec} mp` : '–';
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
    renderPreview();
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
    surface: $('#f-surface'),
    campaign_name: $('#f-campaign'),
    campaign_spec: $('#f-spec'),
    spot_length_sec: $('#f-spot'),
    period_start: $('#f-start'),
    period_end: $('#f-end'),
    period_weeks: $('#f-weeks'),
    price_text: $('#f-price'),
    order_date: $('#f-date'),
  };
  const userInput = $('#f-user');
  userInput.value = localStorage.getItem(LS_USER) || '';
  userInput.addEventListener('change', () => localStorage.setItem(LS_USER, userInput.value.trim()));

  function readForm() {
    const v = (k) => F[k].value.replace(/\s+/g, ' ').trim();
    return {
      surface: v('surface'),
      campaign_name: v('campaign_name'),
      campaign_spec: v('campaign_spec'),
      spot_length_sec: v('spot_length_sec') ? Number(v('spot_length_sec')) : null,
      period_start: v('period_start'),
      period_end: v('period_end'),
      period_weeks: v('period_weeks') ? Number(v('period_weeks')) : null,
      price_text: v('price_text'),
      order_date: v('order_date'),
    };
  }

  function fillForm(o) {
    F.surface.value = o.surface || '';
    F.campaign_name.value = o.campaign_name || '';
    F.campaign_spec.value = o.campaign_spec || '';
    F.spot_length_sec.value = o.spot_length_sec ?? '';
    F.period_start.value = o.period_start || '';
    F.period_end.value = o.period_end || '';
    F.period_weeks.value = o.period_weeks ?? '';
    F.price_text.value = o.price_text || '';
    F.order_date.value = o.order_date || '';
    state.weeksManual = !!(o.period_weeks && o.period_start && o.period_end &&
      autoWeeks(o.period_start, o.period_end) !== o.period_weeks);
    clearErrors();
  }

  function resetForm() {
    state.current = null;
    fillForm({ price_text: CFG.defaultPrice, order_date: todayISO() });
    state.weeksManual = false;
    renderAll();
  }

  const COMPARE_KEYS = ['surface', 'campaign_name', 'campaign_spec', 'spot_length_sec', 'period_start',
    'period_end', 'period_weeks', 'price_text', 'order_date'];

  function isDirty() {
    const f = readForm();
    if (!state.current) {
      return !!(f.surface || f.campaign_name || f.campaign_spec || f.spot_length_sec ||
        f.period_start || f.period_end);
    }
    return COMPARE_KEYS.some((k) => String(f[k] ?? '') !== String(state.current[k] ?? ''));
  }

  window.addEventListener('beforeunload', (e) => {
    if (!$('#app').hidden && isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  function autoWeeks(start, end) {
    if (!isISODate(start) || !isISODate(end) || end < start) return null;
    return Math.ceil(daysBetween(start, end) / 7);
  }

  function updateWeeks() {
    const { period_start: s, period_end: e } = readForm();
    const hint = $('#period-hint');
    hint.replaceChildren();
    if (!isISODate(s) || !isISODate(e)) {
      hint.textContent = 'A hetek számát a dátumokból számolom (felfelé kerekítve); felülírható.';
      return;
    }
    if (e < s) {
      hint.textContent = 'A vége nem lehet korábbi a kezdeténél.';
      return;
    }
    const days = daysBetween(s, e);
    const auto = Math.ceil(days / 7);
    if (!state.weeksManual) F.period_weeks.value = auto;
    if (state.weeksManual && Number(F.period_weeks.value) !== auto) {
      hint.append(`${days} nap. A hetek számát kézzel adtad meg (számolt érték: ${auto}). `,
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Vissza az automatikusra', onclick: () => {
          state.weeksManual = false; updateWeeks(); renderPreview();
        } }));
    } else {
      hint.textContent = `${days} nap → ${auto} hét (automatikus, felülírható).` +
        (days % 7 ? ' Nem egész hét.' : '');
    }
  }

  Object.values(F).forEach((input) => {
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      $('#form-error').textContent = '';
      if (input === F.period_weeks) state.weeksManual = F.period_weeks.value !== '';
      if (input === F.period_start || input === F.period_end || input === F.period_weeks) updateWeeks();
      if (input === F.surface) renderChips();
      renderPreview();
      renderDownloads();
    });
  });

  function clearErrors() {
    $('#form-error').textContent = '';
    Object.values(F).forEach((i) => i.removeAttribute('aria-invalid'));
  }

  function validate(f) {
    const errors = [];
    const bad = (key, msg) => { F[key].setAttribute('aria-invalid', 'true'); errors.push(msg); };
    if (!f.surface) bad('surface', 'Add meg a felületet/típust.');
    if (!f.campaign_name) bad('campaign_name', 'Add meg a kampány nevét.');
    if (f.spot_length_sec != null && !(Number.isInteger(f.spot_length_sec) && f.spot_length_sec >= 1 && f.spot_length_sec <= 600))
      bad('spot_length_sec', 'A szpot hossza 1 és 600 mp közötti egész szám lehet.');
    if (!isISODate(f.period_start)) bad('period_start', 'Add meg a hirdetési időszak kezdetét.');
    if (!isISODate(f.period_end)) bad('period_end', 'Add meg a hirdetési időszak végét.');
    if (isISODate(f.period_start) && isISODate(f.period_end) && f.period_end < f.period_start)
      bad('period_end', 'A hirdetési időszak vége nem lehet korábbi a kezdeténél.');
    if (f.period_weeks != null && !(Number.isInteger(f.period_weeks) && f.period_weeks >= 1 && f.period_weeks <= 104))
      bad('period_weeks', 'A hetek száma 1 és 104 közötti egész szám lehet.');
    if (!f.price_text) bad('price_text', 'Add meg a nettónettó árat.');
    if (!isISODate(f.order_date)) bad('order_date', 'Add meg a dátumot.');
    return errors;
  }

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
      return;
    }
    const payload = Object.assign({}, f, { user_name: userInput.value.trim() || null });
    localStorage.setItem(LS_USER, userInput.value.trim());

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
        state.weeksManual = false;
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
    F.surface.focus();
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
        p_reason: reason || null, p_user_name: userInput.value.trim() || null,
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
      state.info = await call('cm_set_last_issued', { p_last: n });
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
    renderChips();
    updateWeeks();
    renderPreview();
    renderDownloads();
  }

  function renderIdBox() {
    const box = $('#id-box');
    const c = state.current;
    box.classList.toggle('is-saved', !!c && c.status === 'active');
    box.classList.toggle('is-cancelled', !!c && c.status === 'cancelled');
    if (c) {
      $('#id-label').textContent = c.status === 'cancelled' ? 'Sztornózott megrendelés' : 'Mentett megrendelés';
      $('#id-code').textContent = c.order_code;
      const who = c.created_by ? `, ${c.created_by}` : '';
      let note = `Mentve: ${fmtDateTime(c.created_at)}${who}`;
      if (c.updated_at && c.created_at && new Date(c.updated_at) - new Date(c.created_at) > 2000) {
        note += ` · Módosítva: ${fmtDateTime(c.updated_at)}${c.updated_by ? ', ' + c.updated_by : ''}`;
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
          renderChips(); renderPreview(); renderDownloads();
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
      ['Felület/típus:', val(o.surface, PLACEHOLDERS.surface)],
      ['Kampány neve:', val(o.campaign_name, PLACEHOLDERS.campaign_name)],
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
      SURFACE: o.surface,
      CAMPAIGN_NAME: o.campaign_name,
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
      return [o.order_code, o.campaign_name, o.campaign_spec, o.surface, o.created_by, o.updated_by, periodText(o)]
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
      el('td', { text: o.campaign_name }),
      el('td', { text: o.surface }),
      el('td', { class: 'nowrap', text: periodText(o) }),
      el('td', { class: 'nowrap', text: fmtDate(o.order_date) }),
      el('td', { text: o.created_by || '' }),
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
      ['Felület/típus', (o) => o.surface],
      ['Kampány neve', (o) => o.campaign_name],
      ['Kampány specifikáció', (o) => o.campaign_spec],
      ['Szpot hossz (mp)', (o) => o.spot_length_sec ?? ''],
      ['Időszak kezdete', (o) => fmtDate(o.period_start)],
      ['Időszak vége', (o) => fmtDate(o.period_end)],
      ['Hetek', (o) => o.period_weeks ?? ''],
      ['Nettónettó ár', (o) => o.price_text],
      ['Dátum', (o) => fmtDate(o.order_date)],
      ['Kitöltő', (o) => o.created_by || ''],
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
