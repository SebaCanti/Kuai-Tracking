// Kuai Tracking front end
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// V249 · Never jump scroll to top on button click / re-render (keep the same view)
function kuaiScrollPath(el) {
  if (!el || el === document.documentElement || el === document.body) return '__doc__';
  if (el.id) return '#' + CSS.escape(el.id);
  const bits = [];
  let n = el;
  for (let depth = 0; n && n.nodeType === 1 && depth < 12; depth++) {
    if (n.id) { bits.unshift('#' + CSS.escape(n.id)); break; }
    let bit = n.tagName.toLowerCase();
    const cls = [...(n.classList || [])].filter(c => c && !/^(on|open|drag|has-file|loaded|hit|sel|editing|flash|pinned|active|ok|bad)$/i.test(c)).slice(0, 2);
    for (const c of cls) bit += '.' + CSS.escape(c);
    const p = n.parentElement;
    if (p) {
      const kids = [...p.children];
      const idx = kids.indexOf(n);
      if (idx >= 0 && kids.length > 1) bit += `:nth-child(${idx + 1})`;
    }
    bits.unshift(bit);
    n = n.parentElement;
  }
  return bits.join('>');
}
function kuaiCaptureScroll() {
  const out = [];
  const seen = new Set();
  const add = el => {
    if (!el || seen.has(el)) return;
    if (!(el.scrollTop || el.scrollLeft)) return;
    seen.add(el);
    out.push({ path: kuaiScrollPath(el), top: el.scrollTop, left: el.scrollLeft });
  };
  try { document.querySelectorAll('*').forEach(add); } catch { /* ignore */ }
  add(document.scrollingElement);
  return out;
}
/** Restore only when a re-render reset scroll to ~0 (does not fight intentional scrollIntoView). */
function kuaiRestoreScroll(snap) {
  if (!snap?.length) return;
  const apply = () => {
    for (const s of snap) {
      let el = null;
      try { el = s.path === '__doc__' ? document.scrollingElement : document.querySelector(s.path); } catch { el = null; }
      if (!el) continue;
      if (s.top > 0 && el.scrollTop <= 1) el.scrollTop = s.top;
      if (s.left > 0 && el.scrollLeft <= 1) el.scrollLeft = s.left;
    }
  };
  apply();
  requestAnimationFrame(apply);
}
function withKuaiScroll(fn) {
  const snap = kuaiCaptureScroll();
  let result;
  try { result = fn(); }
  catch (err) { kuaiRestoreScroll(snap); throw err; }
  if (result && typeof result.then === 'function') return result.finally(() => kuaiRestoreScroll(snap));
  kuaiRestoreScroll(snap);
  return result;
}
function kuaiWrapRender(fn) {
  return function kuaiScrollWrapped(...args) {
    return withKuaiScroll(() => fn.apply(this, args));
  };
}
/** Capture before handlers; restore after if DOM re-render wiped scroll. */
function kuaiArmScrollGuard() {
  const snap = kuaiCaptureScroll();
  if (!snap.length) return;
  queueMicrotask(() => kuaiRestoreScroll(snap));
  requestAnimationFrame(() => kuaiRestoreScroll(snap));
}

const state = {
  containers: [], daily: [], lastSave: null,
  q: '', chip: 'all', species: null, sort: { key: '_ataeta', dir: 1 }, open: new Set(),
  pinC: new Set(), // V160 · Tracking rows pinned via left-edge click
  delReg: false,
  dDate: null, dSel: new Set(),
  cf: {}, df: {}, tf: {},
  qc: { map: {}, scannedAt: 0 },
  thermo: { byKey: {}, jobs: {}, poll: null, dialogBusy: false, queue: [] },
  edit: (() => { try { return localStorage.getItem('kt-edit') === 'on'; } catch { return false; } })(),
  // V128 · Season switcher (live 2026-2027 vs historical 2025-2026)
  season: '2026-2027',
  seasonData: null,       // { containers, volumes, boxesPerFcl, … } for 2025-2026
  liveBackup: null,       // snapshot of live containers/daily when leaving 2026-2027
  volSpecies: 'Cherries', // Volumes panel species tab
  volTransport: 'ALL',    // ALL | M | A
  railVessel: '',         // V317 · expanded vessel name in Sold % by vessel
  railVesselSp: '',       // V317 · expanded species under that vessel
  railVesselQ: '',        // V318 · vessel name search
};

// Spanish status words typed by hand become English
const STATUS_EN = [[/^VENDID[OA]S?$/, 'SOLD'], [/^EN PROCESO$/, 'IN PROCESS'], [/^EN TRANSITO$/, 'IN TRANSIT'], [/^ARRIBAD[OA]$|^LLEGO$/, 'ARRIVED'], [/^APERTURA$/, 'OPENING'], [/^SEGUIMIENTO$/, 'SELLING']];
const enStatus = v => { const u = String(v || '').trim().toUpperCase(); const f = u.normalize('NFD').replace(/[̀-ͯ]/g, ''); for (const [re, en] of STATUS_EN) if (re.test(f)) return en; return u; };
// Daily Sales statuses: OPENING, SELLING (was FOLLOW-UP), SOLD OUT.
const dailyStatus = v => { const e = enStatus(v); const f = e.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (/^OPENING(\s+TODAY)?$/.test(f)) return 'OPENING';
  if (/^(FOLLOW-?UP|FOLLOWING UP|SEGUIMIENTO|EN PROCESO DE VENTA|SELLING)$/.test(f)) return 'FOLLOWING UP';
  if (/^(SOLD|SOLD-? ?OUT|AGOTAD[OA]S?|VENDID[OA]S?)$/.test(f)) return 'SOLD OUT';
  return e; };

function setEdit(on) {
  state.edit = on;
  try { localStorage.setItem('kt-edit', on ? 'on' : 'off'); } catch { }
  document.body.classList.toggle('locked', !on);
  const sw = $('#editSwitch'); sw.setAttribute('aria-checked', on); sw.querySelector('.lbl').textContent = on ? 'ON' : 'OFF';
  renderDaily();
}

// ---------- helpers ----------
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const isISO = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const fmt = v => isISO(v) ? `${v.slice(8)}-${v.slice(5, 7)}-${v.slice(0, 4)}` : (v ?? '');
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00') - new Date(a + 'T00:00')) / 86400000);
const vkey = s => String(s || '').toUpperCase().replace(/^[MA](?=\d)/, '').replace(/^0+(?=\d)/, '').trim();
const num = v => { const n = parseFloat(String(v).replace(',', '.')); return isNaN(n) ? null : n; };
// pallets sold: at opening (Sales Start day) and per day after it; a container has 20 pallets unless Pallets says otherwise
const palletsOf = c => num(c.pallets) || 20;
const openPct = (c, pctOnly = false) => {
  const o = num(c.openingSold); if (o === null) return '';
  const pct = `${Math.round(o / palletsOf(c) * 100)}%`;
  return pctOnly ? pct : `${pct} · ${o} pallet${o === 1 ? '' : 's'}`;
};
const soldCum = c => {
  const out = []; let cum = 0;
  if (num(c.openingSold) !== null && /^\d{4}-\d{2}-\d{2}$/.test(c.salesStart || '')) { cum += num(c.openingSold); out.push([c.salesStart, cum]); }
  for (const d of Object.keys(c.soldByDay || {}).sort()) { const n = num(c.soldByDay[d]); if (n) { cum += n; out.push([d, cum]); } }
  return out;
};
const pctSold = c => { if (/^\d{4}-\d{2}-\d{2}$/.test(c.salesEnd || '')) return '100%'; const s = soldCum(c); return s.length ? Math.min(100, Math.round(s[s.length - 1][1] / palletsOf(c) * 100)) + '%' : ''; };
/** % of Container Sold as a number; empty / not opened = 0 (counts in vessel average). */
function pctSoldNum(c) {
  const raw = pctSold(c);
  if (!raw) return 0;
  const n = parseFloat(String(raw).replace('%', '').replace(',', '.'));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
}
const fmtRailPct = n => `${Math.round(n)}%`;
const meanPctSold = list => list.length ? list.reduce((a, c) => a + pctSoldNum(c), 0) / list.length : 0;
const fmtBoxes = n => Math.round(n).toLocaleString('en-US');

async function api(path, opts = {}) {
  const timeoutMs = opts.timeoutMs;
  const retries = Number(opts.retries) || 0;
  const { timeoutMs: _t, retries: _r, signal: userSignal, ...rest } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let timer;
    const fetchOpts = { ...rest };
    const ctrl = timeoutMs ? new AbortController() : null;
    if (ctrl) {
      if (userSignal) {
        if (userSignal.aborted) ctrl.abort();
        else userSignal.addEventListener('abort', () => ctrl.abort(), { once: true });
      }
      fetchOpts.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
    } else if (userSignal) {
      fetchOpts.signal = userSignal;
    }
    try {
      const res = await fetch(path, fetchOpts);
      if (timer) clearTimeout(timer);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const localEditor = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
        if (res.status === 409 && localEditor && typeof showEditorKick === 'function') showEditorKick(data);
        throw new Error(data.error || `Error ${res.status}`);
      }
      return data;
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') lastErr = new Error('Server took too long. Retry — or open Start Kuai Tracking.');
      else if (/Failed to fetch|NetworkError|Load failed|Network request failed/i.test(String(e && e.message || e))) {
        lastErr = new Error('Server is not running yet. Open "Start Kuai Tracking" (or wait a few seconds after login).');
      } else lastErr = e instanceof Error ? e : new Error(String(e));
      const retryable = /not running yet|took too long/i.test(lastErr.message || '');
      if (!retryable || attempt >= retries) throw lastErr;
      await new Promise(r => setTimeout(r, 1000 + attempt * 400));
    }
  }
  throw lastErr || new Error('Request failed');
}

// strong alert that stays until closed
function fcAlert(text) {
  let el = $('#fcPop');
  if (!el) { el = document.createElement('div'); el.id = 'fcPop'; el.className = 'fcpop'; document.body.appendChild(el); }
  el.innerHTML = `<b>Price alert</b><p>${esc(text)}</p><button type="button" class="btn hot">OK</button>`;
  el.hidden = false; el.querySelector('button').onclick = () => { el.hidden = true; };
}
let tipEl = null, tipPinned = false;
function placeTipNear(td) {
  if (!tipEl || !td) return;
  const rc = td.getBoundingClientRect();
  tipEl.style.left = Math.max(8, Math.min(rc.left, innerWidth - tipEl.offsetWidth - 8)) + 'px';
  tipEl.style.top = (rc.bottom + 6 + tipEl.offsetHeight > innerHeight ? Math.max(8, rc.top - tipEl.offsetHeight - 6) : rc.bottom + 6) + 'px';
}
function saleById(id) {
  if (id == null || id === '') return null;
  const sid = String(id);
  return (salesPool().find(d => String(d.id) === sid) || state.daily.find(d => String(d.id) === sid) || null);
}
function cmpTipHtml(r) {
  if (!r) return '';
  const o = vsBest(r);
  if (!o) {
    return `<b>No comparison</b>
      <div class="dnote">No comparable sale of the same fruit on this vessel yet.</div>
      <div class="tip-hint">Click the cell to pin this box · × to close</div>`;
  }
  const note = tsAlertComment(r.id);
  const tipExtra = note ? `<div class="tip-same">📝 Comment</div><div class="dnote">${esc(note.text)}${note.at ? ` · ${esc(fmt(note.at) || note.at)}` : ''}</div>` : '';
  return cmpTip(r, o) + tipExtra;
}
function showTipFor(td) {
  if (!td) return;
  let html = td.dataset.tip;
  if (!html && td.dataset.cmpid) html = cmpTipHtml(saleById(td.dataset.cmpid));
  if (!html) return;
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'tipbox'; document.body.appendChild(tipEl); }
  tipEl.innerHTML = html;
  tipEl.hidden = false;
  tipEl.classList.toggle('pinned', tipPinned);
  placeTipNear(td);
}
function pinTipFor(el) {
  tipPinned = true;
  showTipFor(el);
  if (tipEl && !tipEl.querySelector('.tip-x')) {
    tipEl.insertAdjacentHTML('afterbegin', '<button type="button" class="tip-x" aria-label="Close">×</button>');
  }
}
function unpinTip() {
  tipPinned = false;
  if (tipEl) { tipEl.classList.remove('pinned'); tipEl.hidden = true; tipEl.innerHTML = ''; }
}
document.addEventListener('mouseover', e => {
  if (tipPinned) return;
  if (e.target.closest('.tipbox') || e.target.closest('#pgTip')) return;
  // Cherry Program: no hover tip — click only
  const td = e.target.closest('[data-tip], td.cmp[data-cmpid]');
  if (!td || td.closest('table.pg')) { if (tipEl) tipEl.hidden = true; return; }
  if (td.matches('td.cmp[data-cmpid]') && !td.dataset.tip) return;
  showTipFor(td);
});
document.addEventListener('mouseout', e => {
  if (tipPinned) return;
  const to = e.relatedTarget;
  if (to && (to.closest?.('[data-tip]') || to.closest?.('.tipbox') || to.closest?.('#pgTip'))) return;
  if (tipEl) tipEl.hidden = true;
});
document.addEventListener('click', async e => {
  if (e.target.closest('.tip-x') || e.target.closest('.pg-tip-x')) {
    e.preventDefault();
    unpinTip();
    const pg = $('#pgTip'); if (pg) { pg.hidden = true; pg.innerHTML = ''; }
    return;
  }
  const copyBtn = e.target.closest('.tip-copy[data-copy]');
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyText(copyBtn.dataset.copy || '');
    toast(ok ? 'Code copied.' : 'Could not copy the code.');
    return;
  }
  const thermoBtn = e.target.closest('.tip-thermo-dl');
  if (thermoBtn) {
    e.preventDefault();
    e.stopPropagation();
    startThermoDownload(thermoBtn.dataset.thermo, thermoBtn.dataset.vessel, thermoBtn.dataset.transport);
    return;
  }
  // Client tip tabs: Containers (sea) ↔ Aéreos
  const cliTipTab = e.target.closest('[data-cli-tip-tr]');
  if (cliTipTab && $('#pgTip')?.contains(cliTipTab)) {
    e.preventDefault();
    e.stopPropagation();
    const tip = $('#pgTip');
    const body = tip?.querySelector('.adj-cli-tip');
    const client = body?.dataset.cliTipClient;
    if (client) {
      showClientManifestTip(null, client, {
        scope: body.dataset.cliTipScope || 'all',
        transport: cliTipTab.dataset.cliTipTr || 'sea',
        keepPos: true,
      });
    }
    return;
  }
  // Client name → manifesto totals (all vessels) · Program + Load Allocation
  const pgCli = e.target.closest('[data-pgclient]');
  if (pgCli) {
    e.preventDefault();
    e.stopPropagation();
    showClientManifestTip(pgCli, pgCli.dataset.pgclient, {
      scope: pgCli.dataset.pgclientscope || 'cherry',
      transport: 'sea',
    });
    return;
  }
  const adjCli = e.target.closest('[data-adjclient]');
  if (adjCli) {
    e.preventDefault();
    e.stopPropagation();
    showClientManifestTip(adjCli, adjCli.dataset.adjclient, {
      scope: adjCli.dataset.adjclientscope || 'all',
      transport: 'sea',
    });
    return;
  }
  // Cherry Program week cell: click to show Cod Nave (no hover)
  const pgTd = e.target.closest('table.pg td[data-tip]');
  if (pgTd) {
    e.preventDefault();
    e.stopPropagation();
    let tip = $('#pgTip');
    if (!tip) { tip = document.createElement('div'); tip.id = 'pgTip'; tip.className = 'pg-tip pinned'; document.body.appendChild(tip); }
    tip.classList.add('pinned');
    tip.innerHTML = `<button type="button" class="pg-tip-x" aria-label="Close">×</button>${pgTd.dataset.tip}`;
    tip.hidden = false;
    const r = pgTd.getBoundingClientRect();
    tip.style.left = Math.min(r.left, innerWidth - tip.offsetWidth - 10) + 'px';
    tip.style.top = (r.bottom + 6) + 'px';
    return;
  }
  // V177 · Total Sales alert bar: Visto / ⋯ history / comment on red cells
  if (e.target.closest('[data-tsvisto]')) {
    e.preventDefault();
    const lines = tsAlertLines((_salesCache || allSales()).filter(d => {
      const terms = state.q.toUpperCase().split(/\s+/).filter(Boolean);
      if (terms.length && !terms.every(t => Object.values(d).join(' ').toUpperCase().includes(t))) return false;
      return passes(state.tf || {}, k => dVal(d, k));
    }));
    const store = loadTsAlerts();
    store.dismissedSig = tsAlertSig(lines);
    saveTsAlerts(store);
    paintTsAlertBar(lines);
    toast('Alert marked as seen. It will show again when a new low-price alert appears.');
    return;
  }
  if (e.target.closest('[data-tsmore]')) {
    e.preventDefault();
    openTsAlertMenu(e.target.closest('[data-tsmore]'));
    return;
  }
  if (e.target.closest('[data-tsnoteclose]')) {
    const panel = $('#tAlertNote');
    if (panel) { panel.hidden = true; panel.innerHTML = ''; }
    return;
  }
  if (e.target.closest('[data-tsnoteclear]')) {
    const panel = $('#tAlertNote');
    const id = panel?.querySelector('[data-tsnotesave]')?.dataset.tsid;
    if (id) {
      const store = loadTsAlerts();
      if (store.comments) delete store.comments[String(id)];
      saveTsAlerts(store);
      showTsAlertNote(id);
      if (!$('#tab-total')?.hidden) renderTotal();
      toast('Comment cleared.');
    }
    return;
  }
  if (e.target.closest('[data-tsnotesave]')) {
    e.preventDefault();
    const btn = e.target.closest('[data-tsnotesave]');
    const id = btn.dataset.tsid;
    const text = $('#tAlertNote')?.querySelector('.ts-note-ta')?.value?.trim() || '';
    const store = loadTsAlerts();
    if (!store.comments) store.comments = {};
    if (!text) delete store.comments[String(id)];
    else store.comments[String(id)] = { text, at: todayISO() };
    saveTsAlerts(store);
    if (!$('#tab-total')?.hidden) renderTotal();
    showTsAlertNote(id);
    toast(text ? 'Comment saved.' : 'Comment cleared.');
    return;
  }
  // Day price comparison: date filter inside the pinned vs Best Sale tip
  const dayPick = e.target.closest('[data-daycmp-pick]');
  if (dayPick && tipEl && tipEl.contains(dayPick)) {
    e.preventDefault();
    e.stopPropagation();
    const wrap = dayPick.closest('.tip-daycmp') || tipEl.querySelector('.tip-daycmp');
    const sale = saleById(wrap?.dataset.daycmpSid);
    if (sale && wrap) wrap.outerHTML = dayPriceRankHTML(sale, dayPick.dataset.daycmpPick);
    return;
  }
  const dayFilt = e.target.closest('[data-daycmp-filter]');
  if (dayFilt && tipEl && tipEl.contains(dayFilt)) {
    e.preventDefault();
    e.stopPropagation();
    const wrap = dayFilt.closest('.tip-daycmp');
    const menu = wrap?.querySelector('.tip-day-dates');
    if (menu) {
      const open = menu.hidden;
      menu.hidden = !open;
      dayFilt.classList.toggle('open', open);
    }
    return;
  }
  if (tipEl && e.target.closest('.tipbox') && !e.target.closest('.tip-day-dates')) {
    const menu = tipEl.querySelector('.tip-day-dates');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      tipEl.querySelector('[data-daycmp-filter]')?.classList.remove('open');
    }
  }
  // Pin on click: vs Best Sale cells and pallet numbers (close with ×)
  const pinEl = e.target.closest('td.cmp[data-tip], td.cmp[data-cmpid], .pal-n[data-tip]');
  if (pinEl) {
    e.preventDefault();
    pinTipFor(pinEl);
    refreshThermoButtons();
    if (pinEl.dataset.tsalert && pinEl.dataset.tsid && !$('#tab-total')?.hidden) {
      showTsAlertNote(pinEl.dataset.tsid);
    }
  }
});
let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 4200);
}

// ---------- container state ----------
// sold -> green; sold with claim/survey -> yellow; selling; arriving soon (ETA in 0-2 days, no ATA) blinks.
// ATA minus ETA in days: positive = delayed, negative = early — always vs ETA Original (first date).
// V66 · eta = original; etaUpdated = latest revision; Status / ETA column use the effective date.
const etaOriginalOf = c => (isISO(c.eta) ? c.eta : '');
const etaUpdatedOf = c => (isISO(c.etaUpdated) ? c.etaUpdated : '');
const etaEffectiveOf = c => etaUpdatedOf(c) || etaOriginalOf(c) || '';
const etaDiff = c => isISO(c.ata) && isISO(c.eta) ? daysBetween(c.eta, c.ata) : null;
const etaDiffText = c => { const d = etaDiff(c); if (d === null) return ''; if (d === 0) return 'On time'; const n = Math.abs(d); return `${d > 0 ? 'Delayed' : 'Early'} ${n} day${n === 1 ? '' : 's'}`; };
function stateOf(c) {
  const status = (c.status || '').toUpperCase();
  const today = todayISO();
  const ended = isISO(c.salesEnd) && c.salesEnd <= today;
  const started = isISO(c.salesStart) && c.salesStart <= today;
  const sold = /VENDID|SOLD/.test(status) || ended;
  const selling = !sold && (/PROCES|SELLING|EN VENTA/.test(status) || started);
  const etaPlan = etaEffectiveOf(c);
  const dEta = isISO(etaPlan) ? daysBetween(today, etaPlan) : null;
  const dAta = isISO(c.ata) ? daysBetween(today, c.ata) : null;
  const late = isISO(c.ata) && isISO(c.eta) && c.ata > c.eta; // delay vs original plan
  const arrived = !sold && !selling && (dAta !== null ? dAta <= 0 : !!c.ata);
  const dNext = dAta !== null ? dAta : dEta;                       // days until it arrives (ATA when known, else ETA)
  const soon = !sold && !selling && !arrived && dNext !== null && dNext >= 0 && dNext <= 2;
  const delayed = !sold && !selling && !arrived && dEta !== null && dEta < 0; // ETA passed, still no ATA
  const transit = !sold && !selling && !arrived && !soon && !delayed;
  const flagged = !!(c.claim || c.survey);       // claim or survey -> yellow row, whatever the state
  const daysWord = n => `${n} DAY${n === 1 ? '' : 'S'}`;
  const leftEta = d => (d === 0 ? 'ARRIVING TODAY' : `IN TRANSIT - LEFT ${daysWord(d)}`);
  const inDays = d => d === 0 ? 'ARRIVING TODAY' : `ARRIVING IN ${daysWord(d)}`;
  const arriving = dAta !== null && dAta > 0 ? inDays(dAta) + (late ? ' · DELAYED' : '')
    : soon ? leftEta(dEta) : null;
  const landed = isISO(c.ata) ? c.ata <= today : !!c.ata || started || ended;
  let auto = sold ? (landed ? 'ARRIVED · SOLD OUT' : 'SOLD OUT')
    : selling ? (landed ? 'ARRIVED · SELLING' : 'SELLING')
    : arrived ? (isISO(c.salesStart) ? 'ARRIVED' : 'ARRIVED · NOT OPENED')
    : arriving ? arriving
    : delayed ? `DELAYED - ${daysWord(Math.abs(dEta))}`
    : dEta !== null && dEta > 0 ? `IN TRANSIT - LEFT ${daysWord(dEta)}`
    : 'IN TRANSIT';
  return { sold, selling, soon, arrived, transit, delayed, flagged, auto, dEta, dAta, late, arriving };
}

// ---------- columns ----------
const CCOLS = [
  { k: 'transport', t: 'Transportation', auto: 1 },
  { k: 'week', t: 'Week of Departure', auto: 1, n: 1 },
  { k: 'etd', t: 'ETD', auto: 1, date: 1 },
  { k: 'eta', t: 'ETA', auto: 1, date: 1 },
  { k: 'client', t: 'Client Name', auto: 1 },
  { k: 'salesCity', t: 'Sales City', ed: 1 },
  { k: 'vesselCode', t: 'Vessel Code', auto: 1 },
  { k: 'vesselName', t: 'Vessel Name', auto: 1 },
  { k: 'port', t: 'Arrival Port', auto: 1 },
  { k: 'species', t: 'Species', auto: 1 },
  { k: 'mainVariety', t: 'Main Variety', auto: 1 },
  { k: 'mainLabel', t: 'Main Label', auto: 1 },
  { k: 'containerNo', t: 'CONTAINER / AWB', auto: 1 },
  { k: 'ata', t: 'ATA', ed: 1, date: 1 },
  { k: 'etaDiff', t: 'ETA vs ATA' },
  { k: 'salesStart', t: 'Sales Start', ed: 1, date: 1 },
  { k: 'salesEnd', t: 'Sales End', ed: 1, date: 1 },
  { k: 'status', t: 'Status', ed: 1 },
  { k: 'survey', t: 'Survey', ed: 1 },
  { k: 'claim', t: 'Claim', ed: 1 },
  { k: 'comments', t: 'Comments', ed: 1 },
  { k: 'openingPrices', t: 'Opening Prices (¥ RMB)', ed: 1 },
  { k: 'pallets', t: 'Pallets', ed: 1, n: 1 },
  { k: 'openingSold', t: '% Sold at Opening', ed: 1, n: 1 },
  { k: 'pct', t: '% of Container Sold', ed: 1, n: 1 },
  { k: 'qcReportRequested', t: 'QC Report Requested/Sent', ed: 1 },
  { k: 'qc', t: 'QC Report / Thermograph' },
];
// github.io / phone: browser cannot open Drive/OneDrive files (Drive app on the phone is not a web filesystem).
const isRemoteHost = () => location.protocol === 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const showQcColumn = () => !isRemoteHost() && state.season !== '2025-2026';
const trackingCols = () => CCOLS.filter(c => {
  if (c.k === 'qc') return showQcColumn();
  // Historical season: no QC / thermograph tooling in Tracking
  return true;
});
const isHistSeason = () => state.season === '2025-2026';
/** Only the PC editor may save into QC folders; visualization-link users only download. */
const canSaveThermoToQc = () => !isRemoteHost() && !state.viewOnly && typeof editorLive !== 'undefined' && !!editorLive;

const CHIPS = [
  ['all', 'All', () => true],
  ['transit', 'In transit', s => s.transit],
  ['soon', 'Arriving soon', s => s.soon],
  ['arrived', 'Arrived', s => s.arrived],
  ['selling', 'Selling', s => s.selling],
  ['sold', 'Sold', s => s.sold && !s.flagged],
  ['flagged', 'Claim / Survey', s => s.flagged],
];

// ---------- search ----------
function hay(c) {
  if (c._hay && c._hayV === c.updated) return c._hay;
  const b = c.breakdown ? Object.values(c.breakdown).flatMap(o => Object.keys(o)).join(' ') : '';
  c._hay = [...CCOLS.map(col => {
    if (col.k === 'pct' || col.k === 'qc') return '';
    if (col.k === 'eta') return [fmt(etaEffectiveOf(c)), c.eta, c.etaUpdated].filter(Boolean).join(' ');
    return col.date ? fmt(c[col.k]) + ' ' + c[col.k] : c[col.k];
  }), b].join(' ').toUpperCase();
  c._hayV = c.updated;
  return c._hay;
}
function matches(c, terms) { const h = hay(c); return terms.every(t => h.includes(t)); }
function highlight(text, terms) {
  let s = esc(text);
  if (!terms.length) return s;
  for (const t of terms) {
    const re = new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    s = s.replace(re, m => `<mark>${m}</mark>`);
  }
  return s;
}

// ---------- column filters (Excel-style): click a column title, tick the values to show ----------
// state.cf (Containers) and state.df (Daily Sales) map a column key to the Set of values that are shown.
const BLANK = '(Blanks)';
function cVal(c, s, k) {
  let v = k === 'pct' ? pctSold(c) : k === 'qc' ? (() => { const f = qcFlags(c); return `${f.report ? 'YES' : 'NO'} ${f.thermo ? 'YES' : 'NO'}`; })() : k === 'openingSold' ? openPct(c) : k === 'etaDiff' ? etaDiffText(c) : k === 'status' ? (c.status || s.auto)
    : k === 'eta' ? fmt(etaEffectiveOf(c))
    : CCOLS.find(x => x.k === k)?.date ? fmt(c[k]) : c[k];
  v = String(v ?? '').trim();
  return v || BLANK;
}
const isGenericaLabel = l => /^(GENERICA|GENERIC|GEN)$/i.test(String(l || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
function chileNormContainer(no) {
  return String(no || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
const CHILE_HIDE_ALL_PRICES = new Set(['HLBU9692840', 'HLBU9560211', 'HLBU6290853', 'HLBU9624337']);
const CHILE_ONLY_L60 = 'HLBU6230242';
const CHILE_HIDE_GESEX_NEGRA = new Set(['HLBU6276161']);
const isGesexNegraLabel = l => /^(GESEX\s*(N|NEGRA|NEGRO))$/.test(U(l));
function chileExportPrice(r) {
  const no = chileNormContainer(dailyField(r, 'containerNo'));
  if (no === CHILE_ONLY_L60) return /^L$/i.test(String(r.size || '').trim()) ? '60' : '';
  if (CHILE_HIDE_ALL_PRICES.has(no)) return '';
  if (CHILE_HIDE_GESEX_NEGRA.has(no) && isGesexNegraLabel(r.label)) return '';
  return r.price ?? '';
}
/** Daily cell value: Vessel Name (and blank shared fields) always follow Tracking. */
function dailyField(r, k) {
  const c = byVessel(r.vesselCode, r.transport);
  if (k === 'vesselName') return (c?.vesselName || r.vesselName || '').trim();
  if (k === 'containerNo') return (c?.containerNo || r.containerNo || '').trim();
  const cur = r[k];
  if (String(cur ?? '').trim()) return cur;
  if (!c) return cur ?? '';
  if (k === 'client') return c.client || '';
  if (k === 'market') return c.salesCity || '';
  if (k === 'species') return c.species || '';
  if (k === 'transport') return c.transport || '';
  return cur ?? '';
}
function dVal(r, k) { const v = String((DCOLS.find(x => x.k === k)?.date ? fmt(dailyField(r, k)) : dailyField(r, k)) ?? '').trim(); return v || BLANK; }
function passes(filters, getter, except) {
  for (const [k, set] of Object.entries(filters)) { if (k === except || !set) continue; if (!set.has(getter(k))) return false; }
  return true;
}
function activeFilters(filters) { return Object.entries(filters).filter(([, s]) => s); }

let fpop = null;
function closeFilter() { if (fpop) { fpop.remove(); fpop = null; } }
// table: 'c' or 'd'; items: rows already filtered by everything except this column
function openFilter(th, table, key, title, items, getter) {
  closeFilter();
  const filters = table === 'c' ? state.cf : table === 't' ? state.tf : state.df;
  const counts = new Map();
  for (const it of items) { const v = getter(it, key); counts.set(v, (counts.get(v) || 0) + 1); }
  const isNum = table === 'c' ? CCOLS.find(x => x.k === key)?.n : key === 'size' || key === 'price';
  const values = [...counts.keys()].sort((a, b) => {
    if (a === BLANK) return 1; if (b === BLANK) return -1;
    const da = /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(a) ? a.split(/[-/]/).reverse().join('') : null, db = /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(b) ? b.split(/[-/]/).reverse().join('') : null;
    if (da && db) return db.localeCompare(da);
    return a.localeCompare(b, undefined, { numeric: true });
  });
  const cur = filters[key];
  fpop = document.createElement('div');
  fpop.className = 'fpop';
  fpop.innerHTML = `
    <div class="fp-head"><b>${esc(title)}</b><button class="x" data-act="close" aria-label="Close">×</button></div>
    ${table === 'c' ? `<div class="fp-sort"><button data-act="asc">Sort A → Z</button><button data-act="desc">Sort Z → A</button></div>` : ''}
    <input class="fp-search" type="search" placeholder="Search values…">
    <label class="fp-all"><input type="checkbox" data-act="all"> <span>Select all</span></label>
    <div class="fp-list">${values.map(v => `<label class="fp-item"><input type="checkbox" value="${esc(v)}" ${!cur || cur.has(v) ? 'checked' : ''}> <span>${esc(v)}</span><i>${counts.get(v)}</i></label>`).join('')}</div>
    <div class="fp-foot">${table === 'c' && key === 'openingPrices' ? '<button data-act="askprices" class="btn hot" type="button">Ask Prices</button>' : ''}${table === 'c' && key === 'salesStart' ? '<button data-act="asknoopen" class="btn hot" type="button">Ask No open</button>' : ''}<button data-act="clear" class="btn ghost">Clear filter</button><button data-act="ok" class="btn hot">OK</button></div>`;
  document.body.appendChild(fpop);
  const r = th.getBoundingClientRect();
  fpop.style.top = Math.min(r.bottom + 4, innerHeight - fpop.offsetHeight - 8) + 'px';
  fpop.style.left = Math.max(8, Math.min(r.left, innerWidth - fpop.offsetWidth - 8)) + 'px';
  const boxes = () => [...fpop.querySelectorAll('.fp-item')].filter(l => !l.hidden).map(l => l.querySelector('input'));
  const all = fpop.querySelector('[data-act="all"]');
  const syncAll = () => { const b = boxes(); all.checked = b.length && b.every(x => x.checked); all.indeterminate = !all.checked && b.some(x => x.checked); };
  syncAll();
  const apply = () => {
    const checked = [...fpop.querySelectorAll('.fp-item input')].filter(x => x.checked).map(x => x.value);
    filters[key] = checked.length === values.length ? null : new Set(checked);
    table === 'c' ? renderContainers() : table === 't' ? renderTotal() : renderDaily();
  };
  fpop.querySelector('.fp-search').addEventListener('input', e => {
    const q = e.target.value.trim().toUpperCase();
    fpop.querySelectorAll('.fp-item').forEach(l => {
      const hit = !q || l.textContent.toUpperCase().includes(q);
      l.hidden = !hit;
      if (q) l.querySelector('input').checked = hit;
    });
    syncAll();
  });
  fpop.querySelector('.fp-search').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fpop.querySelector('[data-act="ok"]').click(); } });
  fpop.addEventListener('change', e => {
    if (e.target === all) boxes().forEach(x => x.checked = all.checked);
    syncAll(); apply();
  });
  fpop.addEventListener('click', e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'askprices') { e.preventDefault(); e.stopPropagation(); copyAskPricesMessages(); return; }
    if (act === 'asknoopen') { e.preventDefault(); e.stopPropagation(); copyAskNoOpenMessages(); return; }
    if (act === 'ok') apply();
    if (act === 'close' || act === 'ok') closeFilter();
    if (act === 'clear') { filters[key] = null; closeFilter(); table === 'c' ? renderContainers() : table === 't' ? renderTotal() : renderDaily(); }
    if (act === 'asc' || act === 'desc') {
      const prev = state.sort;
      state.sorts = [prev, ...(state.sorts || [])].filter(o => o && o.key !== key).filter((o, i, arr) => arr.findIndex(x => x.key === o.key) === i).slice(0, 3);
      state.sort = { key, dir: act === 'asc' ? 1 : -1 }; closeFilter(); renderContainers();
    }
  });
  setTimeout(() => fpop?.querySelector('.fp-search').focus(), 0);
}
document.addEventListener('mousedown', e => { if (fpop && !fpop.contains(e.target) && !e.target.closest('th, .op-fh')) closeFilter(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeFilter(); });

function footHTML(n, total, noun, filters, labels, table) {
  const act = activeFilters(filters);
  const chips = act.map(([k, set]) => `<span class="ff">${esc(labels[k])}: <b>${esc([...set].slice(0, 3).join(', '))}${set.size > 3 ? ` +${set.size - 3}` : ''}</b><button data-clear="${k}" data-table="${table}" aria-label="Remove filter">×</button></span>`).join('');
  const count = (v, one, many) => `<b>${v.toLocaleString('en-US')}</b><span>${v === 1 ? one : many}</span>`;
  // V17 · Tracking counts by transport: noun = [[n, one, many], ...]
  const parts = Array.isArray(noun) ? noun.filter(p => p[0]) : [[n, noun, noun + 's']];
  const nums = (parts.length ? parts : noun.slice(0, 1)).map(p => count(...p)).join('<span>·</span>');
  return `<div class="tf-num">${nums}<span>shown${n !== total ? ` of ${total.toLocaleString('en-US')}` : ''}</span></div>
    <div class="tf-filters">${chips}${act.length > 1 ? `<button class="tf-clear" data-clearall="${table}">Clear all filters</button>` : ''}</div>`;
}

// ---------- render: containers ----------
function speciesOf(c) { return (c.species || '—').toUpperCase(); }

function renderContainers() {
  const terms = state.q.toUpperCase().split(/\s+/).filter(Boolean);
  const chipFn = CHIPS.find(x => x[0] === state.chip)[2];
  let list = state.containers.map(c => ({ c, s: stateOf(c) }));
  const base0 = list.filter(x => (!state.species || speciesOf(x.c) === state.species) && (!terms.length || matches(x.c, terms)) && (!state.ssDay || x.c.salesStart === state.ssDay));
  state._cbase = { base: base0, chipFn };
  const base = base0.filter(x => passes(state.cf, k => cVal(x.c, x.s, k)));
  const rows = base.filter(x => chipFn(x.s));

  // chips with counts
  $('#chips').innerHTML = CHIPS.map(([k, label, fn]) =>
    `<button class="chip ${state.chip === k ? 'on' : ''}" data-chip="${k}">${label}<b>${base.filter(x => fn(x.s)).length}</b></button>`).join('');

  const { key, dir } = state.sort;
  // Sorts stack like in Excel: the last one chosen decides first, earlier ones break ties. Empty cells always go last.
  const sortVal = (c, k) => k === 'etaDiff' ? etaDiff(c) : k === 'pct' ? num(pctSold(c)) : k === 'eta' ? (etaEffectiveOf(c) || '') : (c[k] ?? '');
  const cmpOne = (a, b, k, d) => {
    // default order: containers with ATA first (earliest ATA first), then the rest by ETA (earliest first)
    if (k === '_ataeta') {
      const ha = isISO(a.c.ata), hb = isISO(b.c.ata);
      if (ha !== hb) return ha ? -1 : 1;
      const va = ha ? a.c.ata : (etaEffectiveOf(a.c) || ''), vb = hb ? b.c.ata : (etaEffectiveOf(b.c) || '');
      if (!va || !vb) return !va && !vb ? 0 : !va ? 1 : -1;
      return va.localeCompare(vb) * d;
    }
    const va = sortVal(a.c, k), vb = sortVal(b.c, k);
    const ea = va === null || va === '', eb = vb === null || vb === '';
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    const na = num(va), nb = num(vb);
    if ((k === 'etaDiff' || k === 'pct' || CCOLS.find(x => x.k === k)?.n) && na !== null && nb !== null) return (na - nb) * d;
    return String(va).localeCompare(String(vb), undefined, { numeric: true }) * d;
  };
  const order = [state.sort, ...(state.sorts || [])];
  rows.sort((a, b) => { for (const o of order) { const v = cmpOne(a, b, o.key, o.dir); if (v) return v; } return 0; });

  const cols = trackingCols();
  $('#ctable thead').innerHTML = '<tr>' + (state.delReg ? '<th class="cdel"></th>' : '') + cols.map(col =>
    `<th data-col="${col.k}" class="${col.auto ? 'auto' : ''} ${key === col.k ? 'sorted' : ''} ${state.cf[col.k] ? 'filtered' : ''}" title="Click to filter">${col.t}${key === col.k ? `<span class="arrow">${dir > 0 ? '▲' : '▼'}</span>` : ''}<span class="fico">▾</span></th>`).join('') + '</tr>';

  const html = [];
  rows.forEach(({ c, s }, i) => {
    const cls = ['c', i % 2 ? 'alt' : '', s.flagged ? 'warn' : s.sold ? 'sold' : (s.arrived || s.selling) ? 'arr' : '', s.selling ? 'selling' : '', s.soon ? 'soon' : '', !s.flagged && !s.sold && !s.selling && !s.arrived && s.dEta !== null ? (s.dEta < 0 ? 'etapast' : 'etawait') : '', state.open.has(c.key) ? 'open' : '', state.pinC?.has(c.key) ? 'pin' : '', terms.length ? 'hit' : ''].join(' ');
    html.push(`<tr class="${cls}" data-key="${c.key}">` + (state.delReg ? `<td class="cdel"><button type="button" class="cdel-x" data-delc="${esc(c.key)}" title="Delete this container" aria-label="Delete container ${esc(c.containerNo || c.vesselCode || c.key)}">×</button></td>` : '') + cols.map(col => cellHTML(c, s, col, terms)).join('') + '</tr>');
    if (state.open.has(c.key)) html.push(detailHTML(c));
  });
  $('#ctable tbody').innerHTML = html.join('') || `<tr><td colspan="${cols.length + (state.delReg ? 1 : 0)}" class="dnote" style="padding:24px">${state.containers.length ? 'No containers match this filter.' : 'No containers yet. Click UPLOAD FILE and choose your Despacho (CSV or Excel).'}</td></tr>`;
  $('#count').textContent = `${rows.length} of ${state.containers.length} containers`;
  $('#cfoot').innerHTML = footHTML(rows.length, state.containers.length, [[rows.filter(x => !isAir(x.c)).length, 'Container', 'Containers'], [rows.filter(x => isAir(x.c)).length, 'Air Cargo', 'Air Cargoes']], state.cf, Object.fromEntries(cols.map(c => [c.k, c.t])), 'c');

  // search hint: which containers have the words
  const hint = $('#qhint'), res = $('#qresults');
  if (terms.length) {
    hint.textContent = `${base.length} match${base.length === 1 ? '' : 'es'}`;
    res.hidden = false;
    res.innerHTML = base.length
      ? `<span>Found in:</span>` + base.slice(0, 14).map(x => `<button data-goto="${x.c.key}">${esc(x.c.containerNo)} · ${esc(x.c.vesselCode)}</button>`).join('') + (base.length > 14 ? `<span>+${base.length - 14} more</span>` : '')
      : '<span>No container has these words.</span>';
  } else { hint.textContent = ''; res.hidden = true; }

  renderRail();
}

// Fruit Color or LOF / LOF - SUBCLIENT (same China office for Tracking styling)
const isFruitColor = c => /fruit\s*colou?r/i.test(c.client || '') || /^LOF\b/i.test(String(c.client || '').trim());
/** Tint text for Opening Prices cell: opens today → ASK OPENING; earlier + still selling → ASK FOLLOW UP. */
function pricesAskDue(c) {
  const today = todayISO(), noToday = !pricesFor(c, today);
  if (noToday && c.salesStart === today) return 'ASK OPENING PRICES';
  if (noToday && isISO(c.salesStart) && c.salesStart < today && !c.salesEnd) return 'ASK FOLLOW UP PRICES';
  return '';
}
/** Visible Tracking rows that need prices asked (same set as the blinking cells). */
function containersNeedingAskPrices() {
  const terms = state.q.toUpperCase().split(/\s+/).filter(Boolean);
  const chipFn = (CHIPS.find(x => x[0] === state.chip) || [])[2] || (() => true);
  return state.containers
    .map(c => ({ c, s: stateOf(c) }))
    .filter(x => (!state.species || speciesOf(x.c) === state.species)
      && (!terms.length || matches(x.c, terms))
      && (!state.ssDay || x.c.salesStart === state.ssDay)
      && passes(state.cf, k => cVal(x.c, x.s, k))
      && chipFn(x.s)
      && pricesAskDue(x.c))
    .map(x => x.c);
}
/** Clipboard text: one Hello… message per client, all their CONTAINER/AWB needing prices. */
function askPricesClipboardText(list) {
  const byClient = new Map();
  for (const c of list) {
    const client = String(c.client || '').trim() || 'Client';
    const id = String(c.containerNo || '').trim() || (c.vesselCode ? `Cod ${c.vesselCode}` : '');
    if (!id) continue;
    if (!byClient.has(client)) byClient.set(client, []);
    const arr = byClient.get(client);
    if (!arr.includes(id)) arr.push(id);
  }
  return [...byClient.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }))
    .map(([client, ids]) => {
      ids.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return `Hello ${client} team, please let us know your prices and movements of today for: ${ids.join(', ')}.`;
    })
    .join('\n\n');
}
async function copyAskPricesMessages() {
  const list = containersNeedingAskPrices();
  if (!list.length) { toast('No rows with ASK OPENING PRICES or ASK FOLLOW UP PRICES.', true); return; }
  const text = askPricesClipboardText(list);
  if (!text) { toast('No CONTAINER / AWB to include.', true); return; }
  const clients = new Set(list.map(c => String(c.client || '').trim() || 'Client')).size;
  const ok = await copyText(text);
  if (ok) toast(`Ask Prices copied · ${clients} client${clients === 1 ? '' : 's'} · ${list.length} cargo${list.length === 1 ? '' : 's'}.`);
  else toast('Could not copy to clipboard.', true);
}
/** Arrived (ATA today or earlier) and still no Sales Start. */
function containersNotOpened() {
  const today = todayISO();
  return state.containers.filter(c => {
    if (!isISO(c.ata) || c.ata > today) return false;
    if (isISO(c.salesStart)) return false;
    if (state.species && speciesOf(c) !== state.species) return false;
    return !stateOf(c).sold;
  });
}
function askNoOpenClipboardText(list) {
  const byClient = new Map();
  for (const c of list) {
    const client = String(c.client || '').trim() || 'Client';
    const id = String(c.containerNo || '').trim() || (c.vesselCode ? `Cod ${c.vesselCode}` : '');
    if (!id) continue;
    if (!byClient.has(client)) byClient.set(client, []);
    const arr = byClient.get(client);
    if (!arr.includes(id)) arr.push(id);
  }
  return [...byClient.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }))
    .map(([client, ids]) => {
      ids.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return `Hello ${client}, please update me about if you open these containers and movements/prices: ${ids.join(', ')}`;
    })
    .join('\n\n');
}
async function copyAskNoOpenMessages() {
  const list = containersNotOpened();
  if (!list.length) { toast('No arrived containers without Sales Start.', true); return; }
  const text = askNoOpenClipboardText(list);
  if (!text) { toast('No CONTAINER / AWB to include.', true); return; }
  const clients = new Set(list.map(c => String(c.client || '').trim() || 'Client')).size;
  const ok = await copyText(text);
  if (ok) toast(`Ask No open copied · ${clients} client${clients === 1 ? '' : 's'} · ${list.length} cargo${list.length === 1 ? '' : 's'}.`);
  else toast('Could not copy to clipboard.', true);
}
const normQcReq = raw => {
  const s = String(raw ?? '').trim();
  if (/^yes$/i.test(s)) return 'Yes';
  if (/^sent$/i.test(s)) return 'Sent';
  if (/^no$/i.test(s)) return 'No';
  return '';
};
function cellHTML(c, s, col, terms) {
  if (col.k === 'etaDiff') { const d = etaDiff(c); return `<td data-k="etaDiff" class="${d === null ? '' : d > 0 ? 'late' : d < 0 ? 'early' : 'ontime'}">${esc(etaDiffText(c))}</td>`; }
  if (col.k === 'openingPrices') {
    const first = firstPrices(c);
    const due = pricesAskDue(c);
    const txt = first ? first.text : '';   // prices stay saved by date; the cell does not show the date
    if (due) return `<td class="ed opdue" data-k="openingPrices" title="${esc(due + (txt ? ' · last prices: ' + txt : ''))}"><b>${due}</b>${txt ? ` <small>${esc(txt)}</small>` : ''}</td>`;
    return `<td class="ed ${txt ? '' : 'empty'}" data-k="openingPrices" title="${esc(txt)}">${highlight(txt, terms)}</td>`;
  }
  if (col.k === 'eta') {
    const eff = etaEffectiveOf(c), orig = etaOriginalOf(c), upd = etaUpdatedOf(c);
    const v = fmt(eff);
    // Same look as other dates (no color/symbol for Updated); tip still lists Original + Updated
    const tip = upd
      ? `ETA Updated ${fmt(upd)} · Original ${fmt(orig)} · click to view`
      : (orig ? `ETA ${fmt(orig)} · click to view` : 'No ETA yet');
    return `<td class="eta-cell ${!eff ? 'empty' : ''}" data-k="eta" title="${esc(tip)}">${highlight(v, terms)}</td>`;
  }
  if (col.k === 'qcReportRequested') {
    const cur = normQcReq(c.qcReportRequested);
    const yesOn = cur === 'Yes' || cur === 'Sent';
    const yesLab = cur === 'Sent' ? 'Sent' : 'Yes';
    return `<td class="ed qcreq-cell" data-k="qcReportRequested" title="QC Report Requested/Sent: ${esc(cur || '—')}">
      <button type="button" class="qcreq ${yesOn ? (cur === 'Sent' ? 'on sent' : 'on yes') : ''}" data-qcreq="Yes" aria-pressed="${yesOn ? 'true' : 'false'}">${yesLab}</button>
      <button type="button" class="qcreq ${cur === 'No' ? 'on no' : ''}" data-qcreq="No" aria-pressed="${cur === 'No' ? 'true' : 'false'}">No</button>
    </td>`;
  }
  if (col.k === 'qc') {
    const f = qcFlags(c);
    const tip = `QC Report: ${f.report ? 'YES' : 'NO'} · Thermograph: ${f.thermo ? 'YES' : 'NO'}${f.any ? ' · click to download' : ''}`;
    return `<td class="qc-cell ${f.any ? 'qc-yes' : 'qc-no'}" data-k="qc" title="${esc(tip)}"><span class="qc-pill ${f.report ? 'on' : 'off'}">${f.report ? 'YES' : 'NO'}</span><span class="qc-pill ${f.thermo ? 'on' : 'off'}">${f.thermo ? 'YES' : 'NO'}</span></td>`;
  }
  let v = col.k === 'pct' ? pctSold(c) : col.k === 'openingSold' ? openPct(c) : col.date ? fmt(c[col.k]) : c[col.k] ?? '';
  let inner;
  if (col.k === 'status') {
    const pills = [];
    if (s.soon) pills.push(`<span class="pill soon">${esc(s.arriving || s.auto || 'Arriving soon')}</span>`);
    else if (s.arriving) pills.push(`<span class="pill ${s.late ? 'late' : 'selling'}">${esc(s.arriving)}</span>`);
    if (v) pills.push(`<span class="pill ${s.flagged ? 'warn' : s.sold ? 'sold' : s.selling ? 'selling' : ''}">${highlight(v, terms)}</span>`);
    else if (!s.soon && !s.arriving) pills.push(`<span class="pill auto ${s.delayed ? 'late' : ''}">${esc(s.auto)}</span>`);
    inner = pills.join('');
  } else inner = highlight(v, terms);
  const ed = col.ed || (col.k === 'client' && isFruitColor(c));
  const classes = [ed ? 'ed' : '', ed && !v && col.k !== 'status' ? 'empty' : '', col.n ? 'num' : '', col.k === 'client' && isFruitColor(c) ? 'fc' : ''].join(' ');
  return `<td class="${classes}" data-k="${col.k}" title="${esc(v)}">${inner}</td>`;
}

// V15/V16 · Written by hand: Client, Market, Category, Net Weight, Packing Type, Cod. Envop (= Pack Code), Packing Name.
// Cod Envase Operacional was removed from Written by hand (same thing as Cod. Envop / Pack Code).
const MAN_FIELDS = [['client', 'Client'], ['market', 'Market'], ['category', 'Category'], ['netWeight', 'Net Weight'], ['packType', 'Packing Type'],
  ['packaging', 'Cod. Envop'], ['plant', 'Packing Name']];
const manVal = (c, k) => k === 'client' ? (c.client || '') : ((c.man || {})[k] || '');
// Hover tip for Cod. Envop (= Pack Code / Cod Envase Operacional)
const ENVOP_TIP = [
  ['C', 'Species — Cherries / Cerezas'],
  ['P', 'Fruit quality — e.g. Premium (P / Premium; E: Especial; C: Convencional)'],
  ['C', 'Box type — C: Cartón'],
  ['G', 'Packing type — G: Granel, B: Bolsitas'],
  ['5', 'Net weight of the box (e.g. 5 = 5 kg)'],
  ['QI', '6th–7th letters — label or client (e.g. QILIN)'],
  ['M', '8th letter — Air (A) or Maritime (M)'],
  ['C', 'Optional 9th letter — destination country (e.g. C = Korea)'],
].map(([l, t]) => `<div><b>${esc(l)}</b>: ${esc(t)}</div>`).join('');
// V14 · hide a Written-by-hand field when the same info already appears in the detail below (from the Despacho).
function manHasFileData(c, k) {
  if (k === 'client') return false; // Client stays editable (e.g. Fruit Color final client)
  if (k === 'market') return Object.keys(c.cmp || {}).some(key => key.startsWith('c1|') && key.split('|')[1]);
  return Object.keys((c.breakdown || {})[k] || {}).length > 0;
}
/** Editable detail line — same look as Species/Variety (h4 + dline + dbar). Saves on blur. */
function manEditSection(c, k, title, { tipClass = '', tip = '', dsub = false } = {}) {
  const val = manVal(c, k);
  const h4cls = [dsub ? 'dsub' : '', tipClass].filter(Boolean).join(' ');
  const tipAttr = tip ? ` data-tip="${esc(tip)}"` : '';
  const h4 = `<h4${h4cls ? ` class="${h4cls}"` : ''}${tipAttr}>${esc(title)}</h4>`;
  // Phone / view-only: read-only. On the PC editor: type in the line (no Save button).
  if (state.viewOnly) {
    return `${h4}<div class="dline"><span title="${esc(val || '—')}">${esc(val || '—')}</span></div><div class="dbar" style="width:${val ? 40 : 0}%"></div>`;
  }
  const shown = k === 'netWeight' && val ? kgUI(val) : val;
  return `${h4}<div class="dline dline-edit"><input data-mk="${esc(k)}" data-ckey="${esc(c.key)}" value="${esc(shown)}" placeholder="Type here…" autocomplete="off" aria-label="${esc(title)}"></div><div class="dbar dbar-edit" style="width:${shown ? 40 : 0}%"></div>`;
}
async function saveManInput(inp) {
  if (!inp || state.viewOnly) return;
  const key = inp.dataset.ckey, k = inp.dataset.mk;
  const c = state.containers.find(x => x.key === key);
  if (!c || !k) return;
  let v = (inp.value || '').trim();
  if (k !== 'client') v = v.toUpperCase();
  else v = v.toUpperCase();
  if (k === 'netWeight' && v) v = kgUI(v);
  const prev = manVal(c, k);
  const prevN = k === 'netWeight' && prev ? kgUI(prev) : prev;
  if (U(v) === U(prevN) || (v === prevN)) {
    inp.value = prevN || '';
    return;
  }
  const patch = k === 'client' ? { client: v } : { man: { [k]: v } };
  const ok = await patchContainer(c, patch);
  if (ok) {
    const bar = inp.closest('div')?.parentElement?.querySelector('.dbar-edit');
    if (bar) bar.style.width = v ? '40%' : '0%';
    if (!$('#adjPanel').hidden) renderAdj();
  } else {
    inp.value = prevN || '';
  }
}
// one value per detail for the downloads: what the file brings plus what was written by hand
function detailText(c, k) {
  const fromKeys = i => [...new Set(Object.keys(c.cmp || {}).filter(key => key.startsWith('c1|')).map(key => key.split('|')[i]).filter(Boolean))];
  let vals = k === 'market' ? fromKeys(1) : k === 'envase' ? fromKeys(4) : Object.entries((c.breakdown || {})[k] || {}).sort((a, b) => b[1] - a[1]).map(e => e[0]);
  if (!vals.length && manVal(c, k)) vals = [k === 'netWeight' ? kgUI(manVal(c, k)) : U(manVal(c, k))];
  return vals.join(' / ');
}
const DETAIL_COLS = MAN_FIELDS.filter(([k]) => k !== 'client');
/** Packing-list lines from Despacho combos (+ Packing Name from repGroups when available). */
const _pllCache = new WeakMap();
function packingListLines(c) {
  if (!c) return [];
  const hit = _pllCache.get(c);
  if (hit && hit.combos === c.combos && hit.rep === c.repGroups && hit.bd === c.breakdown) return hit.rows;
  const rows = [];
  for (const [k, boxes] of Object.entries(c.combos || {})) {
    const p = String(k).split('|');
    if (p[0] !== 'v2') continue;
    const n = Number(boxes) || 0;
    if (n <= 0) continue;
    rows.push({
      species: p[1] || '', variety: p[2] || '', netWeight: p[3] || '', packType: p[4] || '',
      label: p[5] || '', size: p[6] || '', category: p[7] || '', plant: '', boxes: n,
    });
  }
  // Enrich Packing Name (plant) from joint repGroups
  if (c.repGroups && Object.keys(c.repGroups).length) {
    const byKey = new Map();
    for (const [k, boxes] of Object.entries(c.repGroups)) {
      const p = String(k).split('|');
      if (p[0] !== 'r1') continue;
      const plant = p[3] || '', variety = p[4] || '', label = p[1] || '', packType = p[2] || '', size = p[6] || '';
      const key = [U(label), U(packType), U(variety), U(size)].join('|');
      if (!byKey.has(key)) byKey.set(key, { plant, boxes: 0 });
      byKey.get(key).boxes += Number(boxes) || 0;
      if (plant) byKey.get(key).plant = plant;
    }
    for (const r of rows) {
      const key = [U(r.label), U(r.packType), U(r.variety), U(r.size)].join('|');
      const hit = byKey.get(key);
      if (hit?.plant) r.plant = hit.plant;
    }
  }
  // Fallback: single Packing Name in breakdown
  const plants = Object.keys(c.breakdown?.plant || {});
  if (plants.length === 1) for (const r of rows) if (!r.plant) r.plant = plants[0];
  rows.sort((a, b) =>
    U(a.species).localeCompare(U(b.species))
    || U(a.variety).localeCompare(U(b.variety))
    || U(a.label).localeCompare(U(b.label))
    || bySize(a.size, b.size)
    || U(a.packType).localeCompare(U(b.packType)));
  _pllCache.set(c, { combos: c.combos, rep: c.repGroups, bd: c.breakdown, rows });
  return rows;
}
/** Packing Name (packing house) for this fruit in a container. Blank if unknown. */
const _packNameCache = new WeakMap();
function packingNameOfFruit(c, fruit) {
  if (!c) return '';
  const wantSz = U(fruit?.size || '');
  const wantVa = U(fruit?.variety || '');
  const wantLb = U(fruit?.label || '');
  const ck = wantSz + '\0' + wantVa + '\0' + wantLb;
  let bag = _packNameCache.get(c);
  if (!bag || bag.combos !== c.combos || bag.rep !== c.repGroups || bag.bd !== c.breakdown) {
    bag = { combos: c.combos, rep: c.repGroups, bd: c.breakdown, map: new Map() };
    _packNameCache.set(c, bag);
  }
  if (bag.map.has(ck)) return bag.map.get(ck);
  const counts = new Map();
  const add = (name, n) => {
    const t = String(name || '').trim();
    if (!t) return;
    counts.set(t, (counts.get(t) || 0) + (Number(n) || 1));
  };
  for (const r of packingListLines(c)) {
    if (wantSz && U(r.size) && U(r.size) !== wantSz) continue;
    if (wantVa && U(r.variety) && U(r.variety) !== wantVa) continue;
    if (wantLb && U(r.label) && U(r.label) !== wantLb) continue;
    add(r.plant, r.boxes);
  }
  if (!counts.size) {
    for (const pal of c.palletList || []) {
      const palSz = Object.keys(pal.by?.size || {});
      if (wantSz && palSz.length && !palSz.some(s => U(s) === wantSz)) continue;
      const palVa = Object.keys(pal.by?.variety || {});
      if (wantVa && palVa.length && !palVa.some(s => U(s) === wantVa)) continue;
      add(pal.plant || mapTopKey(pal.by?.plant), pal.boxes);
      for (const g of Object.values(pal.byGrower || {})) {
        add(g.plant && typeof g.plant === 'object' ? mapTopKey(g.plant) : g.plant, g.boxes);
      }
    }
  }
  let out = '';
  if (counts.size) {
    out = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(e => e[0]).join(' / ');
  } else {
    const plants = Object.keys(c.breakdown?.plant || {}).filter(Boolean);
    out = plants.length ? plants.join(' / ') : String(manVal(c, 'plant') || '').trim();
  }
  bag.map.set(ck, out);
  return out;
}
/** Cross-mix tip: Size→Variety+Label; Variety→Label+Size; Label→Size+Variety (% of that slice). */
function detailCrossTip(c, dim, value) {
  const lines = packingListLines(c);
  const hit = lines.filter(l => U(l[dim]) === U(value));
  const sub = hit.reduce((a, l) => a + l.boxes, 0);
  if (!sub) return `<b>${esc(value)}</b><div class="dnote">No box mix for this value in the packing list.</div>`;
  const titles = { size: 'Size (calibre)', variety: 'Variety', label: 'Label' };
  const others = dim === 'size' ? [['variety', 'Variety'], ['label', 'Label']]
    : dim === 'variety' ? [['label', 'Label'], ['size', 'Size (calibre)']]
    : [['size', 'Size (calibre)'], ['variety', 'Variety']];
  const block = (key, title) => {
    const map = new Map();
    for (const l of hit) {
      const name = l[key] || '—';
      map.set(name, (map.get(name) || 0) + l.boxes);
    }
    const ents = [...map.entries()].sort((a, b) => key === 'size' ? bySize(a[0], b[0]) : b[1] - a[1]);
    return `<div class="tip-same">${esc(title)}</div>
      <div class="tip-rank">${ents.map(([name, n]) => `<span></span><span>${esc(name)}</span><span>${fmtBoxes(n)} · ${Math.round(n / sub * 1000) / 10}%</span>`).join('')}</div>`;
  };
  return `<b>${esc(titles[dim] || dim)}: ${esc(value)}</b>
    <div class="dnote">${fmtBoxes(sub)} boxes in this slice · ${Math.round(sub / (c.totalBoxes || sub) * 1000) / 10}% of container</div>
    ${others.map(([k, t]) => block(k, t)).join('')}
    <div class="tip-hint">Click keeps this open · × to close</div>`;
}
/** JPEG packing list image (Gesex + Fruit Color logos), for chat paste. */
async function packingListCanvas(c) {
  const [gesex, fc] = await logos();
  const rows = packingListLines(c);
  const S = 2;
  const NAVY = '#0e3a6b', INK = '#1d2733', GREY = '#6b7785', LINE = '#d5dbe3', ZEBRA = '#f3f6fa';
  const FONT = '"Segoe UI", "IBM Plex Sans", Arial, sans-serif';
  const headers = ['Species', 'Variety', 'Label', 'Category', 'Packing Type', 'Packing Name', 'Size', 'Boxes', '%'];
  const total = rows.reduce((a, r) => a + r.boxes, 0) || c.totalBoxes || 1;
  const data = rows.map(r => [
    r.species || '—', r.variety || '—', r.label || '—', r.category || '—',
    r.packType || '—', r.plant || '—', r.size || '—',
    fmtBoxes(r.boxes), `${Math.round(r.boxes / total * 1000) / 10}%`,
  ]);
  const m = document.createElement('canvas').getContext('2d');
  m.font = `600 11px ${FONT}`;
  const hw = headers.map(t => m.measureText(t).width);
  m.font = `12px ${FONT}`;
  const cw = headers.map((t, i) => Math.ceil(Math.max(hw[i], ...data.map(r => m.measureText(String(r[i] ?? '')).width), 36) + 16));
  const pad = 22, rowH = 24, headH = 28;
  const tableW = cw.reduce((a, b) => a + b, 0);
  const logoH = 46;
  const gW = gesex ? gesex.naturalWidth * logoH / gesex.naturalHeight : 0;
  const fW = fc ? fc.width * logoH / fc.height : 0;
  const title = 'PACKING LIST';
  const sub = [
    c.containerNo || '—',
    c.vesselCode ? `Cod Nave ${c.vesselCode}` : '',
    c.vesselName || '',
    c.client || '',
    `${fmtBoxes(c.totalBoxes || total)} boxes`,
  ].filter(Boolean).join(' · ');
  const W = Math.max(tableW, 420 + gW + fW) + pad * 2;
  const top = pad + logoH + 14;
  const H = top + 8 + headH + rowH * Math.max(data.length, 1) + 36 + pad;
  const cv = document.createElement('canvas');
  cv.width = W * S; cv.height = H * S;
  const x = cv.getContext('2d');
  x.scale(S, S);
  x.fillStyle = '#fff';
  x.fillRect(0, 0, W, H);
  x.fillStyle = NAVY;
  x.font = `700 20px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText(title, pad, pad + 20);
  x.fillStyle = GREY;
  x.font = `13px ${FONT}`;
  x.fillText(sub, pad, pad + 42);
  let lx = W - pad;
  if (fc) { lx -= fW; x.drawImage(fc, lx, pad, fW, logoH); lx -= 14; }
  if (gesex) { lx -= gW; x.drawImage(gesex, lx, pad, gW, logoH); }
  x.fillStyle = NAVY;
  x.fillRect(pad, top - 4, W - pad * 2, 3);
  let y = top + 4, cx = pad;
  x.fillStyle = NAVY;
  x.fillRect(pad, y, tableW, headH);
  x.font = `600 11px ${FONT}`;
  x.fillStyle = '#fff';
  x.textBaseline = 'middle';
  headers.forEach((t, i) => { x.fillText(t, cx + 8, y + headH / 2); cx += cw[i]; });
  y += headH;
  x.font = `12px ${FONT}`;
  if (!data.length) {
    x.fillStyle = GREY;
    x.fillText('No packing-list lines for this container.', pad + 10, y + rowH / 2);
    y += rowH;
  } else {
    data.forEach((r, ri) => {
      if (ri % 2) { x.fillStyle = ZEBRA; x.fillRect(pad, y, tableW, rowH); }
      cx = pad;
      r.forEach((v, i) => {
        const isNum = i >= r.length - 2;
        x.fillStyle = INK;
        x.font = `${isNum ? '600 ' : ''}12px ${FONT}`;
        if (isNum) {
          x.textAlign = 'right';
          x.fillText(String(v), cx + cw[i] - 8, y + rowH / 2);
          x.textAlign = 'left';
        } else x.fillText(String(v), cx + 8, y + rowH / 2);
        cx += cw[i];
      });
      y += rowH;
    });
  }
  x.strokeStyle = LINE;
  x.lineWidth = 1;
  for (let i = 0; i <= data.length; i++) {
    const yy = top + 4 + headH + i * rowH + 0.5;
    x.beginPath(); x.moveTo(pad, yy); x.lineTo(pad + tableW, yy); x.stroke();
  }
  cx = pad;
  for (let i = 0; i <= cw.length; i++) {
    const xx = Math.round(cx) + 0.5;
    x.beginPath(); x.moveTo(xx, top + 4); x.lineTo(xx, y); x.stroke();
    cx += cw[i] || 0;
  }
  x.fillStyle = GREY;
  x.font = `11px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText(`${data.length} line${data.length === 1 ? '' : 's'} · ${fmt(todayISO())}`, pad, y + 22);
  return cv;
}
async function copyPackingListImage(c) {
  const rows = packingListLines(c);
  if (!rows.length) {
    toast('No packing list lines. Upload the Despacho for this container first.', true);
    return;
  }
  const cv = await packingListCanvas(c);
  const pngBlob = await new Promise(r => cv.toBlob(r, 'image/png'));
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    toast(`Copied packing list (${rows.length} lines) — paste in chat.`);
  } catch {
    const jpgBlob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.92));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(jpgBlob || pngBlob);
    a.download = `Packing List ${c.containerNo || c.vesselCode || ''} ${todayISO()}.jpg`.replace(/\s+/g, ' ').trim();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`Saved packing list JPEG (${rows.length} lines) to Downloads.`);
  }
}
function detailHTML(c) {
  const b = c.breakdown || {};
  const head = `<div class="dhead"><span>Container <b>${esc(c.containerNo)}</b></span><span>Vessel <b>${esc(c.vesselName)}</b></span>
    <span>Total boxes <b>${c.totalBoxes ? fmtBoxes(c.totalBoxes) : '—'}</b></span><span>Pallets in file <b>${c.palletsInFile || '—'}</b></span>
    <span>Thermographs <b>${(c.thermos || []).length ? c.thermos.map(t => esc(t.code) + (t.pallet ? ` <small>(pallet ${esc(t.pallet)})</small>` : '')).join(' · ') : '—'}</b></span></div>`;
  const total = c.totalBoxes || 1;
  const has = k => Object.keys(b[k] || {}).length > 0;
  const CROSS = new Set(['size', 'variety', 'label']);
  const lines = k => Object.entries(b[k] || {}).sort((x, y) => y[1] - x[1]).map(([name, n]) => {
    const cross = CROSS.has(k);
    return `<div class="dline${cross ? ' d-x' : ''}"${cross ? ` data-ddim="${esc(k)}" data-dval="${esc(name)}" data-dkey="${esc(c.key)}" title="Click to see mix %"` : ''}><span title="${esc(name)}">${esc(name)}</span><span>${fmtBoxes(n)}</span><span class="pct">${Math.round(n / total * 100)}%</span></div><div class="dbar" style="width:${n / total * 100}%"></div>`;
  }).join('');
  // File data OR editable empty slot (same Species/Variety look). Client name always editable.
  const fileOrEdit = (k, title, opts = {}) => {
    if (has(k)) {
      const tip = opts.tipClass ? ` class="${[opts.dsub ? 'dsub' : '', opts.tipClass].filter(Boolean).join(' ')}" data-tip="${esc(opts.tip || '')}"` : (opts.dsub ? ' class="dsub"' : '');
      return `<h4${tip}>${esc(title)}</h4>${lines(k)}`;
    }
    return manEditSection(c, k, title, opts);
  };
  const clientBlock = `<div>${manEditSection(c, 'client', 'Client name')}</div>`;
  const marketBlock = manHasFileData(c, 'market') || manVal(c, 'market') || !state.viewOnly
    ? `<div>${manHasFileData(c, 'market')
      ? `<h4>Market</h4>${[...new Set(Object.keys(c.cmp || {}).filter(k => k.startsWith('c1|')).map(k => k.split('|')[1]).filter(Boolean))].map(m => `<div class="dline"><span>${esc(m)}</span></div><div class="dbar" style="width:40%"></div>`).join('')}`
      : manEditSection(c, 'market', 'Market')}</div>`
    : '';
  const categoryBlock = has('category')
    ? `<div><h4>Category</h4>${lines('category')}</div>`
    : `<div>${manEditSection(c, 'category', 'Category')}</div>`;
  // V79 · Packing Type = box/weight; Packing Name = packing house
  // V152 · View pallets + Representative Samples sit on the right (not mid-grid)
  const groups = [['species', 'Species'], ['variety', 'Variety'], ['label', 'Label'], ['grower', 'Grower'], ['netWeight', 'Net Weight'], ['packType', 'Packing Type'], ['plant', 'Packing Name'], ['size', 'Size']];
  const blocks = groups.map(([k, t]) => {
    if (k === 'netWeight') {
      const cold = (c.coldTreatment === 'YES' || c.coldTreatment === 'NO') ? c.coldTreatment : '';
      const nw = fileOrEdit('netWeight', t);
      const env = fileOrEdit('packaging', 'Cod. Envop', { dsub: true, tipClass: 'envop-h', tip: ENVOP_TIP });
      return `<div>${nw}${env}${cold ? `<h4 class="dsub">Cold treatment</h4><div class="dline cold-t ${cold === 'YES' ? 'yes' : 'no'}"><span><b>${cold}</b></span></div>` : ''}</div>`;
    }
    if (k === 'packType' || k === 'plant') return `<div>${fileOrEdit(k, t)}</div>`;
    return has(k) ? `<div><h4>${t}</h4>${lines(k)}</div>` : '';
  }).join('');
  const hasPallets = (c.palletList || []).length > 0;
  const hasRep = !!(c.repGroups && Object.keys(c.repGroups).length) || !!(c.combos && Object.keys(c.combos).length);
  const hasPackJpeg = packingListLines(c).length > 0;
  const acts = (hasPallets || hasRep || hasPackJpeg) ? `<div class="dacts">
    ${hasPackJpeg ? `<button type="button" class="btn hot" data-packjpeg="${esc(c.key)}">JPEG Packing List</button>` : ''}
    ${hasPallets ? `<button type="button" class="btn ghost" data-pallets="${esc(c.key)}">View pallets</button>` : ''}
    ${hasRep ? `<button type="button" class="btn hot" data-repsamples="${esc(c.key)}">Representative Samples</button>` : ''}
  </div>` : '';
  const noDetail = !c.breakdown ? '<div class="dnote">No box detail yet. Upload the Despacho file that includes this container to see boxes by species, variety, label, grower, packaging and packing type.</div>' : '';
  return `<tr class="detail"><td colspan="${trackingCols().length + (state.delReg ? 1 : 0)}">${head}<div class="dgrid">${clientBlock}${marketBlock}${categoryBlock}${blocks}</div>${acts}${noDetail}</td></tr>`;
}
// ---------- V152 · Representative Samples (inspection: most representative box groups) ----------
const REP_DIMS = [
  { k: 'label', t: 'Label' },
  { k: 'packType', t: 'Packing Type' },
  { k: 'plant', t: 'Packing Name' },
  { k: 'variety', t: 'Variety' },
  { k: 'grower', t: 'Grower' },
  { k: 'size', t: 'Size' },
];
function bdUniqueVal(c, k) {
  const e = Object.entries(c.breakdown?.[k] || {}).filter(([v, n]) => String(v || '').trim() && (Number(n) || 0) > 0);
  return e.length === 1 ? String(e[0][0]).trim() : '';
}
function mapTopKey(map) {
  let best = '', n = -1;
  for (const [k, v] of Object.entries(map || {})) {
    const x = Number(v) || 0;
    if (x > n && String(k).trim()) { n = x; best = k; }
  }
  return best;
}
function mergeRepRow(map, row) {
  const key = ['r1', row.label || '', row.packType || '', row.plant || '', row.variety || '', row.grower || '', row.size || ''].join('|');
  if (!map.has(key)) map.set(key, { ...row, boxes: 0, pallets: { ...(row.pallets || {}) } });
  const g = map.get(key);
  g.boxes += Number(row.boxes) || 0;
  for (const [pn, bn] of Object.entries(row.pallets || {})) g.pallets[pn] = (g.pallets[pn] || 0) + (Number(bn) || 0);
}
/** Rebuild joint groups from Tracking pallets (grower / packing type / size on each pallet). */
function repLinesFromPallets(c) {
  const plant = bdUniqueVal(c, 'plant');
  const map = new Map();
  for (const pal of c.palletList || []) {
    const palNo = String(pal.n || '');
    const palPack = mapTopKey(pal.by?.packType);
    const bg = pal.byGrower && Object.keys(pal.byGrower).length
      ? pal.byGrower
      : (pal.by?.grower && Object.keys(pal.by.grower).length
        ? Object.fromEntries(Object.entries(pal.by.grower).map(([g, boxes]) => [g, {
          boxes, size: pal.by.size, variety: pal.by.variety, label: pal.by.label, packType: pal.by.packType,
        }]))
        : null);
    const chunks = bg
      ? Object.entries(bg)
      : [['', {
        boxes: pal.boxes,
        size: pal.by?.size,
        variety: pal.by?.variety || (pal.variety ? { [pal.variety]: pal.boxes } : {}),
        label: pal.by?.label || (pal.label ? { [pal.label]: pal.boxes } : {}),
        packType: pal.by?.packType,
      }]];
    for (const [grower, g] of chunks) {
      const sizes = Object.entries(g.size || {}).filter(([, n]) => (Number(n) || 0) > 0);
      const list = sizes.length ? sizes : [['', Number(g.boxes) || Number(pal.boxes) || 0]];
      const variety = mapTopKey(g.variety) || pal.variety || '';
      const label = mapTopKey(g.label) || pal.label || '';
      const packType = palPack || mapTopKey(g.packType) || '';
      for (const [size, boxes] of list) {
        const n = Number(boxes) || 0;
        if (n <= 0) continue;
        mergeRepRow(map, {
          label, packType, plant: plant || '', variety, grower: grower || '', size,
          boxes: n, pallets: palNo ? { [palNo]: n } : {},
        });
      }
    }
  }
  return [...map.values()];
}
function fillRepLineFromTracking(c, row) {
  const next = { ...row, pallets: { ...(row.pallets || {}) } };
  if (!String(next.plant || '').trim()) next.plant = bdUniqueVal(c, 'plant');
  if (!String(next.grower || '').trim()) next.grower = bdUniqueVal(c, 'grower');
  if (!String(next.packType || '').trim()) {
    const one = bdUniqueVal(c, 'packType');
    if (one) next.packType = one;
    else {
      const hits = [];
      for (const [k] of Object.entries(c.combos || {})) {
        const p = String(k).split('|');
        if (p[0] !== 'v2') continue;
        if (String(p[2] || '').trim().toUpperCase() !== String(next.variety || '').trim().toUpperCase()) continue;
        if (String(p[5] || '').trim().toUpperCase() !== String(next.label || '').trim().toUpperCase()) continue;
        if (String(p[6] || '').trim().toUpperCase() !== String(next.size || '').trim().toUpperCase()) continue;
        if (p[4]) hits.push(p[4]);
      }
      const uniq = [...new Set(hits.filter(Boolean))];
      if (uniq.length === 1) next.packType = uniq[0];
    }
  }
  return next;
}
function hasRepDim(row, k) { return !!String(row?.[k] || '').trim(); }
/** Lines for samples: Tracking joint groups, else pallets (grower/packing), else combos. Always fill fields that Tracking already shows. */
function repLinesOf(c) {
  const pals = c.repPallets || {};
  const fromRep = [];
  if (c.repGroups && Object.keys(c.repGroups).length) {
    for (const [k, boxes] of Object.entries(c.repGroups)) {
      const p = String(k).split('|');
      if (p[0] !== 'r1') continue;
      const n = Number(boxes) || 0;
      if (n <= 0) continue;
      fromRep.push({
        label: p[1] || '', packType: p[2] || '', plant: p[3] || '', variety: p[4] || '', grower: p[5] || '', size: p[6] || '',
        boxes: n, pallets: { ...(pals[k] || {}) },
      });
    }
  }
  const fromPallets = (c.palletList || []).length ? repLinesFromPallets(c) : [];
  const fromCombos = [];
  for (const [k, boxes] of Object.entries(c.combos || {})) {
    const p = String(k).split('|');
    if (p[0] !== 'v2') continue;
    const n = Number(boxes) || 0;
    if (n <= 0) continue;
    fromCombos.push({ label: p[5] || '', packType: p[4] || '', plant: '', variety: p[2] || '', grower: '', size: p[6] || '', boxes: n, pallets: {} });
  }
  const growerIn = arr => arr.some(r => hasRepDim(r, 'grower'));
  const packIn = arr => arr.some(r => hasRepDim(r, 'packType') || hasRepDim(r, 'plant'));
  let lines;
  if (fromRep.length && (growerIn(fromRep) || (packIn(fromRep) && !growerIn(fromPallets)))) lines = fromRep;
  else if (fromPallets.length && (growerIn(fromPallets) || packIn(fromPallets))) lines = fromPallets;
  else if (fromRep.length) lines = fromRep;
  else lines = fromCombos;
  return lines.map(r => fillRepLineFromTracking(c, r));
}
function buildRepGroups(lines, activeKeys) {
  const map = new Map();
  for (const row of lines) {
    const parts = REP_DIMS.filter(d => activeKeys.has(d.k)).map(d => row[d.k] || '—');
    const key = parts.join(' · ');
    if (!map.has(key)) {
      map.set(key, {
        key, parts, boxes: 0, pallets: {},
        dims: Object.fromEntries(REP_DIMS.filter(d => activeKeys.has(d.k)).map(d => [d.k, row[d.k] || '—'])),
      });
    }
    const g = map.get(key);
    g.boxes += row.boxes;
    for (const [pn, bn] of Object.entries(row.pallets || {})) g.pallets[pn] = (g.pallets[pn] || 0) + (Number(bn) || 0);
  }
  const total = [...map.values()].reduce((a, g) => a + g.boxes, 0) || 1;
  return [...map.values()]
    .map(g => ({ ...g, pct: g.boxes / total * 100, share: g.boxes / total }))
    .sort((a, b) => b.boxes - a.boxes || a.key.localeCompare(b.key));
}
/** Top N groups; if several tie for the last slot(s), return them as optional. */
function pickRepSamples(sorted, n) {
  const want = Math.max(0, Math.floor(Number(n) || 0));
  if (!want || !sorted.length) return { definite: [], optional: [], slotsLeft: 0 };
  if (sorted.length <= want) return { definite: sorted.slice(), optional: [], slotsLeft: 0 };
  const cutoff = sorted[want - 1].boxes;
  const definite = sorted.filter(g => g.boxes > cutoff);
  const tied = sorted.filter(g => g.boxes === cutoff);
  const slotsLeft = want - definite.length;
  if (tied.length <= slotsLeft) return { definite: [...definite, ...tied], optional: [], slotsLeft: 0 };
  return { definite, optional: tied, slotsLeft };
}
function repPalletPanel(g) {
  if (!g) {
    return `<div class="rep-pal" id="repPalDetail"><p class="dnote">Click a group row to see which pallet numbers carry those boxes.</p></div>`;
  }
  const list = Object.entries(g.pallets || {})
    .filter(([, n]) => (Number(n) || 0) > 0)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true }));
  if (!list.length) {
    return `<div class="rep-pal" id="repPalDetail"><div class="rep-pal-h">Pallets for selected group</div>
      <p class="dnote">No pallet numbers linked to this group yet. Re-upload the Despacho / packing list (V154+) or wait for history backfill.</p>
      <p class="dnote muted">${esc(g.key)}</p></div>`;
  }
  const chips = list.map(([n, boxes]) =>
    `<span class="rep-pal-chip" title="${esc(String(boxes))} boxes"><b>${esc(String(n))}</b><small>${fmtBoxes(boxes)}</small></span>`
  ).join('');
  return `<div class="rep-pal" id="repPalDetail"><div class="rep-pal-h">Pallets for this group · ${list.length} pallet${list.length === 1 ? '' : 's'} · ${fmtBoxes(g.boxes)} boxes
    <span class="rep-pal-sub">${esc(g.key)}</span></div>
    <div class="rep-pal-list">${chips}</div></div>`;
}
/** Canvas image of Representative Samples “Take 1 box” rows (for clipboard / chat paste). */
async function repSamplesCanvas(c, takeRows, opts = {}) {
  const [gesex, fc] = await logos();
  const S = 2;
  const NAVY = '#0e3a6b', INK = '#1d2733', GREY = '#6b7785', LINE = '#d5dbe3', ZEBRA = '#f3f6fa', TEAL = '#0d7a5f';
  const FONT = '"Segoe UI", "IBM Plex Sans", Arial, sans-serif';
  const dimCols = (opts.dimCols || REP_DIMS).filter(d => (opts.activeKeys || new Set(REP_DIMS.map(x => x.k))).has(d.k));
  const headers = ['#', ...dimCols.map(d => d.t), 'Boxes', '%', 'Take'];
  const data = takeRows.map((g, i) => [
    String(i + 1),
    ...dimCols.map(d => String(g.dims?.[d.k] || '—')),
    fmtBoxes(g.boxes),
    `${g.pct.toFixed(2)}%`,
    'Take 1 box',
  ]);
  const m = document.createElement('canvas').getContext('2d');
  m.font = `600 12px ${FONT}`;
  const hw = headers.map(t => m.measureText(t).width);
  m.font = `13px ${FONT}`;
  const cw = headers.map((t, i) => Math.ceil(Math.max(hw[i], ...data.map(r => m.measureText(String(r[i] ?? '')).width), i === 0 ? 24 : 48) + 18));
  const pad = 22, rowH = 28, headH = 30;
  const tableW = cw.reduce((a, b) => a + b, 0);
  const logoH = 28;
  const gW = gesex ? gesex.naturalWidth * logoH / gesex.naturalHeight : 0;
  const fW = fc ? fc.width * logoH / fc.height : 0;
  const logoGap = 8;
  const logosW = (gW ? gW : 0) + (gW && fW ? logoGap : 0) + (fW ? fW : 0);
  const title = 'REPRESENTATIVE SAMPLES';
  const sub = [
    c.containerNo || '—',
    c.vesselCode ? `Cod Nave ${c.vesselCode}` : '',
    c.vesselName || '',
    c.client || '',
    `${fmtBoxes(opts.totalBoxes || takeRows.reduce((a, g) => a + g.boxes, 0))} boxes in container`,
    opts.takeN ? `Sample size ${opts.takeN}` : '',
  ].filter(Boolean).join(' · ');
  m.font = `700 20px ${FONT}`;
  const titleW = m.measureText(title).width;
  m.font = `13px ${FONT}`;
  const subW = m.measureText(sub).width;
  const textW = Math.max(titleW, subW);
  const headerNeed = textW + (logosW ? 20 + logosW : 0);
  const W = Math.max(tableW, headerNeed, 360) + pad * 2;
  const top = pad + Math.max(logoH, 44) + 12;
  const H = top + 8 + headH + rowH * Math.max(data.length, 1) + 36 + pad;
  const cv = document.createElement('canvas');
  cv.width = W * S; cv.height = H * S;
  const x = cv.getContext('2d');
  x.scale(S, S);
  x.fillStyle = '#fff';
  x.fillRect(0, 0, W, H);
  x.fillStyle = NAVY;
  x.font = `700 20px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText(title, pad, pad + 20);
  x.fillStyle = GREY;
  x.font = `13px ${FONT}`;
  x.fillText(sub, pad, pad + 42);
  let lx = W - pad;
  if (fc) { lx -= fW; x.drawImage(fc, lx, pad, fW, logoH); lx -= logoGap; }
  if (gesex) { lx -= gW; x.drawImage(gesex, lx, pad, gW, logoH); }
  x.fillStyle = NAVY;
  x.fillRect(pad, top - 4, W - pad * 2, 3);
  let y = top + 4, cx = pad;
  x.fillStyle = NAVY;
  x.fillRect(pad, y, tableW, headH);
  x.font = `600 12px ${FONT}`;
  x.fillStyle = '#fff';
  x.textBaseline = 'middle';
  headers.forEach((t, i) => { x.fillText(t, cx + 9, y + headH / 2); cx += cw[i]; });
  y += headH;
  x.font = `13px ${FONT}`;
  if (!data.length) {
    x.fillStyle = GREY;
    x.fillText('No “Take 1 box” rows for this sample size.', pad + 10, y + rowH / 2);
    y += rowH;
  } else {
    data.forEach((r, ri) => {
      if (ri % 2) { x.fillStyle = ZEBRA; x.fillRect(pad, y, tableW, rowH); }
      cx = pad;
      r.forEach((v, i) => {
        const isTake = i === r.length - 1;
        const isNum = i >= r.length - 3 && i < r.length - 1;
        x.fillStyle = isTake ? TEAL : INK;
        x.font = `${isTake || isNum ? '600 ' : ''}13px ${FONT}`;
        if (isNum) {
          x.textAlign = 'right';
          x.fillText(String(v), cx + cw[i] - 10, y + rowH / 2);
          x.textAlign = 'left';
        } else x.fillText(String(v), cx + 9, y + rowH / 2);
        cx += cw[i];
      });
      y += rowH;
    });
  }
  x.strokeStyle = LINE;
  x.lineWidth = 1;
  for (let i = 0; i <= data.length; i++) {
    const yy = top + 4 + headH + i * rowH + 0.5;
    x.beginPath(); x.moveTo(pad, yy); x.lineTo(pad + tableW, yy); x.stroke();
  }
  cx = pad;
  for (let i = 0; i <= cw.length; i++) {
    const xx = Math.round(cx) + 0.5;
    x.beginPath(); x.moveTo(xx, top + 4); x.lineTo(xx, y); x.stroke();
    cx += cw[i] || 0;
  }
  x.fillStyle = GREY;
  x.font = `11px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText(`${data.length} sample box${data.length === 1 ? '' : 'es'} · ${fmt(todayISO())}`, pad, y + 22);
  return cv;
}
async function copyRepSamplesImage(c, takeRows, opts = {}) {
  const cv = await repSamplesCanvas(c, takeRows, opts);
  // Clipboard prefers PNG; JPEG download fallback for phones that cannot copy images
  const pngBlob = await new Promise(r => cv.toBlob(r, 'image/png'));
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return 'copied';
  } catch {
    const jpgBlob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.92));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(jpgBlob || pngBlob);
    a.download = `Representative Samples ${c.containerNo || c.vesselCode || ''} ${todayISO()}.jpg`.replace(/\s+/g, ' ').trim();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return 'saved';
  }
}
function openRepSamples(c) {
  closeBoxes();
  unpinTip();
  const lines = repLinesOf(c);
  if (!lines.length) {
    toast('No box detail for samples. Re-upload the Despacho / packing list for this container.', true);
    return;
  }
  const dimHas = k => lines.some(r => hasRepDim(r, k)) || Object.keys(c.breakdown?.[k] || {}).some(v => String(v || '').trim());
  const active = new Set(REP_DIMS.filter(d => dimHas(d.k)).map(d => d.k));
  if (!active.size) REP_DIMS.forEach(d => active.add(d.k));
  let takeN = 5;
  let selectedKey = '';
  const tickets = new Set();
  let ticketSig = '';
  const box = document.createElement('div');
  box.className = 'opbox wide repsamp full';
  document.body.appendChild(box);
  document.body.classList.add('rep-open');
  const close = () => { document.body.classList.remove('rep-open'); box.remove(); };
  const currentTakeRows = () => {
    const groups = buildRepGroups(lines, active);
    return groups.filter(g => tickets.has(g.key));
  };
  const paint = () => {
    const groups = buildRepGroups(lines, active);
    if (selectedKey && !groups.some(g => g.key === selectedKey)) selectedKey = '';
    const total = groups.reduce((a, g) => a + g.boxes, 0);
    const pick = pickRepSamples(groups, takeN);
    const defKeys = new Set(pick.definite.map(g => g.key));
    const optKeys = new Set(pick.optional.map(g => g.key));
    const sig = `${takeN}|${[...active].sort().join(',')}|${groups.map(g => g.key).join('||')}`;
    if (sig !== ticketSig) {
      ticketSig = sig;
      tickets.clear();
      for (const g of pick.definite) tickets.add(g.key);
    }
    const chips = REP_DIMS.map(d => {
      const on = active.has(d.k);
      const missing = !dimHas(d.k);
      return `<button type="button" class="chip ${on ? 'on' : ''} ${missing ? 'off' : ''}" data-repdim="${d.k}" ${missing ? 'title="This container has no ' + esc(d.t) + ' in Tracking"' : ''}>${esc(d.t)}</button>`;
    }).join('');
    const headCells = [...REP_DIMS.filter(d => active.has(d.k)).map(d => `<th>${esc(d.t)}</th>`), '<th>Boxes</th><th>%</th><th>Of sample</th><th>Take</th>'].join('');
    const rows = groups.map((g, i) => {
      const ofN = takeN ? g.share * takeN : 0;
      let take = '·';
      let cls = '';
      if (defKeys.has(g.key)) { take = 'Take 1 box'; cls = 'rep-take'; }
      else if (optKeys.has(g.key)) { take = `Could take 1 (tie · ${pick.slotsLeft} slot${pick.slotsLeft === 1 ? '' : 's'})`; cls = 'rep-opt'; }
      if (tickets.has(g.key)) cls += ' rep-ticked';
      if (selectedKey === g.key) cls += ' rep-sel';
      const palN = Object.keys(g.pallets || {}).length;
      const on = tickets.has(g.key);
      return `<tr class="${cls}" data-repkey="${esc(g.key)}" title="Click to see pallet numbers${palN ? ` (${palN})` : ''}"><td class="rep-ticket-cell"><button type="button" class="rep-ticket ${on ? 'on' : ''}" data-repticket="${esc(g.key)}" title="Include in Copy JPEG" aria-pressed="${on ? 'true' : 'false'}">${on ? '☑' : '☐'}</button></td><td class="rep-r">${i + 1}</td>${g.parts.map(p => `<td title="${esc(p)}">${esc(p)}</td>`).join('')}
        <td class="num">${fmtBoxes(g.boxes)}</td><td class="num">${g.pct.toFixed(2)}%</td><td class="num">${ofN.toFixed(3)}</td><td class="rep-take-cell">${esc(take)}</td></tr>`;
    }).join('');
    const summary = pick.optional.length
      ? `Take <b>1 box</b> from each of <b>${pick.definite.length}</b> clear top group${pick.definite.length === 1 ? '' : 's'}; then choose <b>${pick.slotsLeft}</b> more from the <b>${pick.optional.length}</b> tied groups (${fmtBoxes(pick.optional[0]?.boxes || 0)} boxes each). Ticket the rows you want in Copy JPEG.`
      : `Take <b>1 box</b> from each of the <b>${pick.definite.length}</b> most representative group${pick.definite.length === 1 ? '' : 's'}. Ticket the rows you want in Copy JPEG.`;
    const sel = groups.find(g => g.key === selectedKey);
    box.innerHTML = `<div class="op-head rep-head">
      <span class="rep-head-title">Representative Samples · ${esc(c.containerNo || c.vesselCode)} · ${fmtBoxes(total)} boxes</span>
      <span class="rep-head-actions">
        <button type="button" class="tip-x" data-a="close" aria-label="Close">×</button>
      </span>
    </div>
      <p class="dnote">Groups with the same active fields below. Turn a chip off to regroup without that column. Click a row to see its pallet numbers. Ticket (left of #) marks rows for Copy JPEG. Packing Type, Packing Name and Grower come from Tracking whenever that container has them.</p>
      <div class="rep-dims-row">
        <div class="chips rep-dims">${chips}</div>
        <button type="button" class="btn hot rep-copyjpeg" data-a="copyjpeg" title="Copy ticketed rows as an image for chat">Copy JPEG</button>
      </div>
      <label class="rep-n">Boxes to take <input type="number" id="repTakeN" min="1" max="50" value="${takeN}"></label>
      <p class="dnote rep-sum">${summary}</p>
      <div class="rep-wrap"><table class="rep-t">
        <thead><tr><th class="rep-ticket-h" title="Include in Copy JPEG">Ticket</th><th>#</th>${headCells}</tr></thead>
        <tbody>${rows || '<tr><td colspan="20">No groups</td></tr>'}</tbody>
      </table></div>
      ${repPalletPanel(sel)}
      <div class="op-foot"><button type="button" class="btn ghost" data-a="close">Close</button></div>`;
    place();
  };
  const place = () => {
    box.style.top = '0';
    box.style.left = '0';
    box.style.right = '0';
    box.style.bottom = '0';
    box.style.width = '100vw';
    box.style.maxWidth = 'none';
    box.style.height = '100vh';
    box.style.maxHeight = 'none';
  };
  paint();
  box.addEventListener('click', async e => {
    if (e.target.closest('[data-a="close"]') || e.target.closest('.tip-x')) { close(); return; }
    if (e.target.closest('[data-a="copyjpeg"]')) {
      e.preventDefault();
      const takeRows = currentTakeRows();
      if (!takeRows.length) { toast('Ticket at least one row to copy as image.', true); return; }
      const total = buildRepGroups(lines, active).reduce((a, g) => a + g.boxes, 0);
      try {
        const how = await copyRepSamplesImage(c, takeRows, { activeKeys: new Set(active), dimCols: REP_DIMS, takeN, totalBoxes: total });
        toast(how === 'copied'
          ? `Copied ${takeRows.length} Take 1 box row${takeRows.length === 1 ? '' : 's'} as image — paste in chat.`
          : `Saved JPEG with ${takeRows.length} Take 1 box row${takeRows.length === 1 ? '' : 's'} (Downloads).`);
      } catch (err) {
        toast(err.message || 'Could not copy image.', true);
      }
      return;
    }
    const tick = e.target.closest('[data-repticket]');
    if (tick) {
      e.preventDefault();
      e.stopPropagation();
      const k = tick.getAttribute('data-repticket') || '';
      if (tickets.has(k)) tickets.delete(k); else tickets.add(k);
      paint();
      return;
    }
    const dim = e.target.closest('[data-repdim]');
    if (dim) {
      const k = dim.dataset.repdim;
      if (active.has(k)) {
        if (active.size <= 1) { toast('Keep at least one field.', true); return; }
        active.delete(k);
      } else active.add(k);
      paint();
      return;
    }
    const tr = e.target.closest('tr[data-repkey]');
    if (tr) {
      const k = tr.getAttribute('data-repkey') || '';
      selectedKey = selectedKey === k ? '' : k;
      paint();
    }
  });
  box.addEventListener('change', e => {
    if (e.target.id === 'repTakeN') {
      takeN = Math.max(1, Math.min(50, Number(e.target.value) || 5));
      paint();
      const inp = box.querySelector('#repTakeN');
      if (inp) { inp.focus(); inp.select(); }
    }
  });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
}

// V16 · Pallets box: every pallet of the container; hovering a number shows its boxes and, only if it has one, its thermograph
const PALLET_DIMS = [['size', 'Size'], ['label', 'Label'], ['variety', 'Variety'], ['packType', 'Packing Type'], ['grower', 'Grower']];
function thermoCopyRow(code, c, extra = '') {
  const job = thermoJobFor(code, c);
  const pct = job ? Math.round(job.progress || 0) : null;
  const busy = job && (job.status === 'queued' || job.status === 'running');
  const done = job && job.status === 'ready';
  const err = job && job.status === 'error';
  const label = busy ? `Download Thermograph ${pct}%` : done ? 'Download Thermograph 100%' : err ? 'Retry Thermograph' : 'Download Thermograph';
  const t = isAir(c) ? 'A' : 'M';
  // Frigga download only on a PC running the server (not github.io / phone link)
  const dl = isRemoteHost() ? '' : `<button type="button" class="btn hot tip-thermo-dl ${busy ? 'busy' : ''} ${done ? 'done' : ''} ${err ? 'err' : ''}"
      data-thermo="${esc(code)}" data-vessel="${esc(c.vesselCode || '')}" data-transport="${t}"
      ${busy ? 'disabled' : ''}>${esc(label)}</button>`;
  return `<span class="tip-th-row">Code: <b>${esc(code)}</b>${extra}
    <button type="button" class="btn ghost tip-copy" data-copy="${esc(code)}">Copy Code</button>
    ${dl}</span>`;
}
function palletTip(p, c) {
  const secs = PALLET_DIMS.map(([k, t]) => {
    let e = Object.entries((p.by || {})[k] || {}).sort((x, y) => k === 'size' ? bySize(x[0], y[0]) : y[1] - x[1]);
    if (!e.length && k === 'packType' && manVal(c, k)) e = [[U(manVal(c, k)), p.boxes]];     // written by hand when the file does not bring it
    return e.length ? `<div class="tip-same">${t}</div><div class="pal-tip">${e.map(([name, n]) => `<span>${esc(name)}</span><span>${fmtBoxes(n)}</span>`).join('')}</div>` : '';
  }).join('');
  const th = (p.thermos || []).length
    ? `<div class="tip-same">Thermograph Available</div><div class="tip-th">${p.thermos.map(code => thermoCopyRow(code, c)).join('')}</div>`
    : '';
  return `<b>Pallet ${esc(p.n)} · ${fmtBoxes(p.boxes)} boxes</b><div class="tip-hint">Click keeps this open · × to close</div>${secs}${th}`;
}
function openPallets(btn, c) {
  closeBoxes();
  unpinTip();
  const list = [...c.palletList].sort((a, b) => String(a.n).localeCompare(String(b.n), undefined, { numeric: true }));
  const thNote = (c.thermos || []).length
    ? `<div class="dnote tip-th">Thermograph Available · ${(c.thermos || []).map(t =>
        thermoCopyRow(t.code, c, t.pallet ? ` <small>(pallet ${esc(t.pallet)})</small>` : '')
      ).join('')}</div>`
    : `<div class="dnote">No thermographs in the Despacho for this container.</div>`;
  const box = document.createElement('div'); box.className = 'opbox pallets';
  box.innerHTML = `<div class="op-head">Pallets · ${esc(c.containerNo || c.vesselCode)} · ${list.length} pallets
      <button type="button" class="tip-x" data-a="close" aria-label="Close">×</button></div>
    ${thNote}
    <div class="dnote">Click a pallet to keep its detail open; close with ×. Thermograph downloads keep running if you close this window.</div>
    <div class="pal-grid">${list.map(p => {
      const th = (p.thermos || []).join(' · ');
      return `<span class="pal-n${th ? ' has-th' : ''}" data-tip="${esc(palletTip(p, c))}" title="Click to pin"><b>${esc(p.n)}</b>${th ? `<small class="pal-th">${esc(th)}</small>` : ''}</span>`;
    }).join('')}</div>`;
  document.body.appendChild(box);
  const rc = btn.getBoundingClientRect(); box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px'; box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px';
  box.querySelector('[data-a="close"]')?.focus();
  box.addEventListener('click', e => { if (e.target.closest('[data-a="close"]')) { unpinTip(); box.remove(); } });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') { unpinTip(); box.remove(); } });
  refreshThermoButtons();
}

// ---------- Season switcher (V128) ----------
function applySeasonChrome() {
  const hist = isHistSeason();
  document.body.classList.toggle('season-hist', hist);
  document.body.classList.toggle('season-live', !hist);
  $$('.season-live-only').forEach(el => { el.hidden = hist; });
  $$('.season-hist-only').forEach(el => { el.hidden = !hist; });
  const btn = $('#seasonBtn');
  if (btn) btn.textContent = `Season ${state.season}`;
  $$('#seasonMenu .season-opt').forEach(b => b.classList.toggle('on', b.dataset.season === state.season));
  const progTitle = $('#progTitle');
  if (progTitle) {
    progTitle.innerHTML = isHistSeason()
      ? `PROGRAMS ${esc(state.season)}`
      : `CHERRY PROGRAM ${esc(state.season)}`;
  }
  // Leave Daily / Total / Market if they were open on a historical season
  if (hist) {
    if (!$('#tab-daily')?.hidden || !$('#tab-total')?.hidden) {
      $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === 'containers'));
      $('#tab-containers').hidden = false;
      if ($('#tab-daily')) $('#tab-daily').hidden = true;
      if ($('#tab-total')) $('#tab-total').hidden = true;
    }
    closePanels();
  }
}
async function ensureSeason2025() {
  if (state.seasonData?.containers) return state.seasonData;
  const data = await api('/api/season/2025-2026');
  state.seasonData = data;
  return data;
}
async function setSeason(season) {
  if (season === state.season) { $('#seasonMenu').hidden = true; return; }
  try {
    if (season === '2025-2026') {
      $('#seasonBtn') && ($('#seasonBtn').textContent = 'Loading 2025-2026…');
      state.seasonData = null; // always re-fetch (AWB / Lemons fixes)
      const data = await ensureSeason2025();
      state.liveBackup = {
        containers: state.containers,
        daily: state.daily,
        open: new Set(state.open),
        species: state.species,
        chip: state.chip,
        cf: { ...state.cf },
      };
      state.season = '2025-2026';
      state.containers = (data.containers || []).map(c => ({ ...c }));
      state.daily = [];
      state.open = new Set();
      state.species = null;
      state.chip = 'all';
      state.cf = {};
      toast(`Season 2025-2026 · ${(data.containers || []).length} containers`);
    } else {
      state.season = '2026-2027';
      if (state.liveBackup) {
        state.containers = state.liveBackup.containers;
        state.daily = state.liveBackup.daily;
        state.open = state.liveBackup.open || new Set();
        state.species = state.liveBackup.species;
        state.chip = state.liveBackup.chip || 'all';
        state.cf = state.liveBackup.cf || {};
        state.liveBackup = null;
      } else {
        await load();
      }
      toast('Season 2026-2027');
    }
  } catch (e) {
    toast(e.message || 'Could not load season', true);
    state.season = '2026-2027';
  }
  $('#seasonMenu').hidden = true;
  applySeasonChrome();
  renderContainers();
  renderRail();
}
function renderSeasonMenu() {
  applySeasonChrome();
}

// ---------- species rail ----------
function renderRail() {
  const by = {};
  for (const c of state.containers) {
    const s = stateOf(c), k = speciesOf(c);
    const o = by[k] || (by[k] = { total: 0, sold: 0, selling: 0 });
    o.total++; if (s.sold) o.sold++; if (s.selling) o.selling++;
  }
  const all = Object.values(by).reduce((a, o) => ({ total: a.total + o.total, sold: a.sold + o.sold, selling: a.selling + o.selling }), { total: 0, sold: 0, selling: 0 });
  const block = (name, o, key, extra = '') => `<button class="sp ${extra} ${state.species === key ? 'on' : ''}" data-sp="${esc(key ?? '')}">
    <div class="name"><span>${esc(name)}</span><b>${o.total}</b></div>
    <div class="bar"><i class="s" style="width:${o.total ? o.sold / o.total * 100 : 0}%"></i><i class="p" style="width:${o.total ? o.selling / o.total * 100 : 0}%"></i></div>
    <div class="stats"><span class="s">Sold ${o.sold}</span><span class="p">Selling ${o.selling}</span></div></button>`;
  $('#rail').innerHTML = block('All species', all, null, 'all') +
    Object.entries(by).sort((a, b) => b[1].total - a[1].total).map(([k, o]) => block(k, o, k)).join('');
  renderRailVessels();
}

/** Box mix per variety from Despachos combos; if none, Main Variety (split "/" equally). */
function varietyWeightsOf(c, species) {
  const map = new Map();
  const want = species ? String(species).trim().toUpperCase() : '';
  for (const [k, b] of Object.entries(c.combos || {})) {
    const p = String(k).split('|');
    const sp = p[0] === 'v2' ? String(p[1] || '').trim().toUpperCase() : String(p[0] || '').trim().toUpperCase();
    const v = (p[0] === 'v2' ? String(p[2] || '') : String(p[1] || '')).trim().toUpperCase() || '—';
    if (want && sp && sp !== want) continue;
    map.set(v, (map.get(v) || 0) + (Number(b) || 0));
  }
  if (map.size) return map;
  const parts = String(c.mainVariety || '').split('/').map(s => s.trim().toUpperCase()).filter(Boolean);
  const w = parts.length ? 1 / parts.length : 0;
  for (const v of parts) map.set(v, (map.get(v) || 0) + w);
  return map;
}
function varietySoldPcts(containers, species) {
  const acc = new Map();
  for (const c of containers) {
    const pct = pctSoldNum(c);
    const vb = varietyWeightsOf(c, species);
    let tot = 0;
    for (const n of vb.values()) tot += n;
    if (!tot) continue;
    for (const [v, boxes] of vb) {
      if (!acc.has(v)) acc.set(v, { wsum: 0, w: 0 });
      const a = acc.get(v);
      a.wsum += pct * boxes;
      a.w += boxes;
    }
  }
  return [...acc.entries()]
    .map(([name, a]) => ({ name, pct: a.w ? a.wsum / a.w : 0 }))
    .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name));
}
function vesselSoldGroups() {
  const by = new Map();
  for (const c of state.containers) {
    const name = String(c.vesselName || '').trim() || '—';
    if (!by.has(name)) by.set(name, []);
    by.get(name).push(c);
  }
  const rows = [];
  for (const [name, list] of by) {
    const spMap = new Map();
    for (const c of list) {
      const sp = speciesOf(c);
      if (!spMap.has(sp)) spMap.set(sp, []);
      spMap.get(sp).push(c);
    }
    const species = [...spMap.entries()]
      .map(([sp, cs]) => ({ sp, n: cs.length, pct: meanPctSold(cs), list: cs }))
      .sort((a, b) => b.n - a.n || a.sp.localeCompare(b.sp));
    rows.push({ name, list, n: list.length, pct: meanPctSold(list), species });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return rows;
}
function renderRailVessels() {
  const el = $('#railVessels');
  if (!el) return;
  const qEl = $('#railVesselQ');
  if (qEl && qEl.value !== (state.railVesselQ || '')) qEl.value = state.railVesselQ || '';
  const terms = String(state.railVesselQ || '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  const groups = vesselSoldGroups().filter(g => !terms.length || terms.every(t => g.name.toUpperCase().includes(t)));
  if (!groups.length) {
    el.innerHTML = terms.length ? '<div class="vsl-empty">No matching vessel</div>' : '';
    return;
  }
  el.innerHTML = groups.map(g => {
    const open = state.railVessel === g.name;
    const spOpen = open ? state.railVesselSp : '';
    const kids = open ? `<div class="vsl-kids">${g.species.map(s => {
      const on = spOpen === s.sp;
      const vars = on ? varietySoldPcts(s.list, s.sp) : [];
      const varHtml = on
        ? (vars.length
          ? vars.map(v => `<div class="vsl-var"><span>${esc(v.name)}</span><b>${fmtRailPct(v.pct)}</b></div>`).join('')
            + `<div class="vsl-note">Estimate: Despachos mix × container % sold (same % on every variety in that container).</div>`
          : `<div class="vsl-note">No variety mix for this species.</div>`)
        : '';
      return `<button type="button" class="vsl-sp ${on ? 'on' : ''}" data-vsl="${esc(g.name)}" data-vslsp="${esc(s.sp)}"><span>${esc(s.sp)}</span><b>${fmtRailPct(s.pct)}</b></button>${varHtml}`;
    }).join('')}</div>` : '';
    return `<div class="vsl ${open ? 'on' : ''}">
      <button type="button" class="vsl-h" data-vsl="${esc(g.name)}">
        <div class="name"><span>${esc(g.name)}</span><b>${fmtRailPct(g.pct)}</b></div>
        <div class="bar"><i style="width:${Math.max(0, Math.min(100, g.pct))}%"></i></div>
        <div class="stats"><span>${g.n} container${g.n === 1 ? '' : 's'}</span></div>
      </button>${kids}</div>`;
  }).join('');
}

function railIsCollapsed() {
  return document.documentElement.classList.contains('rail-collapsed');
}
function applyRailCollapsed(on) {
  document.documentElement.classList.toggle('rail-collapsed', !!on);
  try { localStorage.setItem('kt-rail', on ? 'off' : 'on'); } catch { /* ignore */ }
  const btn = $('#railToggle');
  if (btn) {
    btn.textContent = on ? '›' : '‹';
    btn.setAttribute('aria-label', on ? 'Show statistics' : 'Hide statistics');
    btn.title = on ? 'Show statistics' : 'Hide statistics';
  }
}

// ---------- inline editing (containers) ----------
// size order: cherries L, XL, J, 2J, 3J... (dark "D" after the plain one); numeric sizes from small to big
function sizeRank(z) {
  const u = String(z).toUpperCase().trim(), m = /^(\d*)(J|XL|L)(D*)$/.exec(u);
  if (m) return [0, ({ L: 0, XL: 1, J: 2 }[m[2]] + (m[1] ? +m[1] : m[2] === 'J' ? 1 : 0)) * 3 + m[3].length, u];
  return /^\d+(\.\d+)?$/.test(u) ? [1, +u, u] : [2, 0, u];
}
const bySize = (a, b) => { const x = sizeRank(a), y = sizeRank(b); return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]); };
// Opening Prices format: "LABEL SIZE PRICE / LABEL SIZE PRICE" (e.g. "GEN 2JD 180 / GEN JD 160").
// Older "SIZE PRICE" entries are still read (label left empty).
function parsePrices(t) {
  const out = [];
  for (const part of String(t || '').split('/').map(p => p.trim()).filter(Boolean)) {
    const w = part.split(/\s+/);
    if (w.length >= 3) out.push({ label: w[0].toUpperCase(), size: w[1].toUpperCase(), price: w.slice(2).join(' ') });
    else if (w.length === 2) out.push({ label: '', size: w[0].toUpperCase(), price: w[1] });
  }
  return out;
}
const lsKey = (l, z) => String(l || '').toUpperCase() + '|' + String(z || '').toUpperCase();
const U = v => String(v || '').trim().toUpperCase();
const specKey = p => [p.species, p.variety, p.netWeight, p.packType, p.label, p.category, p.size].map(U).join('|');
// every Species + Variety + Net Weight + Label + Size combination in the container (from the Despacho)
function fruitSpecs(c) {
  const set = new Map();
  for (const k of Object.keys(c.combos || {})) {
    const p = k.split('|');
    const [species, variety, netWeight, packType, label, size, category] = p[0] === 'v2' ? p.slice(1) : [p[0], p[1], '', '', p[3], p[4], ''];
    const sp = { species: U(species), variety: U(variety), netWeight: String(netWeight || '').trim(), packType: U(packType), label: U(label), category: U(category), size: U(size) };
    if (sp.size) set.set(specKey(sp), sp);
  }
  return [...set.values()].sort((x, y) => x.species.localeCompare(y.species) || x.variety.localeCompare(y.variety) || x.netWeight.localeCompare(y.netWeight) || x.packType.localeCompare(y.packType) || x.label.localeCompare(y.label) || x.category.localeCompare(y.category) || bySize(x.size, y.size));
}
// the price entries of a day: [{ species, variety, netWeight, label, size, price, boxes? }]
function priceList(c, date) {
  const v = c.prices && c.prices[date];
  if (Array.isArray(v)) return v;
  return parsePrices(v || (date === c.salesStart && !c.prices ? c.openingPrices : ''));
}
const priceText = list => list.map(p => [p.variety, p.netWeight, p.packType, p.label, p.category, p.size, p.boxes ? `${p.boxes}bx` : '', p.price].filter(Boolean).join(' ')).join(' / ');

// === VBETA · boxes per Opening Prices row + remaining across days + weighted averages ===
function comboBoxesOf(c, p) {
  let n = 0;
  for (const [k, b] of Object.entries(c.combos || {})) {
    const parts = k.split('|');
    const [species, variety, netWeight, packType, label, size, category] = parts[0] === 'v2' ? parts.slice(1) : [parts[0], parts[1], '', '', parts[3], parts[4], ''];
    if (U(species) === U(p.species || c.species) && U(variety) === U(p.variety) && String(netWeight || '').trim() === String(p.netWeight || '').trim()
      && U(packType) === U(p.packType) && U(label) === U(p.label) && U(size) === U(p.size)
      // category: match when both set; empty on either side still matches (Despachos often has blank category)
      && (!U(p.category) || !U(category) || U(category) === U(p.category))) n += b;
  }
  return n;
}
function pricedDaysOf(c) {
  return Object.keys(c.prices || {}).filter(d => isISO(d) && priceList(c, d).some(p => String(p.price || '').trim())).sort();
}
function boxesExplicit(p) {
  if (p == null || p.boxes === undefined || p.boxes === null || String(p.boxes).trim() === '') return null;
  const n = Number(String(p.boxes).replace(',', '.'));
  return Number.isNaN(n) || n < 0 ? null : n;
}
/** Maleta / MALETA MARITIMO / CARTÓN MALETA 5 KG = same packing as Comparison (2*2.5KG). Granel stays 5KG. */
function packFamilyOf(pt) {
  const raw = String(pt || '').trim();
  if (!raw) return '';
  if (/maleta|2\s*in\s*1|2in1/i.test(raw)) return '2*2.5KG';
  if (/granel/i.test(raw)) return '5KG';
  return U(raw);
}
const fruitMatch = (a, b, cSpecies) => {
  const sp = x => U(x.species || cSpecies || '');
  const catOk = !U(a.category) || !U(b.category) || U(a.category) === U(b.category);
  return sp(a) === sp(b) && U(a.variety) === U(b.variety) && U(a.netWeight) === U(b.netWeight)
    && packFamilyOf(a.packType) === packFamilyOf(b.packType) && U(a.label) === U(b.label) && catOk && U(a.size) === U(b.size);
};
/** Boxes counted for a price line. Missing boxes = 0 reserved (do not assume full load — that blocked other days). */
function boxesOfPrice(c, day, p) {
  const ex = boxesExplicit(p);
  return ex !== null ? ex : 0;
}
function boxesSoldOtherDays(c, day, p) {
  // Only priced lines count (undeclared fruit does not reserve boxes). Bidirectional across any other day.
  let n = 0;
  for (const d of pricedDaysOf(c)) {
    if (d === day) continue;
    for (const x of priceList(c, d)) {
      if (!String(x.price || '').trim() || !fruitMatch(x, p, c.species)) continue;
      const b = boxesOfPrice(c, d, x);
      if (b > 0) n += b;
    }
  }
  return n;
}
function boxesAvailable(c, day, p) {
  const total = comboBoxesOf(c, p);
  const usedElsewhere = boxesSoldOtherDays(c, day, p);
  return Math.max(0, total - usedElsewhere);
}
/**
 * Boxes sold: empty by default (never auto-fill remaining on other days).
 * Only show a number if this day already saved boxes (clamped to remaining).
 * Remaining boxes appear only when the user presses Fill on a priced row.
 */
function defaultBoxesFor(c, day, p) {
  const avail = boxesAvailable(c, day, p);
  const ex = boxesExplicit(p);
  // Cleared / zero = blank (do not keep a highlighted leftover count)
  if (ex === null || ex === 0) return '';
  return ex > avail ? avail : ex;
}
/** Weighted sale of one fruit in one container across all days. */
function fruitWeighted(c, pLike) {
  if (!c) return null;
  const probe = { species: pLike.species || c.species, variety: pLike.variety, netWeight: pLike.netWeight, packType: pLike.packType, label: pLike.label, category: pLike.category, size: pLike.size };
  const total = comboBoxesOf(c, probe);
  let sold = 0, sum = 0;
  const parts = [];
  for (const d of pricedDaysOf(c)) for (const x of priceList(c, d)) {
    if (!fruitMatch(x, probe, c.species)) continue;
    const n = priceNum(x.price); if (n === null) continue;
    const b = boxesOfPrice(c, d, x); if (b <= 0) continue;
    sold += b; sum += n * b;
    parts.push({ d, price: x.price, n, boxes: b });
  }
  if (!sold) return null;
  const wavg = Math.round((sum / sold) * 100) / 100;
  const pct = total > 0 ? Math.round((sold / total) * 1000) / 10 : null;
  return { total, sold, wavg, pct, parts, client: c.client, vesselCode: c.vesselCode, containerNo: c.containerNo, transport: c.transport, salesCity: String(c.salesCity || '').trim(), key: c.key, probe };
}
/** No longer auto-writes boxes into saved prices (that overwrote user values with the full total). */
function backfillPriceBoxes() { return false; }

/** Split total boxes equally across n days (thousandths). Leftover goes to the first day. */
function splitBoxesEqual(total, n) {
  if (n <= 0) return [];
  const t = Math.round(Number(total) * 1000) / 1000;
  const base = Math.floor((t * 1000) / n) / 1000;
  const parts = Array.from({ length: n }, () => base);
  const sum = Math.round(parts.reduce((a, b) => a + b, 0) * 1000) / 1000;
  const diff = Math.round((t - sum) * 1000) / 1000;
  if (parts.length) parts[0] = Math.round((parts[0] + diff) * 1000) / 1000;
  return parts;
}

/**
 * V151 · Redistribute boxes of one fruit across priced days.
 * Check the days that sold; Split equally divides Total among checked days only.
 */
function openBoxesByDayDlg(c, probe, opts = {}) {
  const total = comboBoxesOf(c, probe) || Number(opts.total) || 0;
  const dayMap = new Map();
  for (const d of pricedDaysOf(c)) {
    for (const x of priceList(c, d)) {
      if (!fruitMatch(x, probe, c.species) || !String(x.price || '').trim()) continue;
      dayMap.set(d, { price: String(x.price).trim(), boxes: boxesExplicit(x) });
    }
  }
  const curDay = opts.currentDay;
  if (curDay && isISO(curDay) && String(opts.draftPrice || '').trim()) {
    const prev = dayMap.get(curDay);
    dayMap.set(curDay, {
      price: String(opts.draftPrice).trim(),
      boxes: boxesExplicit({ boxes: opts.draftBoxes }) ?? prev?.boxes ?? null,
    });
  }
  const days = [...dayMap.keys()].sort();
  if (!days.length) {
    toast('Add a price on at least one day first, then redistribute boxes.', true);
    return;
  }
  const fruitLab = [probe.variety, probe.netWeight, probe.packType, probe.label, probe.category, probe.size].filter(Boolean).join(' ');
  document.querySelectorAll('.opbox.bxday').forEach(el => el.remove());
  const dlg = document.createElement('div');
  dlg.className = 'opbox bxday';
  dlg.innerHTML = `<div class="op-head">Boxes by day · ${esc(fruitLab || 'fruit')}</div>
    <p class="dnote">Total for this fruit: <b>${fmtBoxes(total)}</b>. Check the days that sold, then <b>Split equally</b> (or type boxes). Unchecked days keep the price but get 0 boxes.</p>
    <div class="op-list">${days.map(d => {
      const row = dayMap.get(d);
      const bx = row.boxes != null && Number(row.boxes) > 0 ? row.boxes : '';
      const checked = bx === '' || Number(bx) > 0 ? 'checked' : '';
      return `<label class="op-line">
        <input type="checkbox" data-bxdaychk="${d}" ${checked} title="Include in equal split">
        <span>${fmt(d)}${d === c.salesStart ? ' · opening' : ''}${d === curDay ? ' · this day' : ''}</span>
        <span title="Price">¥${esc(row.price)}</span>
        <input data-bxday="${d}" inputmode="numeric" value="${bx === '' || bx === null ? '' : esc(bx)}" aria-label="Boxes on ${fmt(d)}">
      </label>`;
    }).join('')}</div>
    <div class="bxday-sum" id="bxDaySum"></div>
    <div class="op-foot">
      <button type="button" class="btn ghost" data-a="split" title="Divide total boxes equally among checked days">Split equally</button>
      <button type="button" class="btn ghost" data-a="cancel">Cancel</button>
      <button type="button" class="btn hot" data-a="save">Save</button>
    </div>`;
  document.body.appendChild(dlg);
  centerOpbox(dlg);
  const paintSum = () => {
    let sum = 0;
    dlg.querySelectorAll('[data-bxday]').forEach(i => {
      const n = Number(String(i.value || '').replace(',', '.'));
      if (!Number.isNaN(n) && n > 0) sum += n;
    });
    sum = Math.round(sum * 1000) / 1000;
    const left = Math.round((total - sum) * 1000) / 1000;
    const el = dlg.querySelector('#bxDaySum');
    if (el) {
      el.classList.toggle('over', total > 0 && sum > total + 1e-9);
      el.innerHTML = `Assigned: <b>${fmtBoxes(sum)}</b> · Left: <b>${fmtBoxes(Math.max(0, left))}</b>${total > 0 && sum > total + 1e-9 ? ' · over total' : ''}`;
    }
  };
  paintSum();
  dlg.addEventListener('input', e => { if (e.target.matches('[data-bxday]')) paintSum(); });
  const close = () => { dlg.remove(); };
  dlg.addEventListener('click', async e => {
    const act = e.target.closest('[data-a]')?.dataset.a;
    if (!act) return;
    if (act === 'cancel') { close(); return; }
    if (act === 'split') {
      const checked = [...dlg.querySelectorAll('[data-bxdaychk]:checked')].map(i => i.dataset.bxdaychk);
      if (!checked.length) { toast('Check at least one day to split boxes.', true); return; }
      if (!total) { toast('No Despachos total for this fruit — type boxes by hand.', true); return; }
      const parts = splitBoxesEqual(total, checked.length);
      dlg.querySelectorAll('[data-bxday]').forEach(i => {
        const d = i.dataset.bxday;
        const ix = checked.indexOf(d);
        i.value = ix >= 0 ? String(parts[ix]) : '0';
        const chk = dlg.querySelector(`[data-bxdaychk="${d}"]`);
        if (chk && ix < 0) chk.checked = false;
      });
      paintSum();
      centerOpbox(dlg);
      toast(`Split ${fmtBoxes(total)} across ${checked.length} day${checked.length === 1 ? '' : 's'}.`);
      return;
    }
    if (act === 'save') {
      const byDay = {};
      for (const i of dlg.querySelectorAll('[data-bxday]')) {
        const raw = i.value.trim().replace(',', '.');
        if (raw === '' || Number(raw) === 0) { byDay[i.dataset.bxday] = null; continue; }
        const n = Number(raw);
        if (Number.isNaN(n) || n < 0) { toast(`Invalid boxes on ${fmt(i.dataset.bxday)}.`, true); return; }
        byDay[i.dataset.bxday] = Math.round(n * 1000) / 1000;
      }
      const sum = Math.round(Object.values(byDay).reduce((a, b) => a + (Number(b) || 0), 0) * 1000) / 1000;
      if (total > 0 && sum > total + 1e-9) {
        toast(`Assigned ${sum} boxes > ${total} in Despachos.`, true);
        return;
      }
      const prices = {};
      for (const [d, v] of Object.entries(c.prices || {})) {
        prices[d] = Array.isArray(v) ? v.map(x => ({ ...x })) : parsePrices(v).map(x => ({ ...x }));
      }
      if (!Object.keys(c.prices || {}).length && isISO(c.salesStart) && c.openingPrices) {
        prices[c.salesStart] = parsePrices(c.openingPrices);
      }
      for (const d of days) {
        const row = dayMap.get(d);
        let list = Array.isArray(prices[d]) ? prices[d].map(x => ({ ...x })) : [];
        let hit = false;
        list = list.map(x => {
          if (!fruitMatch(x, probe, c.species)) return x;
          hit = true;
          const next = { ...x, price: row.price || x.price };
          if (byDay[d] == null) delete next.boxes;
          else next.boxes = byDay[d];
          return next;
        });
        if (!hit && String(row.price || '').trim()) {
          const rowOut = {
            species: String(probe.species || c.species || ''),
            variety: String(probe.variety || ''), netWeight: String(probe.netWeight || ''),
            packType: String(probe.packType || ''), label: String(probe.label || ''),
            category: String(probe.category || ''), size: String(probe.size || ''),
            price: row.price,
          };
          if (byDay[d] != null) rowOut.boxes = byDay[d];
          list.push(rowOut);
        }
        if (list.some(p => String(p.price || '').trim())) prices[d] = list;
        else delete prices[d];
      }
      for (const d of Object.keys(prices)) {
        if (!Array.isArray(prices[d]) || !prices[d].some(p => String(p.price || '').trim())) delete prices[d];
      }
      const patch = { prices };
      if (!prices[c.salesStart] || curDay === c.salesStart) patch.openingPrices = priceText(prices[c.salesStart] || []);
      const ok = await patchContainer(c, patch);
      if (!ok) return;
      close();
      toast('Boxes by day saved.');
      if (typeof opts.onDone === 'function') opts.onDone();
      else renderContainers();
    }
  });
  dlg.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
  });
  dlg.querySelector('[data-bxday]')?.focus();
}
// Prices of the Sales Start day, or of the first day that has prices
function firstPrices(c) {
  const days = Object.keys(c.prices || {}).filter(d => c.prices[d]).sort();
  if (c.prices && c.prices[c.salesStart]) return { date: c.salesStart, text: priceText(priceList(c, c.salesStart)) };
  if (days.length) return { date: days[0], text: priceText(priceList(c, days[0])) };
  return c.openingPrices ? { date: c.salesStart, text: c.openingPrices } : null;
}
function priceDates(c) {
  if (!isISO(c.salesStart)) return [];
  const last = isISO(c.salesEnd) ? c.salesEnd : (todayISO() > c.salesStart ? todayISO() : c.salesStart);
  const out = []; const d = new Date(c.salesStart + 'T12:00');
  while (out.length < 400) { const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; out.push(iso); if (iso >= last) break; d.setDate(d.getDate() + 1); }
  return out;
}
function editOpeningPrices(td, c, day, restoreOpts = null) {
  // V25 · Total boxes all days · column filters · Fill (remaining boxes for priced rows)
  // V167 · restoreOpts: keep Fill-matched prices / paste preview after Boxes-by-day split
  closeBoxes();
  closeFilter();
  const dates = priceDates(c);
  if (!dates.length) { toast('Set the Sales Start date first: prices are saved per day from Sales Start to Sales End.', true); return true; }
  if (!day) day = dates.includes(todayISO()) ? todayISO() : dates[dates.length - 1];
  const specs = fruitSpecs(c);
  const cur = priceList(c, day);
  const curMap = new Map(cur.map(p => [specKey(p), p]));
  for (const p of cur) if (!specs.some(x => specKey(x) === specKey(p))) specs.push({ species: U(p.species), variety: U(p.variety), netWeight: p.netWeight || '', packType: U(p.packType), label: U(p.label), category: U(p.category), size: U(p.size) });
  const containerBoxes = Number(c.totalBoxes) || Object.values(c.combos || {}).reduce((a, b) => a + b, 0);
  const OP_FCOLS = [
    { k: 'species', t: 'Species' }, { k: 'variety', t: 'Variety' }, { k: 'netWeight', t: 'Net Wt' },
    { k: 'packType', t: 'Pack Type' }, { k: 'label', t: 'Label' }, { k: 'category', t: 'Category' }, { k: 'size', t: 'Size' },
  ];
  const opf = Object.fromEntries(OP_FCOLS.map(c0 => [c0.k, null]));
  const fv = (p, k) => { const v = String(p[k] ?? '').trim(); return v || BLANK; };
  td.classList.add('editing');
  const box = document.createElement('div'); box.className = 'opbox wide op-boxes has-total';
  const line = (p, opts = {}) => {
    const prev = curMap.get(specKey(p));
    const fromDesp = comboBoxesOf(c, p);
    const total = opts.total != null && opts.total !== '' ? Number(opts.total) : fromDesp;
    const avail = fromDesp ? boxesAvailable(c, day, prev || p) : (Number.isFinite(total) ? Math.max(0, total - boxesSoldOtherDays(c, day, prev || p)) : 0);
    const bx = opts.boxes != null && opts.boxes !== '' ? opts.boxes : defaultBoxesFor(c, day, prev || p);
    const price = opts.price != null ? opts.price : (prev?.price || '');
    const ds = OP_FCOLS.map(c0 => `data-${c0.k.toLowerCase()}="${esc(fv(p, c0.k))}"`).join(' ');
    const leftN = Math.round(Number(avail) || 0);
    const leftTitle = leftN === 0
      ? 'No boxes left — click 0 to redistribute boxes across days'
      : `Boxes left for this day: ${leftN} · click to redistribute by day`;
    return `<label class="op-line" ${ds}><span title="${esc(p.species)}">${esc(p.species)}</span><span title="${esc(p.variety)}">${esc(p.variety)}</span><span>${esc(p.netWeight)}</span><span>${esc(p.packType || '')}</span><span>${esc(p.label)}</span><span>${esc(p.category || '')}</span><span>${esc(p.size)}</span>
      <span class="op-totalbx" title="Total boxes for this fruit (Despachos)">${total ? fmtBoxes(total) : '—'}</span>
      <input class="op-bx${bx === '' || bx === null || bx === undefined || Number(bx) === 0 ? '' : ' has'}" data-k="boxes" data-spec="${esc(JSON.stringify(p))}" data-avail="${avail}" data-total="${total || 0}" inputmode="numeric" value="${bx === '' || bx === null || bx === undefined || Number(bx) === 0 ? '' : esc(bx)}" title="Remaining for this day: ${leftN}" aria-label="Boxes with price ${esc([p.variety, p.size].join(' '))}">
      <button type="button" class="op-left ${leftN === 0 ? 'zero' : ''}" data-a="redistrib" data-spec="${esc(JSON.stringify(p))}" data-total="${total || 0}" title="${esc(leftTitle)}">${leftN}</button>
      <input class="op-pr" data-k="price" data-spec="${esc(JSON.stringify(p))}" inputmode="decimal" value="${esc(price)}" aria-label="Price ${esc([p.variety, p.netWeight, p.label, p.size].join(' '))}"></label>`;
  };
  const colHeads = OP_FCOLS.map(c0 => `<span class="op-fh" data-opf="${c0.k}" title="Click to filter">${c0.t}<span class="fico">▾</span></span>`).join('')
    + `<span>Total boxes</span>`
    + `<span class="op-bx-h">Boxes sold<button type="button" class="btn ghost op-fillbtn" data-a="fill" title="Fill remaining boxes for every row that has a price">Fill</button></span>`
    + `<span title="Boxes left · click 0 to redistribute by day">Left</span>`
    + `<span>Price (¥ RMB)</span>`;
  const addCols = `<div class="op-add"><input class="op-ns" placeholder="Species" value="${esc(U(c.species).split(' / ')[0] || '')}"><input class="op-nv" placeholder="Variety"><input class="op-nw" placeholder="Net Wt"><input class="op-np" placeholder="Pack Type"><input class="op-nl" placeholder="Label"><input class="op-nc" placeholder="Category"><input class="op-nz" placeholder="Size"><input class="op-nt" placeholder="Total" inputmode="numeric" title="Total boxes"><input class="op-nb" placeholder="Sold" inputmode="numeric" title="Boxes sold"><input class="op-npr" placeholder="Price" inputmode="decimal" title="Price (¥ RMB)"><button type="button" class="btn ghost" data-a="add" title="Add a fruit">+</button></div>`;
  box.innerHTML = `<div class="op-head">Prices (¥ RMB) · ${esc(c.containerNo)}</div>
    <div class="op-date-block">
      <label class="op-date">Date <select class="op-day">${dates.slice().reverse().map(d => `<option value="${d}" ${d === day ? 'selected' : ''}>${fmt(d)}${d === c.salesStart ? ' · opening' : ''}${d === c.salesEnd ? ' · sales end' : ''}${c.prices && c.prices[d] ? ' ✓' : ''}</option>`).join('')}</select></label>
      <div class="op-shot">
        <button type="button" class="btn ghost" data-a="pasteprices" title="Paste Gesex price lines for this date">Paste price text</button>
        <button type="button" class="btn ghost" data-a="xlsxprices" title="Attach Excel: Variety, Pack type, Label, Size, Price">Attach price XLSX</button>
        <input type="file" class="op-xlsx-in" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
      </div>
      <div class="op-shot-panel" id="opShotPanel" hidden>
        <p class="dnote">Each <b>Label</b> starts a new group (Label + Variety + optional Packing). Next lines = Size Price. Ranges like <b>280-320</b> → average. Enter = new line; Parse / Fill / Hide = click only. Prices for <b>${esc(fmt(day))}</b> only.</p>
        <textarea class="op-shot-ta" id="opShotTa" spellcheck="false" placeholder=""></textarea>
        <div class="op-shot-actions">
          <button type="button" class="btn ghost" data-a="shotparse">Parse preview</button>
          <button type="button" class="btn hot" data-a="shotapply">Fill matched prices</button>
          <button type="button" class="btn ghost" data-a="shotclose">Hide</button>
        </div>
        <div class="op-shot-preview" id="opShotPrev"></div>
      </div>
    </div>
    <div class="op-cols">${colHeads}</div>
    <div class="op-list">${specs.map(line).join('') || '<div class="dnote">No box detail for this container: add the fruit with (+).</div>'}</div>
    ${addCols}
    <div class="op-totals" id="opTotals"></div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="cancel">Cancel</button><button type="button" class="btn hot" data-a="save">Save</button></div>
    <div class="op-alert" id="opAlert" hidden></div>`;
  document.body.appendChild(box);
  const place = () => centerOpbox(box);
  place();
  const paintOpHeads = () => {
    box.querySelectorAll('.op-fh').forEach(h => h.classList.toggle('filtered', !!opf[h.dataset.opf]));
  };
  const lineVal = (lab, k) => lab.getAttribute('data-' + k.toLowerCase()) || BLANK;
  const applyOpFilters = () => {
    box.querySelectorAll('.op-line').forEach(lab => {
      lab.hidden = OP_FCOLS.some(c0 => opf[c0.k] && !opf[c0.k].has(lineVal(lab, c0.k)));
    });
    paintOpHeads();
  };
  const openOpFilter = (head, key, title) => {
    closeFilter();
    const lines = [...box.querySelectorAll('.op-line')];
    const counts = new Map();
    for (const lab of lines) {
      // count only rows that pass the other filters
      const okOther = OP_FCOLS.every(c0 => c0.k === key || !opf[c0.k] || opf[c0.k].has(lineVal(lab, c0.k)));
      if (!okOther) continue;
      const v = lineVal(lab, key);
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    const values = [...counts.keys()].sort((a, b) => {
      if (a === BLANK) return 1; if (b === BLANK) return -1;
      return a.localeCompare(b, undefined, { numeric: true });
    });
    const cur = opf[key];
    fpop = document.createElement('div');
    fpop.className = 'fpop';
    fpop.style.zIndex = '55';
    fpop.innerHTML = `
      <div class="fp-head"><b>${esc(title)}</b><button class="x" data-act="close" aria-label="Close">×</button></div>
      <input class="fp-search" type="search" placeholder="Search values…">
      <label class="fp-all"><input type="checkbox" data-act="all"> <span>Select all</span></label>
      <div class="fp-list">${values.map(v => `<label class="fp-item"><input type="checkbox" value="${esc(v)}" ${!cur || cur.has(v) ? 'checked' : ''}> <span>${esc(v)}</span><i>${counts.get(v)}</i></label>`).join('')}</div>
      <div class="fp-foot"><button data-act="clear" class="btn ghost">Clear filter</button><button data-act="ok" class="btn hot">OK</button></div>`;
    document.body.appendChild(fpop);
    const r = head.getBoundingClientRect();
    fpop.style.top = Math.min(r.bottom + 4, innerHeight - fpop.offsetHeight - 8) + 'px';
    fpop.style.left = Math.max(8, Math.min(r.left, innerWidth - fpop.offsetWidth - 8)) + 'px';
    const boxes = () => [...fpop.querySelectorAll('.fp-item')].filter(l => !l.hidden).map(l => l.querySelector('input'));
    const all = fpop.querySelector('[data-act="all"]');
    const syncAll = () => { const b = boxes(); all.checked = b.length && b.every(x => x.checked); all.indeterminate = !all.checked && b.some(x => x.checked); };
    syncAll();
    const apply = () => {
      const checked = [...fpop.querySelectorAll('.fp-item input')].filter(x => x.checked).map(x => x.value);
      opf[key] = checked.length === values.length ? null : new Set(checked);
      applyOpFilters();
    };
    fpop.querySelector('.fp-search').addEventListener('input', e => {
      const q = e.target.value.trim().toUpperCase();
      fpop.querySelectorAll('.fp-item').forEach(l => {
        const hit = !q || l.textContent.toUpperCase().includes(q);
        l.hidden = !hit;
        if (q) l.querySelector('input').checked = hit;
      });
      syncAll();
    });
    fpop.querySelector('.fp-search').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fpop.querySelector('[data-act="ok"]').click(); } });
    fpop.addEventListener('change', e => {
      if (e.target === all) boxes().forEach(x => x.checked = all.checked);
      syncAll(); apply();
    });
    fpop.addEventListener('click', e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'ok') apply();
      if (act === 'close' || act === 'ok') closeFilter();
      if (act === 'clear') { opf[key] = null; closeFilter(); applyOpFilters(); }
    });
    setTimeout(() => fpop?.querySelector('.fp-search').focus(), 0);
  };
  const readRows = () => {
    const by = new Map();
    for (const i of box.querySelectorAll('.op-list input[data-spec]')) {
      const spec = JSON.parse(i.dataset.spec);
      const sk = specKey(spec);
      if (!by.has(sk)) by.set(sk, { ...spec, _avail: Number(i.dataset.avail) || boxesAvailable(c, day, spec), _total: Number(i.dataset.total) || comboBoxesOf(c, spec) });
      const row = by.get(sk);
      if (i.dataset.k === 'price') row.price = i.value.trim();
      if (i.dataset.k === 'boxes') {
        const raw = i.value.trim().replace(',', '.');
        row.boxes = raw === '' ? null : Number(raw);
        row._avail = Number(i.dataset.avail) || row._avail;
      }
    }
    return [...by.values()];
  };
  const list = () => readRows().filter(p => String(p.price || '').trim());
  /** Rows with a price but no Boxes sold (> 0) — cannot Save / Cancel / leave. */
  const pricesMissingBoxes = () => list().filter(p => !(Number(p.boxes) > 0));
  const hideOpAlert = () => {
    const el = box.querySelector('#opAlert');
    if (el) { el.hidden = true; el.innerHTML = ''; }
  };
  const showOpAlert = (msg) => {
    const el = box.querySelector('#opAlert');
    if (!el) return;
    el.hidden = false;
    el.innerHTML = `<div class="op-alert-card" role="alert">
      <b>Alert</b>
      <p>${esc(msg)}</p>
      <button type="button" class="btn hot" data-a="opalertdismiss">OK</button>
    </div>`;
  };
  const assertPricesHaveBoxes = () => {
    const miss = pricesMissingBoxes();
    if (!miss.length) { hideOpAlert(); return true; }
    const names = miss.map(p => [p.variety, p.label, p.size, p.price ? `¥${p.price}` : ''].filter(Boolean).join(' '));
    showOpAlert(`Every price must have Boxes sold.\nMissing on ${miss.length} row${miss.length === 1 ? '' : 's'}:\n${names.slice(0, 8).join('\n')}${names.length > 8 ? `\n… +${names.length - 8} more` : ''}\n\nFill Boxes sold, or clear the price, before Save or Cancel.`);
    return false;
  };
  const paintTotals = () => {
    const rows = readRows();
    const daySum = rows.reduce((a, p) => a + (String(p.price || '').trim() && p.boxes != null && !Number.isNaN(p.boxes) ? p.boxes : 0), 0);
    const el = box.querySelector('#opTotals');
    if (el) el.innerHTML = `<b>Container boxes: ${fmtBoxes(containerBoxes)}</b>
      <span>Boxes declared with prices today: <b>${fmtBoxes(daySum)}</b></span>`;
  };
  paintTotals();
  box.querySelector('.op-list')?.addEventListener('input', e => {
    if (e.target.classList.contains('op-bx')) {
      e.target.classList.toggle('has', !!String(e.target.value || '').trim());
    }
    if (e.target.classList.contains('op-bx') || e.target.classList.contains('op-pr')) {
      paintTotals();
      if (!box.querySelector('#opAlert')?.hidden && pricesMissingBoxes().length === 0) hideOpAlert();
    }
  });
  box.querySelector('.op-list')?.addEventListener('change', e => {
    if (!e.target.classList.contains('op-bx')) return;
    const raw = String(e.target.value || '').trim().replace(',', '.');
    if (raw === '' || Number(raw) === 0) {
      e.target.value = '';
      e.target.classList.remove('has');
      paintTotals();
    }
  });
  box.querySelector('.op-list input.op-pr')?.focus();
  // V156 · Paste Gesex price text → fill prices for the selected date only (Enter = new line, not save)
  let shotLast = null;
  const knownOpRows = () => {
    const rows = [];
    for (const lab of box.querySelectorAll('.op-line')) {
      try {
        const spec = JSON.parse(lab.querySelector('[data-spec]')?.dataset.spec || '{}');
        if (spec && (spec.size || spec.label || spec.variety)) rows.push(spec);
      } catch { /* ignore */ }
    }
    return rows.length ? rows : specs.slice();
  };
  const showShotPanel = (text) => {
    const panel = box.querySelector('#opShotPanel');
    const ta = box.querySelector('#opShotTa');
    if (!panel || !ta) return;
    panel.hidden = false;
    if (text != null && text !== '') ta.value = text;
    ta.focus();
  };
  const shotFieldCell = (kind, ix, field, val) => {
    if (kind !== 'unmatched') return `<td>${esc(val || '—')}</td>`;
    return `<td><button type="button" class="op-shot-fix" data-kind="${kind}" data-ix="${ix}" data-field="${field}" title="Change ${field} to match a fruit row in this container">${esc(val || '—')} ▾</button></td>`;
  };
  const previewRow = (entry, status, cls, kind, ix) =>
    `<tr class="${cls}" data-kind="${kind}" data-ix="${ix}">
      ${shotFieldCell(kind, ix, 'label', entry.label)}
      ${shotFieldCell(kind, ix, 'variety', entry.variety)}
      ${shotFieldCell(kind, ix, 'packing', entry.packing)}
      ${shotFieldCell(kind, ix, 'size', entry.size)}
      <td class="num">${esc(entry.price)}</td><td>${esc(status)}</td></tr>`;
  const renderShotPreview = (data) => {
    shotLast = data;
    const el = box.querySelector('#opShotPrev');
    if (!el) return;
    const matched = data.matched || [];
    const unmatched = data.unmatched || [];
    const ambiguous = data.ambiguous || [];
    const warnings = data.warnings || [];
    const skipped = data.skipped || [];
    const missPack = [...unmatched, ...ambiguous.map(a => a.entry)]
      .filter(e => e && (!e.packing || e.packing === '—' || e.needsPacking));
    const packOpts = [...new Set(knownOpRows().map(r => String(r.packType || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const mRows = matched.map((m, i) => previewRow(m.entry, '→ fill', 'ok', 'matched', i)).join('');
    const uRows = unmatched.map((e, i) => previewRow(e, 'no row · click to fix', 'bad', 'unmatched', i)).join('');
    const aRows = ambiguous.map((a, i) => previewRow(a.entry, `${a.rows.length} rows`, 'warn', 'ambiguous', i)).join('');
    el.innerHTML = `<div class="dnote">${matched.length} matched · ${unmatched.length} not in this container · ${ambiguous.length} ambiguous${skipped.length ? ` · ${skipped.length} skipped` : ''}</div>
      ${warnings.length ? `<div class="dnote">${warnings.map(w => esc(w)).join(' · ')}</div>` : ''}
      ${skipped.length ? `<div class="dnote">${skipped.map(s => esc(s.reason || s.size || 'skipped')).join(' · ')}</div>` : ''}
      ${missPack.length && packOpts.length ? `<div class="dnote op-shot-packask"><b>Packing missing</b> on ${missPack.length} line(s). Pick one to apply to all lines without packing:
        <select class="op-shot-packsel">${packOpts.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}</select>
        <button type="button" class="btn hot" data-a="shotpackapply">Apply packing</button></div>` : ''}
      <table class="op-shot-t"><thead><tr><th>Label</th><th>Variety</th><th>Packing</th><th>Size</th><th>Price</th><th></th></tr></thead>
      <tbody>${mRows}${uRows}${aRows || ''}</tbody></table>
      ${unmatched.length || ambiguous.length ? `<p class="dnote"><b>Review needed:</b> click <b>Label / Variety / Packing / Size</b> on a <b>no row</b> line to change it to a value that exists in this container, then Fill matched prices.</p>` : ''}`;
  };
  const applyShotPackingToMissing = async (packType) => {
    const val = String(packType || '').trim();
    if (!val) { toast('Pick a packing type.', true); return; }
    const entries = allShotEntries();
    let n = 0;
    for (const e of entries) {
      if (e.packing && e.packing !== '—' && !e.needsPacking) continue;
      e.packing = val;
      e.packRaw = val;
      e.packTypeHints = [val];
      e.needsPacking = false;
      n++;
    }
    if (!n) { toast('No lines need packing.'); return; }
    try {
      await rematchShotEntries(entries);
      toast(`Packing applied to ${n} line${n === 1 ? '' : 's'}.`);
    } catch (err) { toast(err.message || 'Rematch failed', true); }
  };
  const rematchShotEntries = async (entries) => {
    const data = await api('/api/ocr-prices', {
      method: 'POST',
      timeoutMs: 30000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries, knownRows: knownOpRows() }),
    });
    renderShotPreview(data);
    const got = (data.matched || []).length;
    toast(got ? `Rematch: ${got} matched. Fill matched prices when ready.` : 'Still no match — try another Label/Variety/Size.');
    return data;
  };
  const allShotEntries = () => {
    if (!shotLast) return [];
    if (Array.isArray(shotLast.entries) && shotLast.entries.length) {
      return shotLast.entries.map(e => ({ ...e }));
    }
    const out = [];
    for (const m of shotLast.matched || []) out.push({ ...m.entry });
    for (const e of shotLast.unmatched || []) out.push({ ...e });
    for (const a of shotLast.ambiguous || []) out.push({ ...a.entry });
    return out;
  };
  const openShotFieldPicker = (btn) => {
    const kind = btn.dataset.kind;
    const ix = Number(btn.dataset.ix);
    const field = btn.dataset.field;
    if (kind !== 'unmatched' || !shotLast?.unmatched?.[ix] || !field) return;
    const rows = knownOpRows();
    const uniq = [...new Set(rows.map(r => {
      if (field === 'packing') return String(r.packType || '').trim();
      return String(r[field] || '').trim();
    }).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (!uniq.length) { toast(`No ${field} values in this container.`, true); return; }
    document.querySelectorAll('.op-shot-pick').forEach(el => el.remove());
    const pop = document.createElement('div');
    pop.className = 'op-shot-pick';
    pop.innerHTML = `<div class="op-shot-pick-h">Pick ${esc(field)}</div>
      ${uniq.map(v => `<button type="button" class="op-shot-pick-opt" data-v="${esc(v)}">${esc(v)}</button>`).join('')}`;
    document.body.appendChild(pop);
    const rc = btn.getBoundingClientRect();
    pop.style.top = Math.min(rc.bottom + 4, innerHeight - 8 - pop.offsetHeight) + 'px';
    pop.style.left = Math.max(8, Math.min(rc.left, innerWidth - pop.offsetWidth - 8)) + 'px';
    const closePick = () => pop.remove();
    pop.addEventListener('click', async e => {
      const opt = e.target.closest('[data-v]');
      if (!opt) return;
      const val = opt.dataset.v;
      closePick();
      const target = shotLast.unmatched[ix];
      const entries = allShotEntries();
      const j = entries.findIndex(e =>
        U(e.label) === U(target.label) && U(e.variety) === U(target.variety)
        && U(e.size) === U(target.size) && String(e.price) === String(target.price)
        && U(e.packing || '') === U(target.packing || ''));
      if (j < 0) { toast('Could not update that line.', true); return; }
      if (field === 'packing') {
        entries[j].packing = val;
        entries[j].packRaw = val;
        entries[j].packTypeHints = [val];
      } else {
        entries[j][field] = U(val);
      }
      try { await rematchShotEntries(entries); }
      catch (err) { toast(err.message || 'Rematch failed', true); }
    });
    const onDoc = e => { if (!pop.contains(e.target) && e.target !== btn) { closePick(); document.removeEventListener('mousedown', onDoc); } };
    setTimeout(() => document.addEventListener('mousedown', onDoc), 0);
  };
  const parseShotText = async () => {
    const ta = box.querySelector('#opShotTa');
    const text = ta?.value || '';
    if (!String(text).trim()) { toast('Paste some price text first.', true); return; }
    try {
      const data = await api('/api/ocr-prices', {
        method: 'POST',
        timeoutMs: 60000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, knownRows: knownOpRows() }),
      });
      renderShotPreview(data);
      if (!(data.matched || []).length && !(data.entries || []).length) toast('No price lines found. Check the format and Parse again.', true);
    } catch (e) { toast(e.message || 'Parse failed', true); }
  };
  const attachPriceXlsx = async (file) => {
    if (!file) return;
    const panel = box.querySelector('#opShotPanel');
    const note = panel?.querySelector('.dnote');
    if (note) {
      note.innerHTML = `Excel: <b>${esc(file.name)}</b> · Variety, Pack type, Label, Size, Price (EN or ES). Mixed sizes like <b>LD/XLD</b> skipped. 5KG = granel, 2*2.5KG / 2.5KG = maleta. Prices for <b>${esc(fmt(day))}</b> only.`;
    }
    showShotPanel();
    try {
      const buf = await file.arrayBuffer();
      const data = await api('/api/price-xlsx', {
        method: 'POST',
        timeoutMs: 30000,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'X-Known-Rows': encodeURIComponent(JSON.stringify(knownOpRows())),
        },
        body: buf,
      });
      renderShotPreview(data);
      if ((data.matched || []).length) applyShotPrices();
      else toast('No Excel rows matched this container. Check variety, label, size, and pack type.', true);
    } catch (e) { toast(e.message || 'Could not read Excel file.', true); }
  };
  box.querySelector('.op-xlsx-in')?.addEventListener('change', e => {
    const file = e.target.files && e.target.files[0];
    attachPriceXlsx(file);
  });
  const applyShotPrices = () => {
    if (!shotLast || !(shotLast.matched || []).length) { toast('Parse preview first.', true); return; }
    let n = 0;
    for (const m of shotLast.matched) {
      const target = m.row || m.entry;
      for (const lab of box.querySelectorAll('.op-line')) {
        let spec;
        try { spec = JSON.parse(lab.querySelector('[data-spec]')?.dataset.spec || '{}'); } catch { continue; }
        if (!fruitMatch(spec, target, c.species)) continue;
        if (U(spec.label) !== U(m.entry.label) || U(spec.variety) !== U(m.entry.variety) || U(spec.size) !== U(m.entry.size)) continue;
        const pr = lab.querySelector('.op-pr');
        if (pr) { pr.value = String(m.entry.price); pr.classList.add('op-pr-filled'); n++; }
        break;
      }
    }
    paintTotals();
    const miss = (shotLast.unmatched || []).length + (shotLast.ambiguous || []).length;
    toast(miss
      ? `Filled ${n} price${n === 1 ? '' : 's'}. ${miss} combination${miss === 1 ? '' : 's'} need your review (listed below).`
      : `Filled ${n} price${n === 1 ? '' : 's'} for ${fmt(day)}.`);
  };
  const snapshotOpDrafts = (skipProbe = null) => {
    const drafts = [];
    for (const lab of box.querySelectorAll('.op-line')) {
      const pr = lab.querySelector('.op-pr');
      const bx = lab.querySelector('.op-bx');
      if (!pr) continue;
      let spec;
      try { spec = JSON.parse(pr.dataset.spec || '{}'); } catch { continue; }
      if (skipProbe && fruitMatch(spec, skipProbe, c.species)) continue;
      const price = String(pr.value || '').trim();
      const boxes = String(bx?.value || '').trim();
      if (!price && !boxes) continue;
      drafts.push({ spec, price, boxes });
    }
    return drafts;
  };
  const applyRestoredDrafts = (drafts) => {
    if (!drafts?.length) return 0;
    let n = 0;
    for (const d of drafts) {
      for (const lab of box.querySelectorAll('.op-line')) {
        const pr = lab.querySelector('.op-pr');
        const bx = lab.querySelector('.op-bx');
        if (!pr) continue;
        let spec;
        try { spec = JSON.parse(pr.dataset.spec || '{}'); } catch { continue; }
        if (!fruitMatch(spec, d.spec, c.species)) continue;
        if (d.price) { pr.value = d.price; pr.classList.add('op-pr-filled'); }
        if (bx && d.boxes !== '') bx.value = d.boxes;
        n++;
        break;
      }
    }
    if (n) paintTotals();
    return n;
  };
  const persistDay = async () => {
    if (!assertPricesHaveBoxes()) return false;
    const l = list();
    const saved = [];
    for (const p of l) {
      const fromDesp = comboBoxesOf(c, p);
      let avail = boxesAvailable(c, day, p);
      if (!fromDesp) {
        const t = Number(p._total) || 0;
        avail = t > 0 ? Math.max(0, t - boxesSoldOtherDays(c, day, p)) : Infinity;
      }
      let bx = p.boxes;
      const entry = {
        species: String(p.species || ''), variety: String(p.variety || ''), netWeight: String(p.netWeight || ''),
        packType: String(p.packType || ''), label: String(p.label || ''), category: String(p.category || ''),
        size: String(p.size || ''), price: String(p.price).trim(),
      };
      // V226 · every price requires Boxes sold > 0 (blocked earlier by assertPricesHaveBoxes)
      if (Number.isNaN(Number(bx))) { toast(`${p.variety || ''} ${p.size}: boxes must be a number.`, true); return false; }
      bx = Math.round(Number(bx) * 1000) / 1000;
      if (!(bx > 0)) { assertPricesHaveBoxes(); return false; }
      if (Number.isFinite(avail) && bx > avail + 1e-9) {
        toast(`${p.variety || ''} ${p.size}: ${bx} boxes > ${avail} remaining for this day (other days already used ${(fromDesp || Number(p._total) || 0) - avail}).`, true);
        return false;
      }
      entry.boxes = bx;
      saved.push(entry);
    }
    const prices = {};
    for (const [d, v] of Object.entries(c.prices || {})) {
      if (d === day) continue;
      prices[d] = Array.isArray(v) ? v.map(x => ({ ...x })) : parsePrices(v).map(x => ({ ...x }));
    }
    if (!Object.keys(c.prices || {}).length && isISO(c.salesStart) && c.openingPrices && day !== c.salesStart) {
      prices[c.salesStart] = parsePrices(c.openingPrices);
    }
    if (saved.length) prices[day] = saved; else delete prices[day];
    for (const d of Object.keys(prices)) {
      if (!Array.isArray(prices[d]) || !prices[d].some(p => String(p.price || '').trim())) delete prices[d];
    }
    for (const p of saved) {
      const total = comboBoxesOf(c, p);
      if (!total) continue;
      let sold = 0;
      for (const d of Object.keys(prices).filter(isISO).sort()) {
        for (const x of prices[d]) {
          if (!fruitMatch(x, p, c.species) || !String(x.price || '').trim()) continue;
          const b = boxesExplicit(x);
          if (b !== null) sold += b;
        }
      }
      if (sold > total + 1e-9) { toast(`${p.variety || ''} ${p.size}: ${sold} boxes across days > ${total} in Despachos.`, true); return false; }
    }
    const patch = { prices };
    if (day === c.salesStart || !prices[c.salesStart]) patch.openingPrices = priceText(prices[c.salesStart] || []);
    const ok = await patchContainer(c, patch);
    if (ok) {
      const got = priceList(c, day);
      const missing = saved.filter(s => !got.some(g => fruitMatch(g, s, c.species) && boxesExplicit(g) === s.boxes));
      if (missing.length) toast('Boxes did not save — restart "Start Kuai Tracking" and try again (Ctrl+F5).', true);
    }
    return ok;
  };
  const close = async save => {
    // V226 · Save and Cancel both blocked if any price lacks Boxes sold
    if (!assertPricesHaveBoxes()) return;
    if (save) { if (await persistDay() === false) return; }
    closeFilter();
    box.remove(); td.classList.remove('editing'); renderContainers();
  };
  box.querySelector('.op-day').addEventListener('change', async e => {
    const next = e.target.value;
    if (await persistDay() === false) { e.target.value = day; return; }
    closeFilter();
    box.remove(); td.classList.remove('editing');
    editOpeningPrices(td, c, next);
  });
  box.addEventListener('click', e => {
    const fh = e.target.closest('.op-fh');
    if (fh && !e.target.closest('[data-a]')) {
      const k = fh.dataset.opf;
      const col = OP_FCOLS.find(x => x.k === k);
      if (col) {
        if (fpop && fpop.dataset.opkey === k) { closeFilter(); return; }
        openOpFilter(fh, k, col.t);
        if (fpop) fpop.dataset.opkey = k;
      }
      return;
    }
    const shotFix = e.target.closest('.op-shot-fix');
    if (shotFix) {
      e.preventDefault();
      e.stopPropagation();
      openShotFieldPicker(shotFix);
      return;
    }
    const act = e.target.closest('[data-a]')?.dataset.a; if (!act) return;
    if (act === 'opalertdismiss') { e.preventDefault(); hideOpAlert(); return; }
    if (act === 'pasteprices') {
      e.preventDefault();
      const panel = box.querySelector('#opShotPanel');
      const note = panel?.querySelector('.dnote');
      if (note) {
        note.innerHTML = `Each <b>Label</b> starts a new group (Label + Variety + optional Packing). Next lines = Size Price. Ranges like <b>280-320</b> → average. Enter = new line; Parse / Fill / Hide = click only. Prices for <b>${esc(fmt(day))}</b> only.`;
      }
      showShotPanel();
      return;
    }
    if (act === 'xlsxprices') {
      e.preventDefault();
      const inp = box.querySelector('.op-xlsx-in');
      if (inp) { inp.value = ''; inp.click(); }
      return;
    }
    if (act === 'shotparse') { e.preventDefault(); parseShotText(); return; }
    if (act === 'shotapply') { e.preventDefault(); applyShotPrices(); return; }
    if (act === 'shotpackapply') {
      e.preventDefault();
      const sel = box.querySelector('.op-shot-packsel');
      applyShotPackingToMissing(sel?.value || '');
      return;
    }
    if (act === 'shotclose') {
      e.preventDefault();
      const panel = box.querySelector('#opShotPanel');
      if (panel) panel.hidden = true;
      return;
    }
    if (act === 'redistrib') {
      e.preventDefault();
      e.stopPropagation();
      const btn = e.target.closest('[data-a="redistrib"]');
      const lab = btn?.closest('.op-line');
      let probe;
      try { probe = JSON.parse(btn.dataset.spec || '{}'); } catch { return; }
      const draftPrice = lab?.querySelector('.op-pr')?.value?.trim() || '';
      const draftBoxes = lab?.querySelector('.op-bx')?.value?.trim() || '';
      if (!draftPrice && !pricedDaysOf(c).some(d => priceList(c, d).some(x => fruitMatch(x, probe, c.species) && String(x.price || '').trim()))) {
        toast('Type a price for this fruit first, then click Left to redistribute boxes.', true);
        return;
      }
      const keepDrafts = snapshotOpDrafts(probe);
      const shotText = box.querySelector('#opShotTa')?.value || '';
      const shotOpen = !!(box.querySelector('#opShotPanel') && !box.querySelector('#opShotPanel').hidden);
      const shotData = shotLast ? {
        entries: allShotEntries(),
        matched: (shotLast.matched || []).map(m => ({ ...m, entry: { ...m.entry }, row: m.row ? { ...m.row } : m.row })),
        unmatched: (shotLast.unmatched || []).map(e => ({ ...e })),
        ambiguous: (shotLast.ambiguous || []).map(a => ({ ...a, entry: { ...a.entry }, rows: (a.rows || []).map(r => ({ ...r })) })),
        warnings: [...(shotLast.warnings || [])],
      } : null;
      openBoxesByDayDlg(c, probe, {
        currentDay: day,
        draftPrice: draftPrice || undefined,
        draftBoxes: draftBoxes || undefined,
        total: Number(btn.dataset.total) || comboBoxesOf(c, probe),
        onDone: () => {
          closeFilter();
          box.remove();
          td.classList.remove('editing');
          const fresh = state.containers.find(x => x.key === c.key) || c;
          // V167 · reopen with other Fill-matched prices still in the inputs
          editOpeningPrices(td, fresh, day, {
            drafts: keepDrafts,
            shotText,
            shotOpen,
            shotData,
          });
        },
      });
      return;
    }
    if (act === 'fill') {
      let filled = 0, cleared = 0, blocked = 0;
      for (const lab of box.querySelectorAll('.op-line')) {
        if (lab.hidden) continue;
        const pr = lab.querySelector('.op-pr');
        const bx = lab.querySelector('.op-bx');
        if (!pr || !bx) continue;
        if (String(pr.value || '').trim()) {
          const avail = Number(bx.dataset.avail);
          if (Number.isFinite(avail) && avail <= 0) { blocked++; continue; }
          bx.value = Number.isFinite(avail) ? String(avail) : '';
          filled++;
        } else if (String(bx.value || '').trim()) {
          bx.value = '';
          cleared++;
        }
      }
      paintTotals();
      if (filled || cleared) {
        const bits = [];
        if (filled) bits.push(`${filled} filled`);
        if (cleared) bits.push(`${cleared} cleared`);
        toast(`Fill · ${bits.join(', ')}.`);
      } else if (blocked) {
        toast('No boxes left (Left = 0). Click the red 0 to redistribute boxes by day.');
      } else toast('Fill · put a price first to fill Boxes sold, or clear a price to clear boxes.');
      return;
    }
    if (act === 'add') {
      const v = cls => box.querySelector(cls)?.value.trim() || '';
      const p = { species: U(v('.op-ns')), variety: U(v('.op-nv')), netWeight: kgUI(v('.op-nw')), packType: U(v('.op-np')), label: U(v('.op-nl')), category: U(v('.op-nc')), size: U(v('.op-nz')) };
      if (!p.size || !p.variety) { toast('Type at least the variety and the size.', true); return; }
      if ([...box.querySelectorAll('.op-list input.op-pr')].some(i => specKey(JSON.parse(i.dataset.spec)) === specKey(p))) { toast('That fruit is already in the list.'); return; }
      box.querySelector('.op-list .dnote')?.remove();
      box.querySelector('.op-list').insertAdjacentHTML('beforeend', line(p, { total: v('.op-nt'), boxes: v('.op-nb'), price: v('.op-npr') }));
      ['.op-nv', '.op-nw', '.op-np', '.op-nl', '.op-nc', '.op-nz', '.op-nt', '.op-nb', '.op-npr'].forEach(cl => { const el = box.querySelector(cl); if (el) el.value = ''; });
      applyOpFilters();
      box.querySelector('.op-list .op-line:last-child .op-pr')?.focus(); paintTotals(); place();
      return;
    }
    close(act === 'save');
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') { if (fpop) { closeFilter(); return; } close(false); }
    if (e.key === 'Enter') {
      // V156 · Enter in paste box = new line only (Parse / Fill / Hide are click-only)
      if (e.target.closest('.op-shot-ta, textarea, #opShotPanel')) return;
      if (e.target.closest('.op-add')) box.querySelector('[data-a="add"]').click();
      else close(true);
    }
  });
  // V167 · after Boxes-by-day split, put Fill-matched prices back and keep paste preview
  if (restoreOpts && typeof restoreOpts === 'object') {
    const n = applyRestoredDrafts(restoreOpts.drafts);
    if (restoreOpts.shotOpen || restoreOpts.shotText) {
      showShotPanel(restoreOpts.shotText != null ? restoreOpts.shotText : undefined);
      if (restoreOpts.shotData) renderShotPreview(restoreOpts.shotData);
    }
    if (n) toast(`Kept ${n} filled price${n === 1 ? '' : 's'} after box split.`);
    place();
  }
  return true;
}
// % of Container Sold: pallets sold per day after the opening, until 100%
function editSoldByDay(td, c) {
  if (!isISO(c.salesStart)) { toast('Set the Sales Start date first.', true); return; }
  closeBoxes();
  const end = isISO(c.salesEnd) && c.salesEnd < todayISO() ? c.salesEnd : todayISO();
  const days = [];
  for (let d = new Date(c.salesStart + 'T12:00'); ; ) { d.setDate(d.getDate() + 1); const iso = d.toISOString().slice(0, 10); if (iso > end) break; days.push(iso); }
  for (const d of Object.keys(c.soldByDay || {})) if (!days.includes(d)) days.push(d);
  days.sort();
  td.classList.add('editing');
  const box = document.createElement('div'); box.className = 'opbox sold';
  box.innerHTML = `<div class="op-head">Pallets sold · ${esc(c.containerNo || c.vesselCode)} · ${palletsOf(c)} pallets</div>
    <div class="op-list"><label class="op-line"><span>${fmt(c.salesStart)} · opening</span><b>${num(c.openingSold) ?? '—'}</b></label>
    ${days.map(d => `<label class="op-line"><span>${fmt(d)}</span><input data-day="${d}" inputmode="decimal" value="${esc(c.soldByDay?.[d] ?? '')}" aria-label="Pallets sold on ${fmt(d)}"></label>`).join('') || '<div class="dnote">No days after the opening yet.</div>'}</div>
    <div class="op-prev"></div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="cancel">Cancel</button><button type="button" class="btn hot" data-a="save">Save</button></div>`;
  document.body.appendChild(box);
  const rc = td.getBoundingClientRect(); box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px'; box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px';
  const read = () => { const o = {}; box.querySelectorAll('[data-day]').forEach(i => { if (i.value.trim()) o[i.dataset.day] = i.value.trim(); }); return o; };
  const prev = () => { const t = { ...c, soldByDay: read() }; const s = soldCum(t); const n = s.length ? s[s.length - 1][1] : 0; box.querySelector('.op-prev').textContent = `${n} of ${palletsOf(c)} pallets sold · ${Math.min(100, Math.round(n / palletsOf(c) * 100))}%`; };
  prev(); box.addEventListener('input', prev);
  [...box.querySelectorAll('[data-day]')].pop()?.focus();
  const close = async save => {
    if (save) { const o = read(); if (Object.values(o).some(v => num(v) === null)) { toast('Type numbers of pallets only.', true); return; } await patchContainer(c, { soldByDay: o }); }
    box.remove(); renderContainers();
  };
  box.addEventListener('click', e => { const a = e.target.closest('[data-a]')?.dataset.a; if (a) close(a === 'save'); });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') close(false); if (e.key === 'Enter') close(true); });
}
/** Same ship = same Vessel Name (+ Air vs Sea). Not Vessel Code — one ship has many codes. */
const vesselNameKey = c => {
  const name = String(c?.vesselName || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!name) return '';
  const t = isAir(c) ? 'A' : 'M';
  return t + '|' + name;
};
const sameVesselContainers = c => {
  const k = vesselNameKey(c);
  if (!k) return [c];
  return (state.containers || []).filter(x => vesselNameKey(x) === k);
};
/** Ask whether ETA change applies to every container of this Vessel Name. */
function askEtaVesselScope(c, dateLabel) {
  const sibs = sameVesselContainers(c);
  if (sibs.length <= 1) return Promise.resolve('one');
  return new Promise(resolve => {
    document.querySelectorAll('.opbox.eta-scope-box').forEach(el => el.remove());
    const box = document.createElement('div');
    box.className = 'opbox eta-scope-box';
    const ship = esc(c.vesselName || c.vesselCode || c.key);
    const when = dateLabel ? esc(dateLabel) : 'cleared (back to Original)';
    const codes = [...new Set(sibs.map(x => x.vesselCode).filter(Boolean))].slice(0, 8);
    const codesNote = codes.length
      ? ` Vessel codes on this ship: <b>${codes.map(esc).join(', ')}${sibs.length > codes.length ? '…' : ''}</b>.`
      : '';
    box.innerHTML = `<div class="op-head">ETA for the whole vessel?</div>
      <p class="op-prev">Vessel name <b>${ship}</b> has <b>${sibs.length}</b> containers (different Vessel Codes). They should normally share the <b>same ETA</b>.${codesNote}</p>
      <p class="op-prev">Apply <b>${when}</b> to <b>all</b> containers of this vessel? Choose “Only this container” only in exceptional cases.</p>
      <div class="op-foot">
        <button type="button" class="btn hot" data-a="all">Yes — all ${sibs.length} containers</button>
        <button type="button" class="btn ghost" data-a="one">Only this container</button>
        <button type="button" class="btn ghost" data-a="cancel">Cancel</button>
      </div>`;
    document.body.appendChild(box);
    box.style.top = '20%';
    box.style.left = '50%';
    box.style.transform = 'translateX(-50%)';
    const done = v => { box.remove(); resolve(v); };
    box.addEventListener('click', e => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'all' || a === 'one' || a === 'cancel') done(a);
    });
    box.addEventListener('keydown', e => { if (e.key === 'Escape') done('cancel'); });
    box.querySelector('[data-a="all"]')?.focus();
  });
}
/** Ask whether this ATA date applies to every Vessel Code on the same Vessel Name. */
function askAtaVesselScope(c, iso) {
  const sibs = sameVesselContainers(c);
  if (!isISO(iso) || !String(c.vesselName || '').trim() || sibs.length <= 1) return Promise.resolve('one');
  return new Promise(resolve => {
    document.querySelectorAll('.opbox.ata-scope-box').forEach(el => el.remove());
    const box = document.createElement('div');
    box.className = 'opbox ata-scope-box';
    const ship = esc(c.vesselName);
    const codes = [...new Set(sibs.map(x => x.vesselCode).filter(Boolean))];
    const shown = codes.slice(0, 10);
    const more = codes.length - shown.length;
    box.innerHTML = `<div class="op-head">Apply this ATA to the whole vessel?</div>
      <p class="op-prev">Vessel name <b>${ship}</b> has <b>${sibs.length}</b> containers (different Vessel Codes). ATA <b>${esc(fmt(iso))}</b>.</p>
      <p class="op-prev">Apply this date to every Vessel Code on this vessel, or only to <b>${esc(c.vesselCode || c.containerNo || 'this one')}</b>?</p>
      <p class="dnote">${shown.map(esc).join(', ')}${more > 0 ? ` and ${more} more` : ''}</p>
      <div class="op-foot">
        <button type="button" class="btn hot" data-a="all">All vessel codes on this vessel</button>
        <button type="button" class="btn ghost" data-a="one">Only this Vessel Code</button>
        <button type="button" class="btn ghost" data-a="cancel">Cancel</button>
      </div>`;
    document.body.appendChild(box);
    box.style.top = '18%';
    box.style.left = '50%';
    box.style.transform = 'translateX(-50%)';
    const done = v => { box.remove(); resolve(v); };
    box.addEventListener('click', e => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'all' || a === 'one' || a === 'cancel') done(a);
    });
    box.addEventListener('keydown', e => { if (e.key === 'Escape') done('cancel'); });
    box.querySelector('[data-a="all"]')?.focus();
  });
}
/** Save an ATA date. Same Vessel Name can share it after the user confirms. Returns 'one', 'all', or false if cancelled. */
async function saveAta(c, iso) {
  if (!isISO(iso)) return (await patchContainer(c, { ata: iso })) ? 'one' : false;
  if (String(c.ata || '') === iso) return 'one';
  const scope = await askAtaVesselScope(c, iso);
  if (scope === 'cancel') return false;
  const targets = scope === 'all' ? sameVesselContainers(c) : [c];
  let n = 0;
  const skipped = [];
  for (const x of targets) {
    if (String(x.ata || '') === iso) { n++; continue; }
    const err = dateOrderError(x, { ata: iso });
    if (err) { skipped.push(x.vesselCode || x.containerNo || x.key); continue; }
    if (await patchContainer(x, { ata: iso })) n++;
  }
  if (scope === 'all' && targets.length > 1) {
    const ship = c.vesselName || 'this vessel';
    toast(skipped.length
      ? `ATA ${fmt(iso)} saved on ${n} container${n === 1 ? '' : 's'} of ${ship}. Not changed: ${skipped.join(', ')} (Sales Start or Sales End is before this ATA).`
      : `ATA ${fmt(iso)} saved on ${n} container${n === 1 ? '' : 's'} of ${ship}.`);
  }
  return scope;
}
function etaPatchForContainer(x, v, mode) {
  // mode: first original | update/clear updated. Mirror the same intent on each sibling.
  const orig = etaOriginalOf(x);
  if (!orig) {
    if (!v) return null;
    return { eta: v, etaUpdated: '' };
  }
  if (!v || v === orig) return { etaUpdated: '' };
  return { etaUpdated: v };
}
// V66/V88 · ETA: Original is fixed (first date); ETA Updated is editable here (or via Despacho upload).
function showEta(td, c) {
  closeBoxes();
  td.classList.add('editing');
  const orig = etaOriginalOf(c);
  const upd = etaUpdatedOf(c);
  const canEdit = !!state.edit;
  const box = document.createElement('div');
  box.className = 'opbox eta-box';
  box.innerHTML = `<div class="op-head">ETA · ${esc(c.containerNo || c.vesselCode || c.key)}</div>
    <div class="eta-view">
      <div><span>ETA Original</span><b>${orig ? esc(fmt(orig)) : '—'}</b></div>
      <div><span>ETA Updated</span>
        ${canEdit
          ? `<input type="date" id="etaUpdIn" value="${esc(upd || '')}" aria-label="ETA Updated">`
          : `<b class="${upd ? 'eta-upd-val' : ''}">${upd ? esc(fmt(upd)) : '—'}</b>`}
      </div>
    </div>
    <p class="op-prev">The grid shows <b>Updated</b> when set; otherwise Original. Status uses that date. <b>ETA vs ATA</b> always uses Original. Original never changes here — clear Updated to go back to Original.${canEdit ? '' : ' Turn on Edit mode to change ETA Updated.'}</p>
    <div class="op-foot">${canEdit ? '<button type="button" class="btn hot" data-a="save">Save</button>' : ''}<button type="button" class="btn ghost" data-a="close">Close</button></div>`;
  document.body.appendChild(box);
  const rc = td.getBoundingClientRect();
  box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px';
  box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px';
  const close = () => { box.remove(); td.classList.remove('editing'); };
  const save = async () => {
    if (!canEdit) { toast('Turn on Edit mode in Settings to change ETA Updated.', true); return; }
    const v = (box.querySelector('#etaUpdIn')?.value || '').trim();
    if (v && !isISO(v)) { toast('ETA Updated must be a valid date.', true); return; }
    const patch = {};
    if (!orig) {
      if (!v) { toast('Set a date for the first ETA (it becomes ETA Original).', true); return; }
      if (v === c.eta) { close(); return; }
      patch.eta = v;
      patch.etaUpdated = '';
    } else {
      if (v === (upd || '')) { close(); return; }
      if (v && v === orig) patch.etaUpdated = '';
      else patch.etaUpdated = v;
    }
    const dateLabel = v ? fmt(v) : '';
    const scope = await askEtaVesselScope(c, dateLabel);
    if (scope === 'cancel') return;
    const targets = scope === 'all' ? sameVesselContainers(c) : [c];
    let n = 0;
    for (const x of targets) {
      const p = x.key === c.key ? patch : etaPatchForContainer(x, v, !orig ? 'first' : 'upd');
      if (!p) continue;
      if (await patchContainer(x, p)) n++;
    }
    close();
    renderContainers();
    if (scope === 'all' && targets.length > 1) toast(`ETA updated on ${n} container${n === 1 ? '' : 's'} of ${c.vesselName || c.vesselCode || 'vessel'}.`);
    else toast(patch.eta ? 'ETA Original saved.' : (v ? 'ETA Updated saved.' : 'ETA Updated cleared.'));
  };
  box.addEventListener('click', e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'save') save();
    else if (a === 'close') close();
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && canEdit) { e.preventDefault(); save(); }
  });
  const inp = box.querySelector('#etaUpdIn');
  if (inp) { inp.focus(); try { inp.showPicker?.(); } catch { } }
  else box.querySelector('[data-a="close"]')?.focus();
  return true;
}
/** Comments / Survey / Claim: large resizable note box (× to close; drag corner to resize). */
function editNoteBox(td, c, k) {
  closeBoxes();
  const col = CCOLS.find(x => x.k === k);
  const title = col?.t || k;
  const canEdit = !!state.edit && !state.viewOnly;
  td.classList.add('editing');
  const box = document.createElement('div');
  box.className = 'opbox note-box resizable';
  box.innerHTML = `<div class="op-head">${esc(title)} · ${esc(c.containerNo || c.vesselCode || c.key || '')}
      <button type="button" class="tip-x" data-a="close" aria-label="Close">×</button></div>
    <textarea class="note-ta" ${canEdit ? '' : 'readonly'} spellcheck="true"
      placeholder="${canEdit ? 'Type notes here…' : ''}">${esc(c[k] ?? '')}</textarea>
    <div class="op-foot">
      ${canEdit ? '<button type="button" class="btn hot" data-a="save">Save</button><span class="note-hint">Ctrl+Enter to save</span>' : ''}
      <button type="button" class="btn ghost" data-a="close">${canEdit ? 'Cancel' : 'Close'}</button>
    </div>`;
  document.body.appendChild(box);
  const rc = td.getBoundingClientRect();
  const w = Math.min(560, innerWidth - 24);
  const h = Math.min(340, innerHeight - 24);
  box.style.width = w + 'px';
  box.style.height = h + 'px';
  box.style.left = Math.max(8, Math.min(rc.left, innerWidth - w - 8)) + 'px';
  box.style.top = Math.max(8, Math.min(rc.bottom + 6, innerHeight - h - 8)) + 'px';
  const ta = box.querySelector('.note-ta');
  ta.focus();
  try { const n = ta.value.length; ta.setSelectionRange(n, n); } catch { }

  let done = false;
  const dismiss = () => {
    if (done) return; done = true;
    box.remove();
    td.classList.remove('editing');
  };
  const save = async () => {
    if (done) return;
    if (!canEdit) { dismiss(); return; }
    const v = ta.value.replace(/\s+$/g, '').replace(/^\s+/, '');
    done = true;
    box.remove();
    td.classList.remove('editing');
    if (v !== (c[k] ?? '')) await patchContainer(c, { [k]: v });
    renderContainers();
  };
  box.addEventListener('click', e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'save') save();
    else if (a === 'close') dismiss();
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); dismiss(); }
    if (canEdit && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });
  return true;
}
function startEdit(td, c) {
  const k = td.dataset.k, col = CCOLS.find(x => x.k === k);
  if (td.classList.contains('editing')) return;
  if (k === 'eta') { showEta(td, c); return; }
  if (k === 'openingPrices' && editOpeningPrices(td, c)) return;
  if (k === 'pct') { editSoldByDay(td, c); return; }
  if (k === 'qcReportRequested') return;
  if (k === 'comments' || k === 'survey' || k === 'claim') { editNoteBox(td, c, k); return; }
  td.classList.add('editing');
  const input = document.createElement('input');
  input.type = col.date ? 'date' : 'text';
  input.value = col.date ? (isISO(c[k]) ? c[k] : '') : (c[k] ?? '');
  if (k === 'status') { input.setAttribute('list', 'statusList'); }
  td.innerHTML = ''; td.appendChild(input); input.focus();
  if (col.date) { try { input.showPicker(); } catch { } } else if (input.select) try { input.select(); } catch { }
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    const v = input.value.trim();
    // a date cell that held text (e.g. "NO INFORMATION") is only replaced when a date is picked
    const unchanged = col.date && !v && !isISO(c[k]);
    if (save && !unchanged && v !== (c[k] ?? '') && k === 'ata' && isISO(v)) {
      await saveAta(c, v);
      renderContainers();
      return;
    }
    if (save && !unchanged && v !== (c[k] ?? '')) await patchContainer(c, { [k]: k === 'status' ? enStatus(v) : (k === 'salesCity' || k === 'client') ? v.toUpperCase() : v });
    renderContainers();
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
  // picking a day in the calendar saves it right away (no Enter needed)
  if (input.type === 'date') input.addEventListener('change', () => { if (input.value) finish(true); });
}

function dateOrderError(c, patch) {
  if (!['ata', 'salesStart', 'salesEnd'].some(k => k in patch)) return null;
  const m = { ...c, ...patch };
  const ok = v => isISO(v);
  if (ok(m.ata) && ok(m.salesStart) && m.salesStart < m.ata) return `Sales Start (${fmt(m.salesStart)}) cannot be before ATA (${fmt(m.ata)}).`;
  if (ok(m.ata) && ok(m.salesEnd) && m.salesEnd < m.ata) return `Sales End (${fmt(m.salesEnd)}) cannot be before ATA (${fmt(m.ata)}).`;
  if (ok(m.salesStart) && ok(m.salesEnd) && m.salesEnd < m.salesStart) return `Sales End (${fmt(m.salesEnd)}) cannot be before Sales Start (${fmt(m.salesStart)}).`;
  return null;
}
// Prices of a container for one day (Containers > Opening Prices, saved per date)
const pricesFor = (c, date) => priceText(priceList(c, date));
// Daily Sales of a day: only when Tracking has Sales Prices for that date.
// Sales Start that day -> OPENING; any later day with prices -> FOLLOWING UP (even if Sales End is set).
function dailyStatusFor(c, date) {
  if (!priceList(c, date).some(p => String(p.price || '').trim())) return null;
  if (isISO(c.salesStart) && c.salesStart === date) return 'OPENING';
  if (isISO(c.salesStart) && c.salesStart < date) return 'FOLLOWING UP';
  return 'FOLLOWING UP';
}
// Today's Daily Sales rows of a container always match Containers: added, updated (price, status, client, market...) or removed.
async function syncDailyFrom(c, date = todayISO()) {
  const k = ckey(c);
  const mine = state.daily.filter(d => d.date === date && (tOf(d.transport) || 'M') + vkey(d.vesselCode) === k);
  const status = dailyStatusFor(c, date);
  const want = status ? rowsWithPrices(c, date, status) : [];
  const res = { added: 0, updated: 0, removed: 0 };
  const left = new Set(mine.map(d => d.id));
  const toAdd = [];
  for (const w of want) {
    const ex = mine.find(d => left.has(d.id) && dailySig(d) === dailySig(w));
    if (!ex) { toAdd.push(w); continue; }
    left.delete(ex.id);
    const patch = {};
    for (const f of ['status', 'client', 'market', 'transport', 'species', 'vesselName', 'price']) if (String(ex[f] ?? '') !== String(w[f] ?? '')) patch[f] = w[f] ?? '';
    if (Object.keys(patch).length) { try { Object.assign(ex, await api('/api/daily/' + ex.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })); res.updated++; } catch { } }
  }
  for (const id of left) { try { await api('/api/daily/' + id, { method: 'DELETE' }); res.removed++; } catch { } }
  if (left.size) { state.daily = state.daily.filter(d => !left.has(d.id)); left.forEach(id => state.dSel.delete(id)); }
  if (toAdd.length) { await addDaily(toAdd); res.added = toAdd.length; }
  return res;
}
async function patchContainer(c, patch) {
  if (isHistSeason() || c.readOnly) { toast('Season 2025-2026 is read-only.', true); return false; }
  if ('openingSold' in patch) { patch.openingSold = String(patch.openingSold ?? '').trim(); if (patch.openingSold && num(patch.openingSold) === null) { toast('% Sold at Opening: type the number of pallets sold at the opening.', true); return false; } }
  if ('qcReportRequested' in patch) {
    patch.qcReportRequested = normQcReq(patch.qcReportRequested);
  }
  if ('openingSold' in patch || 'soldByDay' in patch) {
    // the day the container reaches 100% becomes its Sales End
    const t = { ...c, ...patch }, full = soldCum(t).find(([, n]) => n >= palletsOf(t));
    if (full && t.salesEnd !== full[0]) { patch.salesEnd = full[0]; patch.salesEndAuto = '1'; toast(`${c.containerNo || c.vesselCode}: 100% sold on ${fmt(full[0])}, Sales End filled.`); }
    else if (!full && c.salesEndAuto === '1' && c.salesEnd) { patch.salesEnd = ''; patch.salesEndAuto = ''; }
  } else if ('salesEnd' in patch) patch.salesEndAuto = '';
  const err = dateOrderError(c, patch);
  if (err) { toast(`${c.containerNo || c.vesselCode}: ${err} Not saved.`, true); return false; }
  const prevPriceDays = Object.keys(c.prices || {});
  try {
    const upd = await api('/api/container/' + c.key, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    Object.assign(c, upd);
    if (['salesStart', 'salesEnd', 'prices', 'openingPrices'].some(f => f in patch)) queueAutoSave();
    if (['salesStart', 'salesEnd', 'client', 'salesCity', 'transport', 'species', 'vesselName', 'vesselCode', 'prices', 'openingPrices'].some(f => f in patch)) {
      // sync current price days AND days that were removed, so Daily / Total Sales drop deleted prices
      const days = ('prices' in patch || 'openingPrices' in patch)
        ? [...new Set([...prevPriceDays, ...Object.keys(c.prices || {}), ...(isISO(c.salesStart) ? [c.salesStart] : [])])]
        : [...new Set(state.daily.filter(d => (tOf(d.transport) || 'M') + vkey(d.vesselCode) === ckey(c)).map(d => d.date).concat(todayISO()))];
      for (const d of (days.length ? days : [todayISO()])) await syncDailyFrom(c, d);
      invalidateSalesCaches();
      if (!$('#tab-daily').hidden) renderDaily();
      if (!$('#tab-total').hidden) renderTotal();
    }
    return true;
  } catch (e) { toast('Could not save: ' + e.message, true); return false; }
}

// ---------- daily sales ----------
const DCOLS = [
  { k: 'status', t: 'Status' }, { k: 'transport', t: 'Transportation' }, { k: 'date', t: 'Sales Date', date: 1 }, { k: 'client', t: 'Client' }, { k: 'market', t: 'Market' },
  { k: 'vesselCode', t: 'Vessel Code' }, { k: 'containerNo', t: 'Container No.', derived: 1 }, { k: 'vesselName', t: 'Vessel Name', derived: 1 }, { k: 'species', t: 'Species' }, { k: 'variety', t: 'Variety' }, { k: 'netWeight', t: 'Net Weight' }, { k: 'packType', t: 'Packing Type' },
  { k: 'label', t: 'Label' }, { k: 'size', t: 'Size' }, { k: 'price', t: 'Sales Price' },
];
const isAir = c => /^A/i.test(String(c.transport || '').trim());
const ckey = c => (isAir(c) ? 'A' : 'M') + vkey(c.vesselCode);
const codeKey = code => { const s = String(code || '').trim().toUpperCase(); return { t: /^A(?=\d)/.test(s) ? 'A' : /^M(?=\d)/.test(s) ? 'M' : '', k: vkey(s) }; };
// V77 · QC Reports: map keyed by normalized cargo id (A1, M1) from /api/qc-reports
const qcNormId = c => {
  const t = isAir(c) ? 'A' : 'M';
  const n = vkey(c.vesselCode);
  return n ? t + n : '';
};
const qcEntry = c => state.qc.map[qcNormId(c)] || null;
const qcFlags = c => {
  const e = qcEntry(c);
  const report = !!(e?.hasReport || (e?.files || []).some(f => f.kind === 'report'));
  const thermo = !!(e?.hasThermo || (e?.files || []).some(f => f.kind === 'thermo'));
  return { report, thermo, any: report || thermo || !!e?.has };
};
const qcHas = c => qcFlags(c).any;
const qcHasReport = c => qcFlags(c).report;
async function loadQcReports(force) {
  // Phone (github.io) cannot read Drive; QC YES/NO comes from the published snapshot (set in load()).
  if (REMOTE) return;
  try {
    const data = await api(force ? '/api/qc-reports?force=1' : '/api/qc-reports');
    state.qc.map = data.map || {};
    state.qc.scannedAt = data.scannedAt || Date.now();
  } catch (e) { console.warn('[qc]', e.message); }
}
function showQc(td, c) {
  const ent = qcEntry(c);
  if (!ent?.has && !qcFlags(c).any) { toast('No QC report or thermograph for this cargo.', true); return; }
  document.querySelectorAll('.opbox.qc-box').forEach(b => b.remove());
  const box = document.createElement('div');
  box.className = 'opbox qc-box';
  const code = ent?.display || qcNormId(c);
  const f = qcFlags(c);
  const rows = (ent?.files || []).map(file => {
    const kind = file.kind === 'report' ? 'QC Report' : file.kind === 'thermo' ? 'Thermograph' : 'Other';
    const dl = REMOTE
      ? `<span class="dnote">On PC</span>`
      : `<a class="btn hot qc-dl" href="/api/qc-reports/file?rel=${encodeURIComponent(file.rel)}" download="${esc(file.name)}">Download</a>`;
    return `<div class="qc-file">
      <div class="qc-file-meta"><b>${esc(file.label || file.name)}</b><small>${esc(kind)} · ${esc(file.name)}</small></div>
      ${dl}
    </div>`;
  }).join('') || '<p class="dnote">No PDF files in this folder.</p>';
  box.innerHTML = `<div class="op-head">QC Report / Thermograph · ${esc(code)}</div>
    <p class="op-prev">QC Report: <b>${f.report ? 'YES' : 'NO'}</b> · Thermograph: <b>${f.thermo ? 'YES' : 'NO'}</b>.${REMOTE ? ' File list from the last publish (PDFs open on the PC).' : ' Download each PDF separately.'}</p>
    <div class="qc-list">${rows}</div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="close">Close</button></div>`;
  document.body.appendChild(box);
  const rc = td.getBoundingClientRect();
  box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px';
  box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px';
  const close = () => { box.remove(); td.classList.remove('editing'); };
  box.addEventListener('click', e => { if (e.target.closest('[data-a="close"]')) close(); });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  td.classList.add('editing');
  box.querySelector('[data-a="close"]')?.focus();
}

// ---------- V90 · Frigga thermograph downloads (background; same idea as Kuai Temperature) ----------
const thermoKey = (code, vessel, transport) => `${String(transport || 'M').toUpperCase().startsWith('A') ? 'A' : 'M'}${vkey(vessel)}|${U(code)}`;
const thermoJobFor = (code, c) => {
  const id = state.thermo.byKey[thermoKey(code, c.vesselCode, c.transport)];
  return id ? state.thermo.jobs[id] : null;
};
function ensureThermoPanel() {
  let el = $('#thermoPanel');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'thermoPanel';
  el.className = 'thermo-panel';
  el.hidden = true;
  document.body.appendChild(el);
  return el;
}
function renderThermoPanel() {
  const el = ensureThermoPanel();
  // V218 · only in-progress jobs; ready/error leave the mini panel immediately (dialog handles ready)
  const jobs = Object.values(state.thermo.jobs).filter(j => j.status === 'queued' || j.status === 'running');
  if (!jobs.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = `<div class="thermo-panel-h">Thermograph downloads</div>` + jobs.map(j => {
    const pct = Math.round(j.progress || 0);
    return `<div class="thermo-panel-row ${j.status}"><b>${esc(j.display || '')}</b> · ${esc(j.deviceId)}<span>Downloading ${pct}%</span>
      <div class="thermo-bar-row"><button type="button" class="thermo-x" data-thermocancel="${esc(j.id)}" title="Cancel download" aria-label="Cancel download">×</button><div class="thermo-bar"><i style="width:${pct}%"></i></div></div></div>`;
  }).join('');
  if (!el._cancelBound) {
    el._cancelBound = true;
    el.addEventListener('click', e => {
      const btn = e.target.closest('[data-thermocancel]');
      if (btn) { e.preventDefault(); e.stopPropagation(); cancelThermoJob(btn.dataset.thermocancel); }
    });
  }
}
async function cancelThermoJob(id) {
  if (!id) return;
  try { await api('/api/thermo/job/' + id, { method: 'DELETE' }); } catch { }
  const job = state.thermo.jobs[id];
  if (job) {
    delete state.thermo.jobs[id];
    for (const [k, v] of Object.entries(state.thermo.byKey)) if (v === id) delete state.thermo.byKey[k];
  }
  state.thermo.queue = (state.thermo.queue || []).filter(x => x !== id);
  refreshThermoButtons();
  toast('Thermograph download cancelled.');
}
function refreshThermoButtons() {
  $$('.tip-thermo-dl').forEach(btn => {
    const code = btn.dataset.thermo;
    const vessel = btn.dataset.vessel;
    const transport = btn.dataset.transport;
    const id = state.thermo.byKey[thermoKey(code, vessel, transport)];
    const job = id ? state.thermo.jobs[id] : null;
    if (!job) {
      btn.disabled = false;
      btn.classList.remove('busy', 'done', 'err');
      btn.textContent = 'Download Thermograph';
      return;
    }
    const pct = Math.round(job.progress || 0);
    if (job.status === 'queued' || job.status === 'running') {
      btn.disabled = true;
      btn.classList.add('busy'); btn.classList.remove('done', 'err');
      btn.textContent = `Download Thermograph ${pct}%`;
    } else if (job.status === 'ready') {
      btn.disabled = false;
      btn.classList.add('done'); btn.classList.remove('busy', 'err');
      btn.textContent = 'Download Thermograph 100%';
    } else if (job.status === 'error') {
      btn.disabled = false;
      btn.classList.add('err'); btn.classList.remove('busy', 'done');
      btn.textContent = 'Retry Thermograph';
    }
  });
  renderThermoPanel();
}
function startThermoPoll() {
  if (state.thermo.poll) return;
  state.thermo.poll = setInterval(async () => {
    // If a thermo dialog was closed without clearing the lock, unblock so Ready popups can appear
    if (state.thermo.dialogBusy && !document.querySelector('.opbox.thermo-dlg')) {
      state.thermo.dialogBusy = false;
    }
    const active = Object.values(state.thermo.jobs).filter(j => j.status === 'queued' || j.status === 'running');
    if (!active.length && !state.thermo.queue.length && !state.thermo.dialogBusy) {
      clearInterval(state.thermo.poll); state.thermo.poll = null;
      refreshThermoButtons();
      return;
    }
    for (const j of active) {
      try {
        const next = await api('/api/thermo/job/' + j.id);
        if (!next || next.status === 'cancelled' || !state.thermo.jobs[j.id]) {
          if (state.thermo.jobs[j.id]) {
            delete state.thermo.jobs[j.id];
            for (const [k, v] of Object.entries(state.thermo.byKey)) if (v === j.id) delete state.thermo.byKey[k];
          }
          continue;
        }
        state.thermo.jobs[j.id] = { ...state.thermo.jobs[j.id], ...next };
        if (next.status === 'ready' && !state.thermo.jobs[j.id].queuedDialog) {
          state.thermo.jobs[j.id].queuedDialog = true;
          state.thermo.queue.push(j.id);
        }
        if (next.status === 'error') toast(`Thermograph ${next.deviceId}: ${next.error || 'failed'}`, true);
      } catch { }
    }
    refreshThermoButtons(); // hides mini panel as soon as status leaves queued/running
    pumpThermoDialogs();
  }, 1200);
}
async function startThermoDownload(code, vesselCode, transport) {
  if (REMOTE) { toast('Thermograph download only works on the PC with Frigga access.', true); return; }
  const key = thermoKey(code, vesselCode, transport);
  const existingId = state.thermo.byKey[key];
  const existing = existingId ? state.thermo.jobs[existingId] : null;
  if (existing && (existing.status === 'queued' || existing.status === 'running')) return;
  try {
    const job = await api('/api/thermo/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: code, vesselCode, transport }),
    });
    state.thermo.byKey[key] = job.id;
    state.thermo.jobs[job.id] = { ...job, consumed: false, queuedDialog: false };
    toast(`Thermograph ${job.deviceId}: download started.`);
    refreshThermoButtons();
    startThermoPoll();
  } catch (e) {
    toast(e.message || 'Could not start thermograph download.', true);
  }
}
function pumpThermoDialogs() {
  if (state.thermo.dialogBusy) {
    if (document.querySelector('.opbox.thermo-dlg')) return;
    state.thermo.dialogBusy = false;
  }
  const id = state.thermo.queue.shift();
  if (!id) return;
  const job = state.thermo.jobs[id];
  if (!job || job.status !== 'ready') {
    // skip stale queue entries and keep pumping
    if (state.thermo.queue.length) pumpThermoDialogs();
    return;
  }
  state.thermo.dialogBusy = true;
  showThermoReadyDialog(job);
}
function showThermoReadyDialog(job) {
  document.querySelectorAll('.opbox.thermo-dlg').forEach(b => b.remove());
  const box = document.createElement('div');
  box.className = 'opbox thermo-dlg';
  box.innerHTML = `<div class="op-head">Thermograph ready</div>
    <p class="op-prev">Do you want to download the thermograph of vessel <b>${esc(job.display)}</b> · thermograph code <b>${esc(job.deviceId)}</b>?</p>
    <div class="op-foot">
      <button type="button" class="btn hot" data-a="dl">Download</button>
      <button type="button" class="btn ghost" data-a="skip">Not now</button>
    </div>`;
  document.body.appendChild(box);
  box.style.top = '20%';
  box.style.left = Math.max(8, (innerWidth - 420) / 2) + 'px';
  const finish = () => { box.remove(); state.thermo.dialogBusy = false; pumpThermoDialogs(); };
  box.addEventListener('click', async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'skip') {
      job.consumed = true;
      refreshThermoButtons();
      finish();
      return;
    }
    if (a !== 'dl') return;
    // Browser download of the PDF
    const aEl = document.createElement('a');
    aEl.href = `/api/thermo/job/${job.id}/file`;
    aEl.download = job.fileName || `Termógrafo ${job.display} - ${job.deviceId}.pdf`;
    document.body.appendChild(aEl); aEl.click(); aEl.remove();
    box.remove();
    const done = () => {
      job.consumed = true;
      refreshThermoButtons();
      state.thermo.dialogBusy = false;
      pumpThermoDialogs();
    };
    const openView = async (preferPath) => {
      try {
        await api('/api/thermo/job/' + job.id + '/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(preferPath ? { path: preferPath } : {}),
        });
      } catch (err) {
        toast(err.message || 'Could not open thermograph.', true);
      }
    };
    // Visualization-link / other viewers: download + open only — never save or create QC folders
    if (!canSaveThermoToQc()) { await openView(); done(); return; }
    showThermoSaveQcDialog(job, done, openView);
  });
}
function showThermoSaveQcDialog(job, done, openView) {
  const box = document.createElement('div');
  box.className = 'opbox thermo-dlg';
  box.innerHTML = `<div class="op-head">Save to QC Reports?</div>
    <p class="op-prev">Do you want to save this file in QC Report 2026-2027?<br>
      <small>It will be saved in Google Drive and in the shared OneDrive GESEX folder (for other computers).</small></p>
    <div class="op-foot">
      <button type="button" class="btn hot" data-a="save">Save in QC folder</button>
      <button type="button" class="btn ghost" data-a="no">No thanks</button>
    </div>`;
  document.body.appendChild(box);
  box.style.top = '22%';
  box.style.left = Math.max(8, (innerWidth - 460) / 2) + 'px';
  box.addEventListener('click', async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'no') {
      box.remove();
      if (openView) await openView();
      done();
      return;
    }
    if (a !== 'save') return;
    try {
      let result = await api('/api/thermo/job/' + job.id + '/save-qc', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      if (result.needCreate) {
        box.remove();
        showThermoCreateFolderDialog(job, result.suggested || job.display, done, openView);
        return;
      }
      toast(`Saved ${result.fileName} in ${result.folder}.`);
      await loadQcReports(true);
      renderContainers();
      box.remove();
      // Prefer the saved QC copy when opening for view
      const savedPath = Array.isArray(result.written) && result.written[0] ? String(result.written[0]) : '';
      if (openView) await openView(savedPath || undefined);
      done();
    } catch (err) {
      toast(err.message || 'Could not save to QC folder.', true);
    }
  });
}
function showThermoCreateFolderDialog(job, suggested, done, openView) {
  const box = document.createElement('div');
  box.className = 'opbox thermo-dlg';
  box.innerHTML = `<div class="op-head">Create QC folder?</div>
    <p class="op-prev">Do you want to create the folder <b>${esc(suggested)}</b> because it does not exist yet?</p>
    <div class="op-foot">
      <button type="button" class="btn hot" data-a="yes">Create folder</button>
      <button type="button" class="btn ghost" data-a="no">Cancel</button>
    </div>`;
  document.body.appendChild(box);
  box.style.top = '24%';
  box.style.left = Math.max(8, (innerWidth - 420) / 2) + 'px';
  box.addEventListener('click', async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'no') {
      box.remove();
      if (openView) await openView();
      done();
      return;
    }
    if (a !== 'yes') return;
    try {
      const result = await api('/api/thermo/job/' + job.id + '/save-qc', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ createFolder: true }),
      });
      toast(`Created ${result.folder} and saved ${result.fileName}.`);
      await loadQcReports(true);
      renderContainers();
      box.remove();
      const savedPath = Array.isArray(result.written) && result.written[0] ? String(result.written[0]) : '';
      if (openView) await openView(savedPath || undefined);
      done();
    } catch (err) {
      toast(err.message || 'Could not create folder.', true);
    }
  });
}
const dk = code => { const { t, k } = codeKey(code); return (t || 'M') + k; };
const tOf = v => /^A/i.test(String(v || '').trim()) ? 'A' : /^M/i.test(String(v || '').trim()) ? 'M' : '';
let _vesselIndex = null;
function rebuildVesselIndex() {
  _vesselIndex = { exact: new Map(), any: new Map() };
  for (const c of state.containers || []) {
    const k = vkey(c.vesselCode);
    if (!k) continue;
    const tk = (isAir(c) ? 'A' : 'M') + k;
    if (!_vesselIndex.exact.has(tk)) _vesselIndex.exact.set(tk, []);
    _vesselIndex.exact.get(tk).push(c);
    if (!_vesselIndex.any.has(k)) _vesselIndex.any.set(k, []);
    _vesselIndex.any.get(k).push(c);
  }
}
function invalidateSalesCaches() {
  _salesCache = null;
  _fruitIndex = null;
  _aggCache = new Map();
  _vsBestCache = new Map();
  _vesselIndex = null;
}
// all containers with this vessel code (can be one Air and one Sea)
const allByVessel = code => {
  if (!_vesselIndex) rebuildVesselIndex();
  const { t, k } = codeKey(code);
  if (!k) return [];
  if (t) return _vesselIndex.exact.get(t + k) || [];
  return _vesselIndex.any.get(k) || [];
};
// transport (A / M) decides when the same code exists as Air and as Sea; without it Sea comes first
const byVessel = (code, transport) => {
  const hits = allByVessel(code);
  const t = tOf(transport);
  return (t && hits.find(c => ckey(c)[0] === t)) || hits.find(c => !isAir(c)) || hits[0];
};
// code as written in Daily Sales: air codes carry the A (A0001), sea codes go without letter (0001)
const dailyCode = c => String(c.vesselCode || '').replace(/^[MA](?=\d)/i, '');

function dViewDates() {
  if (!(state.dViewDates instanceof Set)) state.dViewDates = new Set(state._dCleared ? [] : [state.dViewDate || todayISO()]);
  return state.dViewDates;
}
function syncDailyDateFilter() {
  let isos = [...dViewDates()].filter(isISO).sort().reverse();
  state.dViewDate = isos[0] || todayISO();
  state.df.date = isos.length ? new Set(isos.map(fmt)) : new Set(['__none__']);
  return isos;
}
function openDailyDates(btn) {
  document.querySelectorAll('.ddate-pop').forEach(b => b.remove());
  const pending = new Set([...dViewDates()].filter(isISO));
  const box = document.createElement('div'); box.className = 'ddate-pop opbox';
  const listHTML = () => [...pending].sort().reverse().map(d => {
    const label = `${new Date(d + 'T12:00').toLocaleDateString('en-GB', { weekday: 'short' })} ${fmt(d)}${d === todayISO() ? ' · today' : ''}`;
    return `<div class="ddate-chip" data-d="${esc(d)}"><span>${esc(label)}</span><button type="button" class="ddate-x" data-rm="${esc(d)}" title="Remove">×</button></div>`;
  }).join('') || '<div class="dnote">No dates selected yet. Pick a date above and press OK.</div>';
  const paint = () => { const el = box.querySelector('.ddate-list'); if (el) el.innerHTML = listHTML(); };
  box.innerHTML = `<div class="op-head">Select one or more dates</div>
    <div class="ddate-add"><input type="date" id="dAddDate" aria-label="Pick a date"><button type="button" class="btn hot" data-a="ok-date">OK</button></div>
    <div class="ddate-list">${listHTML()}</div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="clear">Clear filters</button><button type="button" class="btn hot" data-a="apply">Apply</button></div>`;
  document.body.appendChild(box);
  const place = () => { const rc = btn.getBoundingClientRect(); box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px'; box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px'; };
  place();
  const applyPending = (close) => {
    state._dCleared = !pending.size;
    state.dViewDates = new Set(pending);
    syncDailyDateFilter();
    renderDaily();
    if (close) box.remove();
    else {
      const btn2 = $('#dViewBtn');
      if (btn2) { const rc = btn2.getBoundingClientRect(); box.style.top = Math.max(8, Math.min(rc.bottom + 4, innerHeight - box.offsetHeight - 8)) + 'px'; box.style.left = Math.max(8, Math.min(rc.left, innerWidth - box.offsetWidth - 8)) + 'px'; }
      paint(); place();
    }
    if (!pending.size) toast('Date filters cleared. Daily Sales is empty.');
  };
  box.addEventListener('click', e => {
    const rm = e.target.closest('[data-rm]')?.dataset.rm;
    if (rm) { pending.delete(rm); applyPending(false); return; }
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'ok-date') {
      const v = box.querySelector('#dAddDate')?.value;
      if (!isISO(v)) { toast('Pick a date, then press OK.', true); return; }
      pending.add(v); box.querySelector('#dAddDate').value = ''; paint(); place(); return;
    }
    if (a === 'clear') { pending.clear(); applyPending(false); return; }
    if (a === 'apply') applyPending(true);
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') box.remove();
    if (e.key === 'Enter' && e.target.id === 'dAddDate') { e.preventDefault(); box.querySelector('[data-a="ok-date"]').click(); }
  });
}
function renderDaily() {
  if (!_salesCache) _salesCache = allSales();
  state.dDate = '*';
  if (!state._dDefault) { state._dDefault = true; state.dViewDates = new Set([todayISO()]); state._dCleared = false; }
  const isos = syncDailyDateFilter();
  const label = !isos.length ? 'Date · none selected'
    : isos.length === 1 ? `Date · ${new Date(isos[0] + 'T12:00').toLocaleDateString('en-GB', { weekday: 'long' })} ${fmt(isos[0])}`
    : `Date · ${isos.length} days (${isos.slice(0, 3).map(fmt).join(' · ')}${isos.length > 3 ? '…' : ''})`;
  $('#dTodayLabel').innerHTML = `<button type="button" class="btn ghost ddate-btn" id="dViewBtn" title="Select one or more dates">${esc(label)}</button>`;

  const terms = state.q.toUpperCase().split(/\s+/).filter(Boolean);
  const compact = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  let rows = !isos.length ? [] : state.daily.filter(d => state.dDate === '*' || d.date === state.dDate);
  if (terms.length) rows = rows.filter(d => terms.every(t => {
    const blob = DCOLS.map(c => String(dailyField(d, c.k) ?? '')).join(' ').toUpperCase();
    const cno = byVessel(d.vesselCode, d.transport)?.containerNo || '';
    const needle = compact(t);
    return blob.includes(t) || Object.values(d).join(' ').toUpperCase().includes(t) || (needle && compact(cno).includes(needle));
  }));
  rows = rows.filter(d => String(d.price || '').trim());
  state._dbase = rows;
  rows = rows.filter(d => passes(state.df, k => dVal(d, k)));
  rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(a.status).localeCompare(String(b.status)) || String(a.vesselCode).localeCompare(String(b.vesselCode)) || String(a.variety).localeCompare(String(b.variety)) || String(a.size).localeCompare(String(b.size), undefined, { numeric: true }));
  // Copy for WeChat uses only these rows. Selections from other dates stay out of the picture.
  state._dShown = rows;
  const shownIds = new Set(rows.map(r => r.id));
  for (const id of [...state.dSel]) if (!shownIds.has(id)) state.dSel.delete(id);

  const selectable = rows.filter(r => !isGenericaLabel(r.label));
  const allSel = selectable.length && selectable.every(r => state.dSel.has(r.id));
  $('#dtable thead').innerHTML = `<tr><th class="ck"><input type="checkbox" id="dAll" ${allSel ? 'checked' : ''} aria-label="Select all except Generica" title="Select all except Generica"></th>` + DCOLS.map(c => `<th data-col="${c.k}" class="${state.df[c.k] ? 'filtered' : ''}" title="Click to filter">${c.t}<span class="fico">▾</span></th>`).join('') + '<th title="Fruit Color price minus the best other sale of the same fruit (same vessel), same day or any other day">vs Best Sale</th><th></th></tr>';
  const fcLow = fcLowerMap();
  const lowShown = rows.filter(d => fcLow.has(d.id)).length;
  $('#fcAlert').hidden = !lowShown;
  $('#fcAlert').textContent = lowShown ? `⚠ ${lowShown} Fruit Color / LOF price${lowShown > 1 ? 's are' : ' is'} below a non-LOF client for the same fruit (same vessel). See the vs Best Sale column.` : '';
  $('#dfoot').innerHTML = footHTML(rows.length, !isos.length ? 0 : state.daily.filter(d => state.dDate === '*' || d.date === state.dDate).length, 'row', state.df, Object.fromEntries(DCOLS.map(c => [c.k, c.t])), 'd');
  $('#dtable tbody').innerHTML = rows.map(r => `<tr class="${(r.status || '').toLowerCase().replace(/\s+/g, '-')} ${state.dSel.has(r.id) ? 'sel' : ''}" data-id="${r.id}">
    <td class="ck"><input type="checkbox" ${state.dSel.has(r.id) ? 'checked' : ''} aria-label="Select row"></td>` +
    DCOLS.map(c => {
      const val = dailyField(r, c.k);
      const body = c.k === 'status' ? (() => { const st = dailyStatus(r.status) || r.status; return st ? `<span class="pill ${/^OPENING/.test(st) ? 'soon-static' : st === 'SOLD OUT' ? 'soldout' : 'selling'}">${esc(st)}</span>` : ''; })() : highlight(c.date ? fmt(val) : val, terms);
      return `<td class="${val ? '' : 'empty'} ${c.k === 'price' && fcLow.has(r.id) ? 'fclow' : ''}" data-k="${c.k}"${c.k === 'price' && fcLow.has(r.id) ? ` title="${esc(fcAlertText(r, fcLow.get(r.id)))}"` : ''}>${body}</td>`;
    }).join('') +
    cmpCells(r) + `<td><button class="del" data-del="${r.id}" title="Delete row">×</button></td></tr>`).join('');
  $('#dEmpty').hidden = rows.length > 0;
  $('#dEmpty').textContent = !isos.length
    ? 'No dates selected. Click Date to choose dates, or Import Containers after selecting dates.'
    : `No priced rows for ${isos.map(fmt).join(', ')} yet. Add Opening Prices in Tracking for those dates, then Import Containers or Add row.`;
  const n = state.dSel.size;
  $('#dSel').textContent = n ? `${n} selected` : '';
  $('#dCopy').disabled = !n; $('#dDel').disabled = !n || !state.edit;
  $('#dDel').textContent = 'Delete'; delete $('#dDel').dataset.armed;
}

function datalistFor(k, r) {
  const c = byVessel(r.vesselCode, r.transport);
  const map = { variety: 'variety', netWeight: 'netWeight', packType: 'packType', label: 'label', size: 'size' };
  let vals = [];
  if (k === 'status') vals = ['OPENING', 'FOLLOWING UP'];
  else if (map[k] && c?.breakdown) vals = Object.keys(c.breakdown[map[k]] || {});
  else if (k === 'vesselCode') vals = state.containers.filter(x => !stateOf(x).sold).map(x => x.vesselCode);
  let dl = $('#dl'); if (!dl) { dl = document.createElement('datalist'); dl.id = 'dl'; document.body.appendChild(dl); }
  dl.innerHTML = [...new Set(vals)].map(v => `<option value="${esc(v)}">`).join('');
  return vals.length ? 'dl' : null;
}

function startDailyEdit(td, r) {
  if (td.classList.contains('editing')) return;
  const k = td.dataset.k, col = DCOLS.find(c => c.k === k);
  td.classList.add('editing');
  const input = document.createElement('input');
  input.type = col.date ? 'date' : 'text'; input.value = r[k] ?? '';
  const list = datalistFor(k, r); if (list) input.setAttribute('list', list);
  td.innerHTML = ''; td.appendChild(input); input.focus();
  if (col.date) { try { input.showPicker(); } catch { } }
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    let v = input.value.trim();
    if (k !== 'date') v = k === 'status' ? dailyStatus(v) : k === 'netWeight' ? kgUI(v) : v.toUpperCase();
    if (save && v !== (r[k] ?? '')) {
      const patch = { [k]: v };
      if (k === 'vesselCode') {   // Vessel Code fills Client, Market and Species
        const hits = allByVessel(v);
        const c = byVessel(v, hits.length > 1 ? r.transport : '');
        if (hits.length > 1) toast(`${v} exists as Air and as Sea. Filled with ${isAir(c) ? 'Air' : 'Sea'}; change Transportation (A / M) and re-type the code if it is the other one.`);
        if (c) { patch.vesselCode = dailyCode(c); patch.transport = c.transport || ''; patch.vesselName = c.vesselName || ''; patch.client = c.client; patch.market = c.salesCity || ''; patch.species = c.species; if (!r.variety && c.mainVariety && !c.mainVariety.includes('/')) patch.variety = c.mainVariety; if (!r.label && c.mainLabel && !c.mainLabel.includes('/')) patch.label = c.mainLabel; }
        else toast(`No container with vessel code ${v}. Client, Market and Species were not filled.`, true);
      }
      try {
        Object.assign(r, await api('/api/daily/' + r.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }));
        if (k === 'price') queueAutoSave();
      }
      catch (e) { toast('Could not save: ' + e.message, true); }
      if (k === 'price' || k === 'client') {
        const low = fcLowerMap();
        const mine = isOurOffice(r.client) ? (low.get(r.id) ? [[r, low.get(r.id)]] : []) : state.daily.filter(d => low.has(d.id) && fruitKey(d) === fruitKey(r)).map(d => [d, low.get(d.id)]);
        if (mine.length) fcAlert(fcAlertText(mine[0][0], mine[0][1]));
      }
    }
    renderDaily();
    // Tab to the next cell for quick entry
    if (save && done && nextAfter) { const nt = $(`#dtable tr[data-id="${r.id}"] td[data-k="${nextAfter}"]`); if (nt) startDailyEdit(nt, r); }
  };
  let nextAfter = null;
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    if (e.key === 'Tab') { e.preventDefault(); const i = DCOLS.findIndex(c => c.k === k); nextAfter = DCOLS[(i + (e.shiftKey ? -1 : 1) + DCOLS.length) % DCOLS.length].k; finish(true); }
  });
  input.addEventListener('blur', () => finish(true));
  // picking a day in the calendar saves it right away (no Enter needed)
  if (input.type === 'date') input.addEventListener('change', () => { if (input.value) finish(true); });
}

// V220 · "5.0 kg" → "5 kg" (cherries / simple box weights)
const kgUI = v => {
  let s = String(v).trim();
  if (!s) return '';
  if (/^\d+([.,]\d+)?$/.test(s)) s = s.replace(',', '.') + ' kg';
  else s = s.replace(/\s*(kgs?|kilos?|kilogram(s)?)\.?$/i, ' kg');
  return s.replace(/\b(\d+)\.0(\s*kg)\b/gi, '$1$2');
};
const isFC = name => /fruit\s*colou?r/i.test(name || '');
// LOF / LOF-SUBCLIENT = our office (same as Fruit Color for price alerts)
const isLofClient = name => /^LOF\b/i.test(String(name || '').trim());
const isOurOffice = name => isFC(name) || isLofClient(name);
// Copy for WeChat only: LOF-PENGSHENG -> LOF-PS (subcliente abbreviations). Fruit Color stays FRUIT COLOR.
const LOF_SUB = {
  PENGSHENG: 'PS', SHUNFA: 'SF', ZHONGXIN: 'ZX', ZHONGXING: 'ZX', CCMAX: 'CCMAX', BALONGZUO: 'BLZ', BALONGZHOU: 'BLZ',
  FAIKEE: 'FK', HENGJING: 'HJ', JUNLI: 'JL', SAMS: 'SM', YUEHAO: 'YH', YOGO: 'YG',
  'ZHXING FRUIT': 'ZF', ZHXING: 'ZF', ZHXINGFRUIT: 'ZF',
  SUPAFRESH: 'SPF', 'SUPA FRESH': 'SPF',
};
function weChatClient(name) {
  const raw = String(name || '').trim();
  if (isFC(raw)) return 'FRUIT COLOR';
  const m = /^LOF\s*[-–]?\s*(.+)$/i.exec(raw);
  if (!m) return raw;
  const sub = U(m[1]).replace(/\s+/g, ' ').trim();
  const compact = sub.replace(/\s+/g, '');
  const abbr = LOF_SUB[sub] || LOF_SUB[compact] || Object.entries(LOF_SUB).find(([k]) => compact === k.replace(/\s+/g, '') || sub.startsWith(k))?.[1];
  return abbr ? `LOF-${abbr}` : `LOF-${m[1].trim()}`;
}
// "120-125" -> 122.5 ; "135" -> 135
const priceNum = p => { const n = String(p || '').replace(/,/g, '.').match(/\d+(\.\d+)?/g); return n ? n.map(Number).reduce((a, b) => a + b, 0) / n.length : null; };
// SAME FRUIT = same vessel (ship name, not the vessel code), species, variety, size, transport, net weight, packing type and label.
// Any day, any client, any container, any market. Price ranges are compared by their average.
const shipOf = d => (byVessel(d.vesselCode, d.transport)?.vesselName || '').trim().toUpperCase();
const sameFruitKey = d => [shipOf(d), tOf(d.transport) || 'M', d.species, d.variety, d.netWeight, packFamilyOf(d.packType), d.label, d.category, d.size].map(v => String(v || '').trim().toUpperCase()).join('|');
const fruitKey = sameFruitKey;
// For every Fruit Color row: the other sales of the same fruit (any day, any client, Fruit Color too) with a HIGHER price
// All sales: the Daily Sales rows plus every day of prices saved in Containers (Opening Prices by date).
// A day already present in Daily Sales is not counted twice.
// boxes of a sold fruit in its container (Despachos), by category: [{ category, boxes }]
function fruitCombos(r) {
  const c = byVessel(r.vesselCode, r.transport); if (!c?.combos) return [];
  const w = v => { const n = String(v || '').replace(/,/g, '.').match(/\d+(\.\d+)?/g); return n ? n.map(Number).reduce((a, b) => a * b, 1) : null; };
  const out = [];
  for (const [k, b] of Object.entries(c.combos)) {
    const [v, sp, va, nw, pt, lb, sz, ct] = k.split('|'); if (v !== 'v2') continue;
    if (U(sp) === U(r.species) && U(va) === U(r.variety) && w(nw) === w(r.netWeight) && U(pt) === U(r.packType) && U(lb) === U(r.label) && U(sz) === U(r.size)) out.push({ category: U(ct), boxes: b });
  }
  return out;
}
// Days that still have a real Sales Price in Tracking Opening Prices
function priceDaysOf(c) {
  const days = new Set();
  for (const [d, v] of Object.entries(c.prices || {})) {
    if (!isISO(d)) continue;
    if (Array.isArray(v) ? v.some(p => String(p.price || '').trim()) : String(v || '').trim()) days.add(d);
  }
  if (!Object.keys(c.prices || {}).length && isISO(c.salesStart) && String(c.openingPrices || '').trim()) days.add(c.salesStart);
  return days;
}
function allSales() {
  // V20 · Total Sales follows Tracking Opening Prices. Daily Sales rows only appear if that price still exists in Tracking.
  _fruitIndex = null;
  _aggCache = new Map();
  _vsBestCache = new Map();
  const out = [];
  const seen = new Set();
  const dailyBySig = new Map(state.daily.map(d => [dailySig(d), d]));
  for (const c of state.containers) {
    for (const day of priceDaysOf(c)) {
      rowsWithPrices(c, day, day === c.salesStart ? 'OPENING' : 'FOLLOWING UP').forEach((row, i) => {
        if (!String(row.price || '').trim()) return;
        const sig = dailySig(row);
        if (seen.has(sig)) return;
        seen.add(sig);
        const daily = dailyBySig.get(sig) || (!row.category && [...dailyBySig.entries()].find(([k, d]) => !d.category && dailySig({ ...row, category: '' }) === dailySig({ ...d, category: '' }))?.[1]);
        out.push(daily ? { ...daily } : { ...row, id: `p-${c.key}-${day}-${i}`, fromContainers: true });
      });
    }
  }
  for (const r of out) {
    const ct = byVessel(r.vesselCode, r.transport);
    r.vesselName = ct?.vesselName || '';
    r.containerNo = ct?.containerNo || r.containerNo || '';
    r.cStatus = ct ? (ct.status || stateOf(ct).auto) : ''; r.openPct = ct ? openPct(ct) : ''; r.containerPct = ct ? pctSold(ct) : '';
    if (!r.category) { const cats = [...new Set(fruitCombos(r).map(x => x.category))]; if (cats.length === 1 && cats[0]) r.category = cats[0]; }
    if (!String(r.packType || '').trim()) r.packType = salePackType(r, ct);
  }
  return out;
}
let _salesCache = null;
let _fruitIndex = null;
let _aggCache = new Map();
let _vsBestCache = new Map();
const salesPool = () => _salesCache || (_salesCache = allSales());
function fruitIndex() {
  if (_fruitIndex) return _fruitIndex;
  _fruitIndex = new Map();
  for (const o of salesPool()) {
    const k = sameFruitKey(o);
    const arr = _fruitIndex.get(k);
    if (arr) arr.push(o); else _fruitIndex.set(k, [o]);
  }
  return _fruitIndex;
}
/** Alert only when our office (Fruit Color or LOF/LOF-*) is below a non-office client. LOF vs LOF = no alarm. */
function vsBestOutsideOffice(row) {
  const mine = rowFruitAgg(row);
  if (!mine) {
    const n = priceNum(row.price); if (n === null) return null;
    const k = sameFruitKey(row);
    const best = (fruitIndex().get(k) || []).filter(o => o.id !== row.id && !isOurOffice(o.client) && priceNum(o.price) !== null)
      .sort((x, y) => priceNum(y.price) - priceNum(x.price))[0];
    if (!best) return null;
    const c = byVessel(best.vesselCode, best.transport);
    return { diff: Math.round((n - priceNum(best.price)) * 100) / 100, best, container: c?.containerNo || '', legacy: true };
  }
  const others = sameFruitAggs(row).filter(a => a.key !== mine.key && !isOurOffice(a.client));
  const best = others[0]; if (!best) return null;
  return { diff: Math.round((mine.wavg - best.wavg) * 100) / 100, best, mine, container: best.containerNo || '', weighted: true };
}
function officeAlertNeeded(row) {
  if (!isOurOffice(row.client)) return false;
  const o = vsBestOutsideOffice(row);
  return !!(o && o.diff < 0);
}
function fcLowerMap() {
  const out = new Map();
  const idx = fruitIndex();
  for (const d of salesPool()) {
    if (!isOurOffice(d.client) || priceNum(d.price) === null) continue;
    const o = vsBestOutsideOffice(d);
    if (!o || o.diff >= 0) continue;
    const k = sameFruitKey(d);
    const mine = o.weighted ? o.mine.wavg : priceNum(d.price);
    const higher = (idx.get(k) || []).filter(x => !isOurOffice(x.client) && priceNum(x.price) !== null && priceNum(x.price) > mine)
      .sort((a, b) => priceNum(b.price) - priceNum(a.price));
    out.set(d.id, higher.length ? higher : [o.best]);
  }
  return out;
}
// === VBETA · vs Best Sale uses box-weighted averages per container fruit; % sold warning ===
function rowFruitAgg(row) {
  const c = byVessel(row.vesselCode, row.transport);
  return fruitWeighted(c, row);
}
function sameFruitAggs(row) {
  const k = sameFruitKey(row);
  if (_aggCache.has(k)) return _aggCache.get(k);
  const seen = new Set();
  const out = [];
  for (const o of fruitIndex().get(k) || []) {
    const c = byVessel(o.vesselCode, o.transport); if (!c || seen.has(c.key)) continue;
    seen.add(c.key);
    const agg = fruitWeighted(c, row); if (agg) out.push(agg);
  }
  out.sort((a, b) => b.wavg - a.wavg);
  _aggCache.set(k, out);
  return out;
}
function vsBest(row) {
  const id = row?.id;
  if (id != null && _vsBestCache.has(id)) return _vsBestCache.get(id);
  const val = vsBestCalc(row);
  if (id != null) _vsBestCache.set(id, val);
  return val;
}
function vsBestCalc(row) {
  const mine = rowFruitAgg(row); if (!mine) {
    const n = priceNum(row.price); if (n === null) return null;
    // no boxes yet: fall back to raw day price vs best other day price
    const k = sameFruitKey(row);
    const best = (fruitIndex().get(k) || []).filter(o => o.id !== row.id && priceNum(o.price) !== null).sort((x, y) => priceNum(y.price) - priceNum(x.price))[0];
    if (!best) return null;
    const c = byVessel(best.vesselCode, best.transport);
    return { diff: Math.round((n - priceNum(best.price)) * 100) / 100, best, container: c?.containerNo || '', legacy: true, minePrice: n };
  }
  const others = sameFruitAggs(row).filter(a => a.key !== mine.key);
  const best = others[0]; if (!best) return null;
  return { diff: Math.round((mine.wavg - best.wavg) * 100) / 100, best, mine, container: best.containerNo || '', weighted: true };
}
const bestText = o => o.weighted
  ? `¥${o.best.wavg} w.avg · ${o.best.client}${isFC(o.best.client) ? ' [Fruit Color container]' : ''} · ${o.best.vesselCode}${o.container ? ' (' + o.container + ')' : ''} · ${o.best.pct != null ? o.best.pct + '% sold' : ''}`
  : `${o.best.price} · ${o.best.client}${isFC(o.best.client) ? ' [Fruit Color container]' : ''} · ${o.best.vesselCode}${o.container ? ' (' + o.container + ')' : ''} · ${fmt(o.best.date)}`;
const rmb = n => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n) + ' RMB';
function fcAlertText(row, higher) {
  return `⚠ Someone outside our office sold this fruit higher than ${isLofClient(row.client) ? 'LOF' : 'Fruit Color'} · ${shipOf(row) || row.vesselCode} · ${row.species} ${row.variety} ${row.netWeight || ''} ${row.packType || ''} ${row.label || ''} ${row.category || ''} size ${row.size}: ${row.client} ${row.vesselCode} ${row.price} vs ` +
    higher.map(o => `${o.client || o.best?.client || ''} ${o.vesselCode || o.best?.vesselCode || ''} (${o.market || '-'}, ${fmt(o.date || '')}) ${o.price || (o.wavg != null ? '¥' + o.wavg : '')}`).join(', ');
}
function priceDatesLabel(a) {
  const days = [...new Set((a.parts || []).map(p => p.d).filter(isISO))].sort();
  return days.length ? days.map(fmt).join(', ') : '—';
}
function packingNameOfAgg(a) {
  if (a.packingName) return a.packingName;
  const c = a.key ? state.containers.find(x => x.key === a.key) : null;
  a.packingName = packingNameOfFruit(c, a.probe);
  return a.packingName || '';
}
function rankHTML(r) {
  const list = sameFruitAggs(r);
  if (!list.length) return '';
  const mineC = byVessel(r.vesselCode, r.transport);
  const placeOf = a => 1 + list.filter(x => x.wavg > a.wavg).length;
  const mine = list.find(a => a.key === mineC?.key) || list[0];
  const leader = list[0];
  const ord = n => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
  const who = isOurOffice(r.client) ? (isLofClient(r.client) ? 'LOF' : 'Fruit Color') : 'This sale';
  const mineTotal = Number(mine.total) || 0;
  const bxLine = a => {
    const totalBx = Number(a.total) || 0;
    const compBx = Math.min(totalBx, mineTotal);
    return `Total bx (${fmtBoxes(totalBx)}) / Comp. bx (${fmtBoxes(compBx)})`;
  };
  return `<div class="tip-same">Ranking · weighted avg by boxes sold · ${who} is ${ord(placeOf(mine))} of ${list.length} · Leader ${esc(leader.client)} ${esc(leader.vesselCode)} (¥${leader.wavg})</div>
    <div class="tip-rank">${list.map(a => { const pn = packingNameOfAgg(a); return `<span>${ord(placeOf(a))}</span><span class="${a.key === mineC?.key ? 'me' : ''}">${esc(a.client)}${isOurOffice(a.client) && a.key !== mineC?.key ? ' [office]' : ''} · ${esc(a.vesselCode)} · ${bxLine(a)}<small class="tip-dates">Dates: ${esc(priceDatesLabel(a))}${a.salesCity ? ` · ${esc(a.salesCity)}` : ''}${pn ? ` · ${esc(pn)}` : ''}</small></span><span>¥${a.wavg}</span>`; }).join('')}</div>`;
}
/** Default date for Day price comparison: Daily Sales date we are on, then this row, then latest sold date. */
function dayCmpDefaultDay(r, dates) {
  if (!dates.length) return '';
  const rowDay = isISO(r.date) ? r.date : '';
  let daily = [];
  try { daily = [...dViewDates()].filter(isISO); } catch { daily = []; }
  if (rowDay && daily.includes(rowDay) && dates.includes(rowDay)) return rowDay;
  const fromDaily = daily.find(d => dates.includes(d));
  if (fromDaily) return fromDaily;
  if (rowDay && dates.includes(rowDay)) return rowDay;
  return dates[0];
}
const dayCmpLab = d => isISO(d)
  ? `${new Date(d + 'T12:00').toLocaleDateString('en-GB', { weekday: 'short' })} ${fmt(d)}`
  : (d || '');
/** Day price only (no weighted avg): ranking of who sold this fruit best on one date. */
function dayPriceRankHTML(r, dayIso) {
  const mineN = priceNum(r.price); if (mineN === null) return '';
  const k = sameFruitKey(r);
  const all = (fruitIndex().get(k) || []).filter(o => priceNum(o.price) !== null && isISO(o.date));
  const dates = [...new Set(all.map(o => o.date))].sort().reverse();
  if (!dates.length) {
    return `<div class="tip-daycmp" data-daycmp-sid="${esc(String(r.id))}">
      <div class="tip-same">Day price comparison (no average) vs others</div>
      <div class="dnote">No other declared prices for this fruit yet.</div></div>`;
  }
  const day = (isISO(dayIso) && dates.includes(dayIso)) ? dayIso : dayCmpDefaultDay(r, dates);
  const counts = new Map();
  for (const o of all) counts.set(o.date, (counts.get(o.date) || 0) + 1);
  const list = all.filter(o => o.date === day)
    .sort((a, b) => priceNum(b.price) - priceNum(a.price) || String(a.client || '').localeCompare(String(b.client || '')));
  const placeOf = o => 1 + list.filter(x => priceNum(x.price) > priceNum(o.price)).length;
  const ord = n => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
  const saleCity = o => String(o.market || byVessel(o.vesselCode, o.transport)?.salesCity || '').trim();
  const mineC = byVessel(r.vesselCode, r.transport);
  const isMe = o => String(o.id) === String(r.id) || (!!mineC && byVessel(o.vesselCode, o.transport)?.key === mineC.key);
  const others = list.filter(o => !isMe(o));
  const bestOther = others[0];
  const bestN = bestOther ? priceNum(bestOther.price) : null;
  const rowOnDay = isISO(r.date) && r.date === day;
  const diff = bestN === null || !rowOnDay ? 0 : Math.round((mineN - bestN) * 100) / 100;
  const whoOther = bestOther ? `${esc(bestOther.client)} · ${esc(bestOther.vesselCode)}${saleCity(bestOther) ? ` · ${esc(saleCity(bestOther))}` : ''} · ¥${esc(bestOther.price)}` : '';
  const verdict = !rowOnDay || !bestOther
    ? (list.length < 2 ? `<div class="dnote">No other declared prices for this fruit on ${esc(dayCmpLab(day))}.</div>` : '')
    : diff > 0
    ? `<div class="tip-day-verdict up">This day ¥${esc(r.price)} is <b>${diff} RMB ABOVE</b> the next best sale (${whoOther}).</div>`
    : diff < 0
    ? `<div class="tip-day-verdict down">This day ¥${esc(r.price)} is <b>${Math.abs(diff)} RMB BELOW</b> the best other sale (${whoOther}).</div>`
    : `<div class="tip-day-verdict">This day ¥${esc(r.price)} is <b>the same</b> as the best other sale (${whoOther}).</div>`;
  const dateBtns = dates.map(d => `<button type="button" data-daycmp-pick="${esc(d)}" class="${d === day ? 'on' : ''}">${esc(dayCmpLab(d))}<i>${counts.get(d) || 0}</i></button>`).join('');
  return `<div class="tip-daycmp" data-daycmp-sid="${esc(String(r.id))}" data-daycmp-day="${esc(day)}">
    <div class="tip-same">Day price comparison (no average) vs others</div>
    <div class="tip-day-filter">
      <button type="button" class="btn ghost tip-day-fbtn" data-daycmp-filter="1" title="Dates this fruit was sold">Date <span class="fico">▾</span> <b>${esc(dayCmpLab(day))}</b></button>
    </div>
    <div class="tip-day-dates" hidden>${dateBtns}</div>
    ${verdict}
    <div class="tip-rank">${list.map(o => `<span>${ord(placeOf(o))}</span><span class="${isMe(o) ? 'me' : ''}">${esc(o.client)} · ${esc(o.vesselCode)}${saleCity(o) ? ` · ${esc(saleCity(o))}` : ''}</span><span>¥${esc(o.price)}</span>`).join('')}</div>
  </div>`;
}
function cmpTip(r, o) {
  const same = [
    ['Vessel', shipOf(r)], ['Transportation', tOf(r.transport) === 'A' ? 'Air (A)' : 'Sea (M)'], ['Species', r.species], ['Variety', r.variety],
    ['Net Weight', r.netWeight], ['Packing Type', r.packType], ['Label', r.label], ['Category', r.category], ['Size', r.size]];
  const who = `${esc(r.client || 'This sale')} · ${esc(r.vesselCode || '')}`;
  if (!o.weighted) {
    const b = o.best;
    const head = o.diff > 0 ? `${who} is ${Math.abs(o.diff)} RMB ABOVE` : o.diff < 0 ? `${who} is ${Math.abs(o.diff)} RMB BELOW` : `${who} same price as`;
    return `<b class="${o.diff > 0 ? 'up' : o.diff < 0 ? 'down' : ''}">${head} ${esc(b.client)} · ${esc(b.vesselCode)}</b>
      <div class="tip-same">Same fruit because these are equal:</div>
      <div class="tip-grid">${same.map(([k, v]) => `<span>${k}</span><span>${esc(v || '—')}</span>`).join('')}</div>
      ${dayPriceRankHTML(r)}
      <div class="tip-hint">Click the cell to pin this box · × to close</div>`;
  }
  const m = o.mine, b = o.best;
  const head = o.diff > 0 ? `${who} weighted average is ${Math.abs(o.diff)} RMB ABOVE`
    : o.diff < 0 ? `${who} weighted average is ${Math.abs(o.diff)} RMB BELOW`
    : `${who} weighted average is the same as`;
  const warn = (m.pct != null && m.pct < 100) || (b.pct != null && b.pct < 100)
    ? `<div class="tip-warn">⚠ Declared boxes with price vs total boxes of this same type of fruit: In this case we have ${m.pct != null ? m.pct + '%' : '?'} declared (${m.sold}/${m.total || '?'} bx) · ${esc(b.client)} ${b.pct != null ? b.pct + '%' : '?'} (${b.sold}/${b.total || '?'} bx). Average uses only boxes with a declared price.</div>` : '';
  return `<b class="${o.diff > 0 ? 'up' : o.diff < 0 ? 'down' : ''}">${head} ${esc(b.client)} · ${esc(b.vesselCode)}</b>
    ${warn}
    ${m.parts?.length ? `<div class="tip-same">This container · price by day</div><div class="tip-rank">${m.parts.map(p => `<span></span><span>${fmt(p.d)}</span><span>${p.boxes} bx · ¥${esc(p.price)}</span>`).join('')}</div>` : ''}
    ${b.parts?.length ? `<div class="tip-same">Best other · price by day</div><div class="tip-rank">${b.parts.map(p => `<span></span><span>${fmt(p.d)}</span><span>${p.boxes} bx · ¥${esc(p.price)}</span>`).join('')}</div>` : ''}
    ${rankHTML(r)}
    <div class="tip-same">Same fruit because these are equal:</div>
    <div class="tip-grid">${same.map(([k, v]) => `<span>${k}</span><span>${esc(v || '—')}</span>`).join('')}</div>
    ${dayPriceRankHTML(r)}
    <div class="tip-hint">Click the cell to pin this box · × to close</div>`;
}
function cmpCells(r) {
  const o = vsBest(r);
  const id = esc(String(r.id));
  const note = tsAlertComment(r.id);
  const noteMark = note ? ' <small class="ts-note-mark" title="Has comment">📝</small>' : '';
  if (!o) return `<td class="cmp wide none" data-cmpid="${id}" data-tsid="${id}">No comparison</td>`;
  if (o.diff >= 0) {
    const alert = officeAlertNeeded(r);
    return `<td class="cmp wide best ${alert ? 'ts-alert' : ''}" data-cmpid="${id}" data-tsid="${id}"${alert ? ' data-tsalert="1"' : ''}>Best Price${noteMark}</td>`;
  }
  const name = o.weighted ? o.best.client : o.best.client;
  const code = o.weighted ? o.best.vesselCode : o.best.vesselCode;
  const pctNote = o.weighted && ((o.mine?.pct != null && o.mine.pct < 100) || (o.best?.pct != null && o.best.pct < 100))
    ? ` <small class="pct">⚠ ${o.mine?.pct ?? '?'}% vs ${o.best?.pct ?? '?'}%</small>` : '';
  const alert = officeAlertNeeded(r);
  return `<td class="cmp wide down ${alert ? 'ts-alert' : ''}" data-cmpid="${id}" data-tsid="${id}"${alert ? ' data-tsalert="1"' : ''}>${rmb(o.diff)} <small>below ${esc(name)} · ${esc(code)}${o.weighted ? ' · w.avg' : ''}</small>${pctNote}${noteMark}</td>`;
}

// ---------- V177 · Total Sales price alerts: dismiss (Visto), history, comments ----------
const TS_ALERT_KEY = 'kt-ts-alerts';
function loadTsAlerts() {
  try { return JSON.parse(localStorage.getItem(TS_ALERT_KEY) || '{}') || {}; } catch { return {}; }
}
function saveTsAlerts(data) {
  try { localStorage.setItem(TS_ALERT_KEY, JSON.stringify(data)); } catch { /* ignore */ }
}
function tsAlertComment(id) {
  const c = loadTsAlerts().comments?.[String(id)];
  return c && String(c.text || '').trim() ? c : null;
}
function tsAlertLines(rows) {
  return rows.filter(r => officeAlertNeeded(r)).map(r => {
    const o = vsBestOutsideOffice(r);
    const rival = o?.best;
    const rivalName = rival?.client || '';
    const rivalCode = rival?.vesselCode || '';
    return {
      id: String(r.id),
      date: r.date || '',
      text: `${fmt(r.date) || '—'} · ${r.client || '—'} · ${r.vesselCode || '—'} · ${[r.variety, r.size].filter(Boolean).join(' ')} · ¥${r.price}${o ? ` · ${rmb(o.diff)} vs ${rivalName} ${rivalCode}` : ''}`,
      key: sameFruitKey(r),
    };
  });
}
function tsAlertSig(lines) {
  return lines.map(l => `${l.id}:${l.key}`).sort().join('|');
}
function recordTsAlertHistory(lines, sig) {
  if (!lines.length || !sig) return;
  const store = loadTsAlerts();
  if (store.lastSig === sig) return;
  store.history = Array.isArray(store.history) ? store.history : [];
  store.history.unshift({
    at: new Date().toISOString(),
    count: lines.length,
    lines: lines.map(l => l.text),
  });
  store.history = store.history.slice(0, 200);
  store.lastSig = sig;
  saveTsAlerts(store);
}
function paintTsAlertBar(lines) {
  const el = $('#tAlert');
  if (!el) return;
  const sig = tsAlertSig(lines);
  recordTsAlertHistory(lines, sig);
  const store = loadTsAlerts();
  const dismissed = !!(sig && store.dismissedSig === sig);
  if (!lines.length || dismissed) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = `<span class="fcbar-msg">⚠ ${lines.length} Fruit Color / LOF sale${lines.length > 1 ? 's are' : ' is'} below a non-LOF client for the same fruit (same vessel). See the red cells / vs Best Sale. Click a red cell to add a comment.</span>
    <span class="fcbar-actions">
      <button type="button" class="btn ghost fcbar-visto" data-tsvisto="1" title="Hide until a new alert appears">Visto</button>
      <button type="button" class="fcbar-more" data-tsmore="1" aria-label="More" title="More">⋯</button>
    </span>`;
}
function openTsAlertMenu(btn) {
  document.querySelectorAll('.ts-alert-menu').forEach(el => el.remove());
  const menu = document.createElement('div');
  menu.className = 'ts-alert-menu';
  menu.innerHTML = `<button type="button" data-tshist="1">Ver historial de alertas</button>`;
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  menu.style.top = Math.min(r.bottom + 4, innerHeight - 8 - menu.offsetHeight) + 'px';
  menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px';
  const close = () => { menu.remove(); document.removeEventListener('mousedown', onDoc); };
  const onDoc = e => { if (!menu.contains(e.target) && e.target !== btn) close(); };
  menu.addEventListener('click', e => {
    if (e.target.closest('[data-tshist]')) { close(); openTsAlertHistory(); }
  });
  setTimeout(() => document.addEventListener('mousedown', onDoc), 0);
}
function openTsAlertHistory() {
  document.querySelectorAll('.opbox.ts-hist').forEach(el => el.remove());
  const hist = loadTsAlerts().history || [];
  const box = document.createElement('div');
  box.className = 'opbox wide ts-hist';
  box.innerHTML = `<div class="op-head">Historial de alertas · Total Sales<button type="button" class="tip-x" data-a="close" aria-label="Close">×</button></div>
    <div class="ts-hist-list">${hist.length
      ? hist.map(h => {
          const when = h.at ? (() => { try { return new Date(h.at).toLocaleString(); } catch { return h.at; } })() : '—';
          return `<details class="ts-hist-item"><summary><b>${esc(when)}</b> · ${h.count || (h.lines || []).length} alerta${(h.count || (h.lines || []).length) === 1 ? '' : 's'}</summary>
            <ul>${(h.lines || []).map(t => `<li>${esc(t)}</li>`).join('')}</ul></details>`;
        }).join('')
      : '<div class="dnote">No alerts recorded yet.</div>'}</div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="close">Close</button></div>`;
  document.body.appendChild(box);
  box.style.top = '12%';
  box.style.left = '50%';
  box.style.transform = 'translateX(-50%)';
  box.addEventListener('click', e => {
    if (e.target.closest('[data-a="close"]') || e.target.closest('.tip-x')) box.remove();
  });
}
function showTsAlertNote(rowId) {
  const panel = $('#tAlertNote');
  if (!panel) return;
  const rows = _salesCache || allSales();
  const r = rows.find(x => String(x.id) === String(rowId));
  if (!r || !officeAlertNeeded(r)) {
    panel.hidden = true;
    panel.innerHTML = '';
    return;
  }
  const prev = tsAlertComment(rowId);
  const label = `${fmt(r.date) || '—'} · ${r.client || ''} · ${r.vesselCode || ''} · ${[r.variety, r.label, r.size].filter(Boolean).join(' ')} · ¥${r.price}`;
  panel.hidden = false;
  panel.innerHTML = `<div class="ts-note-h">Comment · why is this price low?</div>
    <p class="dnote">${esc(label)}</p>
    <textarea class="ts-note-ta" rows="3" placeholder="Explanation for Fruit Color / LOF low price…">${esc(prev?.text || '')}</textarea>
    <div class="ts-note-foot">
      <button type="button" class="btn ghost" data-tsnoteclose="1">Close</button>
      ${prev ? '<button type="button" class="btn ghost" data-tsnoteclear="1">Clear</button>' : ''}
      <button type="button" class="btn hot" data-tsnotesave="1" data-tsid="${esc(String(rowId))}">Save comment</button>
    </div>`;
  panel.querySelector('.ts-note-ta')?.focus();
}
// ---------- Total Sales: every sale of every day, with the Fruit Color comparisons ----------
// Total Sales shows every column of Daily Sales except Status
// plus, from Tracking: the container's Status, % Sold at Opening and % of Container Sold
const TCOLS = DCOLS.filter(c => c.k !== 'status').flatMap(c => c.k === 'label' ? [c, { k: 'category', t: 'Category' }]
  : c.k === 'transport' ? [c, { k: 'cStatus', t: 'Status' }] : [c]);
function renderTotal() {
  if (!_salesCache) _salesCache = allSales();
  const terms = state.q.toUpperCase().split(/\s+/).filter(Boolean);
  let rows = _salesCache.slice();
  if (terms.length) {
    const compact = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    rows = rows.filter(d => terms.every(t => {
      const blob = TCOLS.map(c => String(dailyField(d, c.k) ?? '')).join(' ').toUpperCase();
      const needle = compact(t);
      const cno = dailyField(d, 'containerNo');
      return blob.includes(t) || Object.values(d).join(' ').toUpperCase().includes(t) || (needle && compact(cno).includes(needle));
    }));
  }
  state._tbase = rows;
  rows = rows.filter(d => passes(state.tf, k => dVal(d, k)));
  rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(a.vesselCode).localeCompare(String(b.vesselCode)) || String(a.label).localeCompare(String(b.label)) || bySize(a.size, b.size));
  $('#ttable thead').innerHTML = '<tr>' + TCOLS.map(c => `<th data-col="${c.k}" class="${state.tf[c.k] ? 'filtered' : ''}" title="Click to filter">${c.t}<span class="fico">▾</span></th>`).join('') +
    '<th title="Fruit Color price minus the best other sale of the same fruit (same vessel), same day or any other day">vs Best Sale</th></tr>';
  $('#ttable tbody').innerHTML = rows.map(r => `<tr data-id="${r.id}">` + TCOLS.map(c => `<td data-k="${c.k}">${highlight(c.date ? fmt(dailyField(r, c.k)) : dailyField(r, c.k), terms)}</td>`).join('') + cmpCells(r) + '</tr>').join('')
    || `<tr><td colspan="${TCOLS.length + 1}" class="dnote" style="padding:24px">No sales yet.</td></tr>`;
  paintTsAlertBar(tsAlertLines(rows));
  const note = $('#tAlertNote');
  if (note && !note.hidden && note.querySelector('[data-tsnotesave]')) {
    const id = note.querySelector('[data-tsnotesave]')?.dataset.tsid;
    if (id && !rows.some(r => String(r.id) === String(id) && officeAlertNeeded(r))) {
      note.hidden = true;
      note.innerHTML = '';
    }
  }
  $('#tfoot').innerHTML = footHTML(rows.length, _salesCache.length, 'sale', state.tf, Object.fromEntries(TCOLS.map(c => [c.k, c.t])), 't');
}
// CSV download; dates written as ="dd-mm-yyyy" so Excel shows every date the same way
function downloadCSV(name, header, rows) {
  const q = v => { let t = String(v ?? ''); if (/^\d{2}-\d{2}-\d{4}$/.test(t) || /^0\d+$/.test(t)) t = `="${t}"`; return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const csv = '\uFEFF' + [header, ...rows].map(r => r.map(q).join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  // keep a copy in History (PC only)
  if (!REMOTE) fetch('/api/history', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(name), 'Content-Type': 'text/csv' }, body: csv }).catch(() => { });
}
// ---------- File history (Settings): every uploaded and downloaded file, downloadable again ----------
async function openHistory() {
  closeBoxes();
  let list = [];
  try { list = await api('/api/history'); } catch (e) { toast('Could not read the history: ' + e.message, true); return; }
  const size = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  const when = iso => { const d = new Date(iso); return `${fmt(d.toISOString().slice(0, 10))} ${d.toTimeString().slice(0, 5)}`; };
  const box = document.createElement('div'); box.className = 'opbox hist';
  box.innerHTML = `<div class="op-head">File history · uploaded and downloaded files</div>
    <div class="hist-list">${list.length ? `<table class="cmp-t"><thead><tr><th>Date</th><th>Type</th><th>File</th><th>Size</th><th></th></tr></thead><tbody>${list.map(h => `<tr><td>${when(h.at)}</td><td><span class="pill ${h.kind === 'upload' ? 'selling' : ''}">${h.kind === 'upload' ? 'Uploaded' : 'Downloaded'}</span></td><td>${esc(h.name)}</td><td>${size(h.size)}</td><td><a class="btn ghost" href="/api/history/file/${h.id}" download>Download</a></td></tr>`).join('')}</tbody></table>` : '<div class="dnote">No files yet. Every file you upload or download from now on will show here.</div>'}</div>
    <div class="dnote">Copies are kept in Kuai Tracking\\File history.</div>
    <div class="op-foot"><button type="button" class="btn ghost" data-a="close">Close</button></div>`;
  document.body.appendChild(box);
  box.style.top = '70px'; box.style.left = Math.max(8, (innerWidth - box.offsetWidth) / 2) + 'px';
  box.addEventListener('click', e => { if (e.target.closest('[data-a="close"]')) box.remove(); });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') box.remove(); });
}
document.addEventListener('click', e => { if (e.target.id === 'histBtn') openHistory(); });
// value of a Tracking cell, as shown in the table (Opening Prices = every day of prices in one cell)
// opts.pctOnly: % Sold at Opening as "45%" only (CSV exports Tracking Full FC / Tracking Stock)
function trackingVal(c, col, opts = {}) {
  if (col.k === 'status') return c.status || stateOf(c).auto;
  if (col.k === 'pct') return pctSold(c);
  if (col.k === 'qc') { const f = qcFlags(c); return `${f.report ? 'YES' : 'NO'} ${f.thermo ? 'YES' : 'NO'}`; }
  if (col.k === 'openingSold') return openPct(c, !!opts.pctOnly);
  if (col.k === 'etaDiff') return etaDiffText(c);
  if (col.k === 'eta') return fmt(etaEffectiveOf(c));
  if (col.k === 'openingPrices') { const days = Object.keys(c.prices || {}).sort(); return days.length ? days.map(d => `${fmt(d)}: ${priceText(priceList(c, d))}`).join(' ; ') : (c.openingPrices || ''); }
  return col.date ? fmt(c[col.k]) : (c[col.k] ?? '');
}
// ---------- Excel (.xlsx) with several tabs, no library: plain XML parts in a stored (uncompressed) zip ----------
function downloadXLSX(name, sheets) {
  const enc = new TextEncoder();
  const x = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  const colName = i => { let n = ''; i++; while (i) { const m = (i - 1) % 26; n = String.fromCharCode(65 + m) + n; i = Math.floor((i - 1) / 26); } return n; };
  const sheetXML = rows => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>' +
    rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => { const ref = colName(ci) + (ri + 1), t = String(v ?? ''); if (t === '') return '';
      return /^-?\d+(\.\d+)?$/.test(t) && !/^-?0\d/.test(t) ? `<c r="${ref}"${ri ? '' : ' s="1"'}><v>${t}</v></c>` : `<c r="${ref}" t="inlineStr"${ri ? '' : ' s="1"'}><is><t xml:space="preserve">${x(t)}</t></is></c>`; }).join('')}</row>`).join('') + '</sheetData></worksheet>';
  const files = [
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheets.map(([n], i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>'],
    ...sheets.map(([, rows], i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXML(rows)]),
  ];
  // zip (store)
  const crcT = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const parts = [], central = []; let off = 0;
  for (const [fn, txt] of files) {
    const nb = enc.encode(fn), data = enc.encode(txt), c = crc(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true); h.setUint32(14, c, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nb.length, true);
    parts.push(new Uint8Array(h.buffer), nb, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint32(16, c, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), nb);
    off += 30 + nb.length + data.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const blob = new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  if (!REMOTE) fetch('/api/history', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(name) }, body: blob }).catch(() => { });
  return blob;
}
async function addDaily(rows) {
  const created = await api('/api/daily', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rows) });
  state.daily.push(...created);
  invalidateSalesCaches();
  return created;
}

// "Start today's update": type the vessel codes opened today; their rows come from Containers
// (one row per species / variety / packaging / label / size found in the container). Optionally carries over
// each container's most recent previous day's rows that are still selling (not SOLD OUT), as SELLING.
/** Recover Packing Type from Tracking detail when the Daily/combo value is empty. */
function packTypeForFruit(c, fruit = {}) {
  if (!c) return '';
  const label = U(fruit.label), variety = U(fruit.variety), size = U(fruit.size);
  const buckets = { exact: {}, lv: {}, label: {}, any: {} };
  const add = (bag, pt, n) => { if (pt) bag[pt] = (bag[pt] || 0) + (Number(n) || 0); };
  const consider = (pt, n, lab, va, sz) => {
    pt = String(pt || '').trim();
    if (!pt) return;
    add(buckets.any, pt, n);
    const okL = !label || !U(lab) || U(lab) === label;
    const okV = !variety || !U(va) || U(va) === variety;
    const okS = !size || !U(sz) || U(sz) === size;
    if (okL) add(buckets.label, pt, n);
    if (okL && okV) add(buckets.lv, pt, n);
    if (okL && okV && okS) add(buckets.exact, pt, n);
  };
  if (c.repGroups) {
    for (const [k, boxes] of Object.entries(c.repGroups)) {
      const p = String(k).split('|');
      if (p[0] !== 'r1') continue;
      consider(p[2], boxes, p[1], p[4], p[6]);
    }
  }
  if (c.combos) {
    for (const [k, boxes] of Object.entries(c.combos)) {
      const p = String(k).split('|');
      if (p[0] !== 'v2') continue;
      consider(p[4], boxes, p[5], p[2], p[6]);
    }
  }
  for (const [pt, n] of Object.entries(c.breakdown?.packType || {})) consider(pt, n, '', '', '');
  const top = map => {
    const e = Object.entries(map).filter(([k]) => String(k || '').trim());
    if (!e.length) return '';
    e.sort((a, b) => b[1] - a[1]);
    return e[0][0];
  };
  const hit = top(buckets.exact) || top(buckets.lv) || top(buckets.label);
  if (hit) return hit;
  const types = Object.keys(buckets.any).filter(Boolean);
  if (types.length === 1) return types[0];
  return String(c.man?.packType || '').trim();
}
function salePackType(r, c) {
  const cur = String(r?.packType || '').trim();
  if (cur) return cur;
  return packTypeForFruit(c || byVessel(r?.vesselCode, r?.transport), r) || '';
}
function rowsFromContainer(c, date, status = 'OPENING') {
  const base = { status, transport: c.transport || '', date, client: c.client || '', market: c.salesCity || '', vesselCode: dailyCode(c), vesselName: c.vesselName || '', price: '' };
  if (c.combos && Object.keys(c.combos).length) {
    return Object.keys(c.combos).map(k => {
      const p = k.split('|');
      const [species, variety, netWeight, packType, label, size, category] = p[0] === 'v2' ? p.slice(1) : [p[0], p[1], '', '', p[3], p[4], ''];
      const pt = String(packType || '').trim() || packTypeForFruit(c, { label, variety, size });
      return { ...base, species, variety, netWeight, packType: pt, label, category: category || '', size };
    }).sort((a, b) => (a.variety + a.netWeight + a.packType + a.label).localeCompare(b.variety + b.netWeight + b.packType + b.label) || String(a.size).localeCompare(String(b.size), undefined, { numeric: true }));
  }
  const one = v => (v && !String(v).includes('/') ? v : '');
  const only = k => { const o = Object.keys(c.breakdown?.[k] || {}); return o.length === 1 ? o[0] : ''; };
  const packType = only('packType') || packTypeForFruit(c, { label: one(c.mainLabel), variety: one(c.mainVariety), size: '' });
  return [{ ...base, species: c.species || '', variety: one(c.mainVariety), netWeight: only('netWeight'), packType, label: one(c.mainLabel), size: '' }];
}

// ---------- Import Containers / Add row ----------
const dailySig = d => [d.date, tOf(d.transport) || 'M', vkey(d.vesselCode), d.variety, d.netWeight, d.packType, d.label, d.category, d.size].map(v => String(v || '').toUpperCase()).join('|');
// Today's openings (Sales Start = today) as OPENING, and containers that started earlier and have no Sales End yet as SELLING
// One Daily Sales row per label + size that has an opening price (one per variety / net weight / packing type found for it)
function rowsWithPrices(c, date, status) {
  const prices = priceList(c, date);
  if (!prices.length) return [];
  const all = rowsFromContainer(c, date, status);
  const out = [];
  const eq = (a, b) => !U(a) || U(a) === U(b);       // empty in the price = any (old entries)
  for (const p of prices) {
    const match = all.filter(r => U(r.size) === U(p.size) && eq(p.label, r.label) && eq(p.variety, r.variety) && eq(p.species, r.species) && eq(p.netWeight, r.netWeight) && eq(p.packType, r.packType) && eq(p.category, r.category));
    if (match.length) match.forEach(r => out.push({ ...r, price: p.price }));
    else out.push({ ...(all[0] || { status, transport: c.transport || '', date, client: c.client || '', market: c.salesCity || '', vesselCode: dailyCode(c), vesselName: c.vesselName || '' }),
      species: p.species || c.species || '', variety: p.variety || '', netWeight: p.netWeight || '', packType: p.packType || '', label: p.label || '', category: p.category || '', size: p.size, price: p.price });
  }
  return out;
}
// A Tracking price counts as already in Daily Sales even if packing/category was filled in later.
const dailyLooseKey = d => [d.date, tOf(d.transport) || 'M', vkey(d.vesselCode), U(d.variety), U(d.label), U(d.size), String(d.price ?? '').trim()].map(v => String(v || '').toUpperCase()).join('|');
let dailyReconcileP = null;
/** Copy every Opening Price from Tracking into Daily Sales when that fruit/day is still missing. */
async function reconcileDailyPrices() {
  if (state.viewOnly || REMOTE || isHistSeason() || !editorLive) return 0;
  if (dailyReconcileP) return dailyReconcileP;
  dailyReconcileP = (async () => {
    const have = new Set(state.daily.filter(d => String(d.price || '').trim()).map(dailyLooseKey));
    const add = [];
    for (const c of state.containers) {
      for (const day of priceDaysOf(c)) {
        const st = dailyStatusFor(c, day);
        if (!st) continue;
        for (const w of rowsWithPrices(c, day, st)) {
          if (!String(w.price || '').trim()) continue;
          const k = dailyLooseKey(w);
          if (have.has(k)) continue;
          have.add(k);
          add.push(w);
        }
      }
    }
    if (add.length) await addDaily(add);
    return add.length;
  })();
  try { return await dailyReconcileP; }
  finally { dailyReconcileP = null; }
}
async function importContainers() {
  if (!state.edit) { toast('Turn on Edit mode in Settings to import.'); return; }
  // V17/V18 · Import = Opening Prices in Tracking for every date selected in Daily Sales
  const dates = syncDailyDateFilter();
  if (!dates.length) { toast('Select at least one date (Date → Apply) before Import Containers.', true); return; }
  const tot = { added: 0, updated: 0, removed: 0 }; let opening = 0, follow = 0;
  for (const date of dates) {
    for (const c of state.containers) {
      const st = dailyStatusFor(c, date);
      const had = state.daily.some(d => d.date === date && (tOf(d.transport) || 'M') + vkey(d.vesselCode) === ckey(c));
      if (!st && !had) continue;
      const r = await syncDailyFrom(c, date);
      tot.added += r.added; tot.updated += r.updated; tot.removed += r.removed;
      if (st && rowsWithPrices(c, date, st).length) st === 'OPENING' ? opening++ : follow++;
    }
  }
  renderDaily();
  const label = dates.map(fmt).join(', ');
  if (!tot.added && !tot.updated && !tot.removed) {
    toast(opening || follow
      ? `Daily Sales for ${label} is already up to date.`
      : `No containers with prices for ${label} in Tracking.`);
    return;
  }
  toast(`${label}: ${opening} opening, ${follow} following up. ${tot.added} rows added, ${tot.updated} updated, ${tot.removed} removed.`);
}
function previewAdd() {
  const code = $('#adCode').value.trim(), t = $('#adForm').querySelector('input[name="adT"]:checked').value;
  if (!code) { $('#adPreview').textContent = ''; return; }
  const c = allByVessel(code).find(x => ckey(x)[0] === t);
  $('#adPreview').innerHTML = c ? `<b>${esc(dailyCode(c))}</b> ${t === 'A' ? 'Air' : 'Sea'} · ${esc(c.client)} · ${esc(c.species)} · ${esc(c.containerNo)} → ${rowsFromContainer(c, '').length} row(s)`
    : `<div class="err">No ${t === 'A' ? 'air' : 'sea'} container with code ${esc(code)}. An empty row will be added.</div>`;
}
async function addRowFromDialog() {
  const code = $('#adCode').value.trim(), t = $('#adForm').querySelector('input[name="adT"]:checked').value;
  if (!code) { toast('Type a vessel code.', true); return; }
  const c = allByVessel(code).find(x => ckey(x)[0] === t);
  if (c && !isISO(c.salesStart)) { toast('This container has no Sales Start in Tracking. Set it first.', true); return; }
  // Sales Date comes from Tracking > Sales Start (not from today's date)
  const date = c ? c.salesStart : (state.dViewDate || todayISO());
  const st = c ? (dailyStatusFor(c, date) || 'OPENING') : 'OPENING';
  const priced = c ? rowsWithPrices(c, date, st) : [];
  if (c && !priced.length) { toast(`No Sales Price for ${fmt(date)} in Tracking Opening Prices. Add prices first.`, true); return; }
  const rows = c ? priced : [{ status: st, transport: t, date, vesselCode: code.replace(/^[MA](?=\d)/i, ''), price: '' }];
  await addDaily(rows);
  $('#addDlg').hidden = true;
  state.dViewDates = new Set([...(state.dViewDates || []), date]); syncDailyDateFilter(); renderDaily();
  toast(`${rows.length} row${rows.length === 1 ? '' : 's'} added for ${code} (${t === 'A' ? 'Air' : 'Sea'}) · Sales Date ${fmt(date)}.`);
}
function openTodayDialog() {
  if (!state.edit) { toast('Turn on Edit mode in Settings to add rows.'); return; }
  const dlg = $('#todayDlg');
  const open = state.containers.filter(c => { const s = stateOf(c); return !s.sold; }).sort((a, b) => (b.eta || '').localeCompare(a.eta || ''));
  $('#tdList').innerHTML = open.slice(0, 300).map(c => `<option value="${esc(dailyCode(c))}">${isAir(c) ? 'Air' : 'Sea'} · ${esc(c.client)} · ${esc(c.species)} · ${esc(c.containerNo)}</option>`).join('');
  $('#tdCodes').value = ''; $('#tdPreview').textContent = '';
  dlg.hidden = false; $('#tdCodes').focus();
}
// Codes are typed without letters; add "A" or "M" after a code (e.g. "0001 A" or "0001A") only when it exists as both.
function parseCodes(text) {
  const tokens = String(text).toUpperCase().replace(/(\d)\s+([AM])\b/g, '$1$2').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  const found = [], missing = [], both = [];
  for (const tok of [...new Set(tokens)]) {
    const m = /^([AM]?)(\d[\w-]*?)([AM]?)$/.exec(tok);
    const code = m ? m[2] : tok, t = m ? (m[1] || m[3]) : '';
    const hits = allByVessel(code).filter(c => !t || ckey(c)[0] === t);
    if (!hits.length) missing.push(tok);
    else if (hits.length > 1 && !t) both.push({ code, hits });
    else found.push(hits[0]);
  }
  return { found, missing, both };
}
function previewToday() {
  const { found, missing, both } = parseCodes($('#tdCodes').value);
  const n = found.reduce((a, c) => a + rowsFromContainer(c, '').length, 0);
  $('#tdPreview').innerHTML = (found.length ? `${found.length} container${found.length > 1 ? 's' : ''} → ${n} rows: ` + found.map(c => `<b>${esc(dailyCode(c))}</b> ${isAir(c) ? 'Air' : 'Sea'} · ${esc(c.client)} · ${esc(c.species)}`).join(', ') : '') +
    (both.length ? `<div class="err">${both.map(b => `<b>${esc(b.code)}</b> exists as Air and Sea: <button type="button" class="pick" data-code="${esc(b.code)}" data-t="A">Air</button> <button type="button" class="pick" data-code="${esc(b.code)}" data-t="M">Sea</button> <button type="button" class="pick" data-code="${esc(b.code)}" data-t="AM">Both</button>`).join('<br>')}</div>` : '') +
    (missing.length ? `<div class="err">Not found: ${missing.map(esc).join(', ')}</div>` : '');
}
function pickTransport(code, t) {
  const inp = $('#tdCodes');
  const re = new RegExp('(^|[\\s,;])' + code + '(?=$|[\\s,;])');
  inp.value = inp.value.toUpperCase().replace(re, (m0, pre) => pre + (t === 'AM' ? code + 'A ' + code + 'M' : code + t));
  previewToday();
}
async function startToday() {
  const today = todayISO();
  const { found, missing, both } = parseCodes($('#tdCodes').value);
  if (both.length) { toast(`Choose Air or Sea for ${both.map(b => b.code).join(', ')}.`, true); return; }
  const sig = d => [tOf(d.transport) || 'M', vkey(d.vesselCode), d.variety, d.netWeight, d.packType, d.label, d.category || '', d.size].join('|');
  const have = new Set(state.daily.filter(d => d.date === today).map(sig));
  const rows = [];
  for (const c of found) for (const r of rowsFromContainer(c, today)) if (!have.has(sig(r))) { rows.push(r); have.add(sig(r)); }
  let carried = 0; const fromDates = new Set();
  if ($('#tdCarry').checked) {
    const finished = d => { const c = byVessel(d.vesselCode, d.transport); return c && (stateOf(c).sold || !!c.salesEnd); };
    // Each container carries from its own most recent previous date with rows (not only yesterday).
    const lastDate = new Map();
    for (const d of state.daily) if (d.date && d.date < today && d.vesselCode) { const v = (tOf(d.transport) || 'M') + vkey(d.vesselCode); if (!lastDate.has(v) || d.date > lastDate.get(v)) lastDate.set(v, d.date); }
    const prevRows = state.daily.filter(d => d.date && d.vesselCode && d.date === lastDate.get((tOf(d.transport) || 'M') + vkey(d.vesselCode)));
    const soldOut = new Set(prevRows.filter(d => d.status === 'SOLD OUT').map(sig));
    for (const d of prevRows) {
      if (finished(d) || soldOut.has(sig(d)) || have.has(sig(d))) continue;
      const { id, ...rest } = d; rows.push({ ...rest, status: 'SELLING', date: today }); have.add(sig(d)); carried++; fromDates.add(d.date);
    }
  }
  if (!rows.length) { toast(missing.length ? `Vessel code not found: ${missing.join(', ')}` : 'Nothing new to add for today.'); return; }
  await addDaily(rows);
  $('#todayDlg').hidden = true;
  state.dDate = today; renderDaily();
  toast(`${rows.length - carried} OPENING rows added${carried ? ` and ${carried} SELLING rows carried over from ${[...fromDates].sort().map(fmt).join(', ')}` : ''}. Fill in the sales prices.${missing.length ? ` Not found: ${missing.join(', ')}` : ''}`);
}

// WeChat text: grouped by container, one line per size.
// ---------- Copy for WeChat: formal white report image (GESEX + Fruit Color) ----------
const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
let logosP = null;
// The Fruit Color logo comes as a JPG with a light checkered background; turn the light grey/white pixels transparent.
function cleanGold(img) {
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, c.width, c.height), p = d.data;
  let minX = c.width, minY = c.height, maxX = 0, maxY = 0;
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i], g = p[i + 1], b = p[i + 2];
    const max = Math.max(r, g, b), min = Math.min(r, g, b), sat = max ? (max - min) / max : 0;
    if (sat < 0.22) p[i + 3] = 0;
    else { const k = i / 4, px = k % c.width, py = (k - px) / c.width; minX = Math.min(minX, px); maxX = Math.max(maxX, px); minY = Math.min(minY, py); maxY = Math.max(maxY, py); }
  }
  x.putImageData(d, 0, 0);
  const t = document.createElement('canvas'); t.width = maxX - minX + 1; t.height = maxY - minY + 1;
  t.getContext('2d').drawImage(c, minX, minY, t.width, t.height, 0, 0, t.width, t.height);
  return t;
}
function logos() {
  if (!logosP) logosP = Promise.all([loadImg('img/gesex.png'), loadImg('img/fruitcolor.jpg').then(cleanGold)]).catch(() => [null, null]);
  return logosP;
}

async function reportCanvas(rows) {
  const [gesex, fc] = await logos();
  const S = 2;                                     // draw at 2x for a sharp image
  const NAVY = '#0e3a6b', INK = '#1d2733', GREY = '#6b7785', LINE = '#d5dbe3', ZEBRA = '#f3f6fa';
  const FONT = '"Segoe UI", "IBM Plex Sans", Arial, sans-serif';
  const cols = DCOLS.map(c => c.k === 'price' ? 'Sales Price (RMB)' : c.t);
  const data = rows.map(r => DCOLS.map(c => {
    if (c.date) return fmt(r[c.k]);
    if (c.k === 'client') return weChatClient(r.client);
    if (c.k === 'vesselName') return byVessel(r.vesselCode, r.transport)?.vesselName || r.vesselName || '';
    if (c.k === 'containerNo') return dailyField(r, 'containerNo');
    return String(r[c.k] ?? '');
  }));
  const m = document.createElement('canvas').getContext('2d');
  m.font = `600 12px ${FONT}`; const hw = cols.map(t => m.measureText(t).width);
  m.font = `13px ${FONT}`;
  const cw = cols.map((t, i) => Math.ceil(Math.max(hw[i], ...data.map(r => m.measureText(r[i]).width)) + 20));
  const pad = 22, rowH = 26, headH = 30, tableW = cw.reduce((a, b) => a + b, 0);
  const logoH = 46;
  const gW = gesex ? gesex.naturalWidth * logoH / gesex.naturalHeight : 0;
  const fW = fc ? fc.width * logoH / fc.height : 0;
  const W = Math.max(tableW, 420 + gW + fW) + pad * 2;
  const top = pad + logoH + 14;
  const footExtra = 22; // status legend row under the table
  const H = top + 4 + headH + rowH * data.length + 52 + footExtra + pad;
  const cv = document.createElement('canvas'); cv.width = W * S; cv.height = H * S;
  const x = cv.getContext('2d'); x.scale(S, S);
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  // title block
  const dates = [...new Set(rows.map(r => r.date).filter(Boolean))].sort();
  x.fillStyle = NAVY; x.font = `700 21px ${FONT}`; x.textBaseline = 'alphabetic';
  x.fillText('DAILY SALES REPORT', pad, pad + 22);
  x.fillStyle = GREY; x.font = `13px ${FONT}`;
  x.fillText(`Date: ${dates.map(fmt).join(', ') || fmt(todayISO())}`, pad, pad + 42);
  // logos on the right
  let lx = W - pad;
  if (fc) { lx -= fW; x.drawImage(fc, lx, pad, fW, logoH); lx -= 14; }
  if (gesex) { lx -= gW; x.drawImage(gesex, lx, pad, gW, logoH); }
  x.fillStyle = NAVY; x.fillRect(pad, top - 6, W - pad * 2, 3);
  // table header
  let y = top + 4, cx = pad;
  x.fillStyle = NAVY; x.fillRect(pad, y, tableW, headH);
  x.font = `600 12px ${FONT}`; x.fillStyle = '#fff'; x.textBaseline = 'middle';
  cols.forEach((t, i) => { x.fillText(t, cx + 10, y + headH / 2); cx += cw[i]; });
  y += headH;
  // rows
  x.font = `13px ${FONT}`;
  data.forEach((r, ri) => {
    if (ri % 2) { x.fillStyle = ZEBRA; x.fillRect(pad, y, tableW, rowH); }
    cx = pad;
    r.forEach((v, i) => {
      const isPrice = i === r.length - 1;
      x.fillStyle = INK; x.font = `${isPrice ? '600 ' : ''}13px ${FONT}`;
      if (isPrice) { x.textAlign = 'right'; x.fillText(v, cx + cw[i] - 10, y + rowH / 2); x.textAlign = 'left'; }
      else x.fillText(v, cx + 10, y + rowH / 2);
      cx += cw[i];
    });
    y += rowH;
  });
  // grid lines
  x.strokeStyle = LINE; x.lineWidth = 1;
  for (let i = 0; i <= data.length; i++) { const yy = top + 4 + headH + i * rowH + .5; x.beginPath(); x.moveTo(pad, yy); x.lineTo(pad + tableW, yy); x.stroke(); }
  cx = pad;
  for (let i = 0; i <= cw.length; i++) { const xx = Math.round(cx) + .5; x.beginPath(); x.moveTo(xx, top + 4); x.lineTo(xx, y); x.stroke(); cx += cw[i] || 0; }
  // Status legend (side by side) + confidentiality notice
  x.textBaseline = 'middle';
  const legY = y + 16;
  const leg = [
    { label: 'Status Opening:', text: 'Opening-day price.' },
    { label: 'Status Following up:', text: 'Price after opening.' },
  ];
  let lxLeg = pad;
  for (const item of leg) {
    x.fillStyle = NAVY; x.beginPath(); x.arc(lxLeg + 3.5, legY, 3.5, 0, Math.PI * 2); x.fill();
    x.font = `600 11px ${FONT}`; x.fillStyle = NAVY;
    x.fillText(item.label, lxLeg + 12, legY);
    const lw = x.measureText(item.label).width;
    x.font = `11px ${FONT}`; x.fillStyle = GREY;
    x.fillText(item.text, lxLeg + 12 + lw + 5, legY);
    lxLeg += 12 + lw + 5 + x.measureText(item.text).width + 28;
  }
  x.textBaseline = 'alphabetic'; x.fillStyle = GREY; x.font = `11px ${FONT}`;
  x.fillText('Prices in RMB per box.', pad, y + 38);
  x.font = `italic 10.5px ${FONT}`;
  x.fillText('CONFIDENTIAL · Internal office information of Fruit Color – GESEX. For internal use only.', pad, y + 56);
  return cv;
}

function wechatSpeciesRank(species) {
  const s = String(species || '').toUpperCase();
  if (/CHERR/.test(s)) return 0;
  if (/NECTAR/.test(s)) return 1;
  return 2;
}
function wechatStatusRank(status) {
  const s = dailyStatus(status) || String(status || '').toUpperCase();
  if (s === 'FOLLOWING UP') return 0;
  if (s === 'OPENING') return 1;
  return 2;
}
/** Photo order: all cherries, then all nectarines. Inside each fruit, one client then the next. Inside each client, Following Up first. */
function wechatReportRows(rows) {
  return rows.slice().sort((a, b) => {
    const sp = wechatSpeciesRank(a.species) - wechatSpeciesRank(b.species);
    if (sp) return sp;
    const ca = weChatClient(a.client) || String(a.client || '').toUpperCase();
    const cb = weChatClient(b.client) || String(b.client || '').toUpperCase();
    const cl = ca.localeCompare(cb);
    if (cl) return cl;
    const st = wechatStatusRank(a.status) - wechatStatusRank(b.status);
    if (st) return st;
    return String(a.vesselCode || '').localeCompare(String(b.vesselCode || ''), undefined, { numeric: true })
      || String(a.variety || '').localeCompare(String(b.variety || ''))
      || String(a.size || '').localeCompare(String(b.size || ''), undefined, { numeric: true });
  });
}

async function copyReportImage(rows) {
  const cv = await reportCanvas(wechatReportRows(rows));
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return 'copied';
  } catch {
    // Phones or browsers that cannot copy images: save the picture instead.
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `Daily Sales ${todayISO()}.png`; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return 'saved';
  }
}

function wechatText(rows) {
  const dates = [...new Set(rows.map(r => r.date))].sort();
  const lines = [`GESEX · DAILY SALES 每日销售 · ${dates.map(fmt).join(', ')}`, ''];
  const groups = new Map();
  for (const r of rows) {
    const k = [r.date, r.status, r.vesselCode, r.client, r.market, r.species].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [, g] of groups) {
    const h = g[0];
    lines.push(`【${h.status || '-'}】 Vessel ${h.vesselCode || '-'} · ${h.client || '-'} · ${h.market || '-'} · ${h.species || '-'}${dates.length > 1 ? ' · ' + fmt(h.date) : ''}`);
    const sub = new Map();
    for (const r of g) { const k = [r.variety, r.netWeight, r.packType, r.label].filter(Boolean).join(' / '); if (!sub.has(k)) sub.set(k, []); sub.get(k).push(r); }
    for (const [k, rs] of sub) {
      lines.push(`  ${k || '-'}`);
      lines.push('  ' + rs.sort((a, b) => String(a.size).localeCompare(String(b.size), undefined, { numeric: true })).map(r => `Size ${r.size || '-'}: ${r.price || '-'}`).join(' | '));
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  }
}

// ---------- commands ----------
const LABELS = Object.fromEntries(CCOLS.map(c => [c.k, c.t]));
async function runCommand(text) {
  const log = $('#cmdLog');
  if (!state.edit) { toast('Turn on Edit mode in Settings to use Commands.'); return; }
  const r = KuaiCommands.interpret(text, state.containers);
  const entry = document.createElement('div');
  if (r.error) {
    entry.className = 'entry err';
    entry.innerHTML = `<div class="said">› ${esc(text)}</div><div>${esc(r.error)}</div>`;
    log.prepend(entry); return;
  }
  const undo = [];
  const lines = [];
  for (const c of r.targets) {
    const before = {};
    for (const k of Object.keys(r.changes)) before[k] = c[k] ?? '';
    if (r.changes.status) r.changes.status = enStatus(r.changes.status);
    const ok = await patchContainer(c, r.changes);
    if (!ok) continue;
    undo.push([c, before]);
    lines.push(`<div class="chg">${esc(c.containerNo)} <span class="said">(${esc(c.vesselCode)} · ${esc(c.vesselName)})</span></div>` +
      Object.entries(r.changes).map(([k, v]) => `<div class="chg">&nbsp;&nbsp;${LABELS[k]}: <span class="said">${esc(CCOLS.find(x => x.k === k)?.date ? fmt(before[k]) : before[k]) || '—'}</span> → <b>${esc(CCOLS.find(x => x.k === k)?.date ? fmt(v) : v)}</b></div>`).join(''));
  }
  entry.className = 'entry';
  entry.innerHTML = `<div class="said">› ${esc(text)}</div>${lines.join('')}<button type="button">Undo</button>`;
  entry.querySelector('button').onclick = async e => {
    for (const [c, before] of undo) await patchContainer(c, before);
    e.target.replaceWith(Object.assign(document.createElement('div'), { className: 'said', textContent: 'Undone.' }));
    renderContainers();
  };
  log.prepend(entry);
  renderContainers();
  for (const [c] of undo) {
    const tr = $(`#ctable tr[data-key="${c.key}"]`);
    if (tr) { tr.scrollIntoView({ block: 'center', behavior: 'smooth' }); Object.keys(r.changes).forEach(k => tr.querySelector(`td[data-k="${k}"]`)?.classList.add('flash')); }
  }
}

// ---------- save ----------
let autoSaveTimer = null;
function queueAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(async () => {
    try {
      const r = await api('/api/save', {
        method: 'POST',
        timeoutMs: 120000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'prices', noPublish: true }),
      });
      state.lastSave = r;
      showLastSave();
      $('#lastSave')?.classList.add('fresh');
    } catch { /* live db already flushed on the server */ }
  }, 1200);
}
function showLastSave() {
  const el = $('#lastSave');
  if (!state.lastSave) { el.textContent = 'Not saved yet'; return; }
  const d = new Date(state.lastSave.at);
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  el.textContent = `Last saved: ${day} · ${time}${state.lastSave.reason && state.lastSave.reason !== 'manual' ? ' (auto)' : ''}`;
}

// ---------- events ----------
function bind() {
  $$('.tab').forEach(b => b.addEventListener('click', () => {
    $$('.tab').forEach(x => x.classList.toggle('on', x === b));
    closeBoxes();
    const tab = b.dataset.tab;
    $('#tab-containers').hidden = tab !== 'containers';
    $('#tab-daily').hidden = tab !== 'daily';
    $('#tab-total').hidden = tab !== 'total';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (tab === 'daily') {
        renderDaily();
        reconcileDailyPrices().then(added => { if (added && !$('#tab-daily').hidden) renderDaily(); }).catch(() => { });
      } else if (tab === 'total') renderTotal();
      else renderContainers();
    }));
  }));
  let qt;
  $('#q').addEventListener('input', e => { clearTimeout(qt); qt = setTimeout(() => { state.q = e.target.value.trim(); renderContainers(); if (!$('#tab-daily').hidden) renderDaily(); if (!$('#tab-total').hidden) renderTotal(); }, 120); });
  $('#tRefresh').addEventListener('click', async () => {
    invalidateSalesCaches();
    await load();
    // drop Daily Sales rows whose Opening Prices no longer exist in Tracking
    const orphans = state.daily.filter(d => {
      const c = byVessel(d.vesselCode, d.transport);
      return c && isISO(d.date) && !priceDaysOf(c).has(d.date);
    });
    for (const d of orphans) {
      try { await api('/api/daily/' + d.id, { method: 'DELETE' }); } catch { }
    }
    if (orphans.length) state.daily = state.daily.filter(d => !orphans.includes(d));
    invalidateSalesCaches();
    renderTotal();
    toast(orphans.length ? `Total Sales updated. Removed ${orphans.length} outdated Daily Sales row${orphans.length === 1 ? '' : 's'}.` : 'Total Sales updated.');
  });
  // V150 · Total Sales / Tracking exports as .xlsx (same columns/rows as before)
  $('#tExport').addEventListener('click', () => {
    const rows = allSales().sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(a.vesselCode).localeCompare(String(b.vesselCode)) || bySize(a.size, b.size));
    const best = r => { const o = vsBest(r); return o ? [o.diff, o.weighted ? `¥${o.best.wavg} ${o.best.client} ${o.best.vesselCode}` : `${o.best.price} ${o.best.client} ${o.best.vesselCode} ${fmt(o.best.date)}`] : ['', '']; };
    const name = `Prices full FC ${fmt(todayISO())}.xlsx`;
    const header = [...TCOLS.map(c => c.t), 'vs Best Sale (RMB)', 'Best Sale of the Same Fruit'];
    const body = rows.map(r => [...TCOLS.map(c => c.date ? fmt(dailyField(r, c.k)) : dailyField(r, c.k)), ...best(r)]);
    downloadXLSX(name, [['Prices full FC', [header, ...body]]]);
    toast(`Exported ${rows.length} sales to "${name}" (Downloads).`);
  });
  // V24 · Prices (Chile Office): Chile columns (no vs Best Sale); FC→FRUIT COLOR, LOF abbreviated
  // V159 · Chile Office XLSX: drop Generica label rows (full Export XLSX still includes them)
  $('#tExportCL').addEventListener('click', () => {
    const chileKeys = ['transport', 'cStatus', 'date', 'market', 'client', 'vesselCode', 'containerNo', 'vesselName', 'species', 'variety', 'packType', 'label', 'category', 'size', 'price'];
    const chileCols = chileKeys.map(k => TCOLS.find(c => c.k === k)).filter(Boolean);
    const rows = allSales()
      .filter(r => !isGenericaLabel(r.label) && String(chileExportPrice(r) ?? '').trim() !== '')
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(a.vesselCode).localeCompare(String(b.vesselCode)) || bySize(a.size, b.size));
    const cell = (r, c) => {
      if (c.date) return fmt(r[c.k]);
      if (c.k === 'client') return weChatClient(r.client);
      if (c.k === 'packType') return salePackType(r) || r.packType || '';
      if (c.k === 'containerNo' || c.k === 'vesselName') return dailyField(r, c.k);
      if (c.k === 'price') return chileExportPrice(r);
      return r[c.k] ?? '';
    };
    const name = `Prices (Chile Office) ${fmt(todayISO())}.xlsx`;
    const header = chileCols.map(c => c.t);
    const body = rows.map(r => chileCols.map(c => cell(r, c)));
    downloadXLSX(name, [['Chile Office', [header, ...body]]]);
    toast(`Exported ${rows.length} sales to "${name}" (Downloads · no Generica).`);
  });
  // V24 · Tracking Full FC: every Tracking column; % Sold at Opening = % only
  $('#cExport').addEventListener('click', () => {
    const list = state.containers.slice().sort((a, b) => (b.eta || '').localeCompare(a.eta || ''));
    const name = `Tracking Full FC ${fmt(todayISO())}.xlsx`;
    const header = [...CCOLS.map(c => c.t), ...DETAIL_COLS.map(d => d[1])];
    const body = list.map(c => [...CCOLS.map(col => trackingVal(c, col, { pctOnly: true })), ...DETAIL_COLS.map(([k]) => detailText(c, k))]);
    downloadXLSX(name, [['Tracking Full FC', [header, ...body]]]);
    toast(`Exported ${list.length} containers to "${name}" (Downloads).`);
  });
  // V24 / V172 · Tracking (Chile Office): no Survey/Claim/Comments/Opening Prices; LOF abbr; % only
  // V137 · only containers whose ATA is today or earlier (no ATA / future ATA excluded)
  $('#cExportCL').addEventListener('click', () => {
    const today = todayISO();
    const list = state.containers
      .filter(c => isISO(c.ata) && String(c.ata).slice(0, 10) <= today)
      .sort((a, b) => String(a.ata).slice(0, 10).localeCompare(String(b.ata).slice(0, 10))
        || String(a.vesselName || '').localeCompare(String(b.vesselName || ''))
        || String(a.vesselCode || '').localeCompare(String(b.vesselCode || ''), undefined, { numeric: true }));
    // V220 · Chile Office XLSX: omit QC Report Requested/Sent (and Survey/Claim/Comments/Opening Prices/QC)
    const cols = CCOLS.filter(c => !['survey', 'claim', 'comments', 'openingPrices', 'qc', 'qcReportRequested'].includes(c.k));
    // Excel sheet tab ≤31 chars — longer names truncate (e.g. "...Office) 0")
    const name = `Tracking (Chile Office) ${fmt(today)}.xlsx`;
    const header = [...cols.map(c => c.t), ...DETAIL_COLS.map(d => d[1])];
    const body = list.map(c => [...cols.map(col => col.k === 'client' ? weChatClient(c.client) : trackingVal(c, col, { pctOnly: true })), ...DETAIL_COLS.map(([k]) => detailText(c, k))]);
    downloadXLSX(name, [['Chile Office', [header, ...body]]]);
    toast(`Exported ${list.length} container${list.length === 1 ? '' : 's'} with ATA ≤ ${fmt(today)} to "${name}" (Downloads).`);
  });
  $('#qltyAttach')?.addEventListener('click', () => {
    if (!state.edit) { toast('Turn on Edit mode in Settings to attach quality files.', true); return; }
    $('#qltyFile')?.click();
  });
  $('#qltyFile')?.addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!state.edit) { toast('Turn on Edit mode in Settings to attach quality files.', true); return; }
    try {
      toast('Reading quality Excel…');
      const buf = await file.arrayBuffer();
      const data = await api('/api/quality/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      qltyRows = data.rows || [];
      if (Array.isArray(data.firmness)) qltyFirmRows = data.firmness;
      if (!$('#qltyFilters')) $('#qltyBody').innerHTML = '<div id="qltyFilters" class="qlty-filters"></div><div id="qltyResults"></div>';
      qltyEnsurePop();
      renderQltyFilters();
      renderQltyResults();
      const added = data.added || 0;
      const skipped = data.skipped || 0;
      if (data.kind === 'firmness') {
        toast(`Added ${added} new firmness reading${added === 1 ? '' : 's'}. ${skipped} already stored.`);
      } else {
        const updated = data.updated || 0;
        toast(`Added ${added} new sample${added === 1 ? '' : 's'}. Updated ${updated}. ${skipped} unchanged.`);
      }
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('#qltyBody')?.addEventListener('click', e => {
    const roll = e.target.closest('[data-qlty-rollup]');
    if (roll) {
      qltyRollup = roll.dataset.qltyRollup === 'compare' ? 'compare' : 'avg';
      qltyLineOpen = '';
      renderQltyResults();
      return;
    }
    const cmp = e.target.closest('[data-qlty-compare]');
    if (cmp) {
      qltyCompareBy = cmp.dataset.qltyCompare || '';
      qltyRollup = 'compare';
      qltyLineOpen = '';
      renderQltyResults();
      return;
    }
    const line = e.target.closest('[data-qlty-line]');
    if (line) {
      const key = line.dataset.qltyLine || '';
      qltyLineOpen = qltyLineOpen === key ? '' : key;
      renderQltyResults();
      return;
    }
    const group = e.target.closest('[data-qlty-group]');
    if (group) {
      qltyGroup = group.dataset.qltyGroup;
      renderQltyResults();
      return;
    }
    const filter = e.target.closest('[data-qlty-filter]');
    if (filter) { qltyOpenFilter(filter.dataset.qltyFilter, filter); return; }
    if (e.target.id === 'qltyClear') qltyResetFilters();
  });
  document.addEventListener('click', e => {
    if (e.target.closest('#qltyPopClear')) { qltyFilterClearOne(); return; }
    if (e.target.closest('#qltyPopAll')) { qltyFilterSelectAll(); return; }
    if (e.target.closest('#qltyPop') || e.target.closest('[data-qlty-filter]')) return;
    if (qltyOpen) qltyClosePop();
  });
  document.addEventListener('input', e => {
    if (e.target.id === 'qltyFind') {
      const q = e.target.value;
      $('#qltyPop')?.querySelectorAll('.qlty-opt').forEach(el => {
        el.hidden = !qltyMatchQuery(el.dataset.label || el.textContent || '', q);
      });
      return;
    }
    if (e.target.id === 'qltyFrom' || e.target.id === 'qltyTo') {
      qltyFrom = $('#qltyFrom')?.value || '';
      qltyTo = $('#qltyTo')?.value || '';
      renderQltyFilters();
      renderQltyResults();
    }
  });
  document.addEventListener('change', e => {
    if (!e.target.closest('#qltyPop')) return;
    if (e.target.matches('[data-qlty-val]')) {
      const dim = $('#qltyPop')?.dataset.dim;
      if (!dim) return;
      if (!qltyPick[dim]) qltyPick[dim] = new Set();
      if (e.target.checked) qltyPick[dim].add(e.target.dataset.qltyVal);
      else qltyPick[dim].delete(e.target.dataset.qltyVal);
      if (QLTY_SPLIT_DIMS.includes(dim) && qltyPick[dim].size >= 2) qltyCompareBy = dim;
      renderQltyFilters();
      renderQltyResults();
    }
    if (e.target.matches('[data-qlty-defect]')) {
      if (e.target.checked) qltyDefectOn.add(e.target.dataset.qltyDefect);
      else qltyDefectOn.delete(e.target.dataset.qltyDefect);
      renderQltyFilters();
      renderQltyResults();
    }
    if (e.target.matches('[data-qlty-exporter]')) {
      const name = String(e.target.dataset.qltyExporter || '').toUpperCase();
      if (e.target.checked) qltyExporter.add(name);
      else qltyExporter.delete(name);
      if (!qltyExporter.size) {
        qltyExporter.add('GESEX');
        e.target.checked = name === 'GESEX';
      }
      qltyDropHiddenPicks();
      const mode = qltyExporterMode();
      if (mode === 'compare') qltyGroup = 'param';
      else if (mode === 'other' && !qltyChartGroups().some(g => g.k === qltyGroup)) qltyGroup = 'variety';
      else if (mode === 'gesex' && !qltyChartGroups().some(g => g.k === qltyGroup)) qltyGroup = 'variety';
      renderQltyFilters();
      renderQltyResults();
    }
    if (e.target.matches('[data-qlty-param]')) {
      const k = e.target.dataset.qltyParam;
      if (e.target.checked) qltyParamOn.add(k);
      else qltyParamOn.delete(k);
      if (k === 'durofel' && e.target.checked) qltyGroup = 'param';
      renderQltyFilters();
      renderQltyResults();
    }
    if (e.target.id === 'qltyFrom' || e.target.id === 'qltyTo') {
      qltyFrom = $('#qltyFrom')?.value || '';
      qltyTo = $('#qltyTo')?.value || '';
      renderQltyFilters();
      renderQltyResults();
    }
  });
  $('#ttable thead').addEventListener('click', e => {
    const th = e.target.closest('th'); const k = th?.dataset.col; if (!k) return;
    if (fpop && fpop.dataset.key === 't' + k) { closeFilter(); return; }
    const items = state._tbase.filter(d => passes(state.tf, kk => dVal(d, kk), k));
    openFilter(th, 't', k, TCOLS.find(c => c.k === k).t, items, (d, kk) => dVal(d, kk));
    fpop.dataset.key = 't' + k;
  });
  $('#qresults').addEventListener('click', e => {
    const k = e.target.closest('[data-goto]')?.dataset.goto; if (!k) return;
    state.open.add(k); state.chip = 'all';
    $$('.tab')[0].click();
    const tr = $(`#ctable tr[data-key="${k}"]`); tr?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  $('#chips').addEventListener('click', e => { const k = e.target.closest('[data-chip]')?.dataset.chip; if (k) { state.chip = k; renderContainers(); } });
  $('#rail').addEventListener('click', e => {
    const b = e.target.closest('.sp'); if (!b) return;
    const k = b.dataset.sp || null; state.species = state.species === k ? null : k;
    $$('.tab')[0].click();
  });
  applyRailCollapsed(railIsCollapsed());
  $('#railToggle')?.addEventListener('click', e => {
    e.stopPropagation();
    applyRailCollapsed(!railIsCollapsed());
  });
  $('#railVessels')?.addEventListener('click', e => {
    const sp = e.target.closest('[data-vslsp]');
    if (sp) {
      const key = sp.dataset.vslsp || '';
      state.railVessel = String(sp.dataset.vsl ?? '');
      state.railVesselSp = state.railVesselSp === key ? '' : key;
      renderRailVessels();
      return;
    }
    const v = e.target.closest('[data-vsl]');
    if (!v) return;
    const name = String(v.dataset.vsl ?? '');
    if (state.railVessel === name) { state.railVessel = ''; state.railVesselSp = ''; }
    else { state.railVessel = name; state.railVesselSp = ''; }
    renderRailVessels();
  });
  $('#railVesselQ')?.addEventListener('input', e => {
    state.railVesselQ = e.target.value;
    renderRailVessels();
  });
  $('#railVesselQ')?.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    e.target.value = '';
    state.railVesselQ = '';
    renderRailVessels();
  });
  $('#ctable thead').addEventListener('click', e => {
    const th = e.target.closest('th'); const k = th?.dataset.col; if (!k) return;
    if (fpop && fpop.dataset.key === 'c' + k) { closeFilter(); return; }
    const { base, chipFn } = state._cbase;
    const items = base.filter(x => chipFn(x.s) && passes(state.cf, kk => cVal(x.c, x.s, kk), k));
    openFilter(th, 'c', k, CCOLS.find(c => c.k === k).t, items, (x, kk) => cVal(x.c, x.s, kk));
    fpop.dataset.key = 'c' + k;
  });
  $('#ctable tbody').addEventListener('click', async e => {
    const xb = e.target.closest('[data-delc]');
    if (xb) { askDeleteContainer(xb.dataset.delc); return; }
    const pj = e.target.closest('[data-packjpeg]');
    if (pj) {
      e.preventDefault(); e.stopPropagation();
      const c = state.containers.find(x => x.key === pj.dataset.packjpeg);
      if (c) copyPackingListImage(c).catch(err => toast(err.message || String(err), true));
      return;
    }
    const pb = e.target.closest('[data-pallets]');
    if (pb) { const c = state.containers.find(x => x.key === pb.dataset.pallets); if (c) openPallets(pb, c); return; }
    const rs = e.target.closest('[data-repsamples]');
    if (rs) { const c = state.containers.find(x => x.key === rs.dataset.repsamples); if (c) openRepSamples(c); return; }
    const dx = e.target.closest('.d-x[data-ddim]');
    if (dx) {
      e.preventDefault(); e.stopPropagation();
      const c = state.containers.find(x => x.key === dx.dataset.dkey);
      if (!c) return;
      tipPinned = true;
      if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'tipbox'; document.body.appendChild(tipEl); }
      tipEl.innerHTML = `<button type="button" class="tip-x" aria-label="Close">×</button>${detailCrossTip(c, dx.dataset.ddim, dx.dataset.dval)}`;
      tipEl.hidden = false;
      tipEl.classList.add('pinned');
      placeTipNear(dx);
      return;
    }
    if (e.target.closest('input[data-mk]')) return; // typing in detail field — do not toggle row
    const tr = e.target.closest('tr.c'); if (!tr) return;
    const c = state.containers.find(x => x.key === tr.dataset.key); if (!c) return;
    const td = e.target.closest('td');
    // V66/V67 · ETA opens Original / Updated (view only; changes via upload)
    if (td?.dataset.k === 'eta') { showEta(td, c); return; }
    // V77 · QC Report YES → download dialog (works in view-only too)
    if (td?.dataset.k === 'qc') { if (qcHas(c)) showQc(td, c); return; }
    if (td?.dataset.k === 'qcReportRequested') {
      const btn = e.target.closest('[data-qcreq]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      if (state.viewOnly || isHistSeason()) { toast('QC Report Requested/Sent is read-only here.', true); return; }
      if (!state.edit) { toast('Turn on Edit mode in Settings to set QC Report Requested/Sent.', true); return; }
      const cur = normQcReq(c.qcReportRequested);
      let v;
      if (btn.dataset.qcreq === 'No') v = cur === 'No' ? '' : 'No';
      else if (cur === 'Yes') v = 'Sent';
      else if (cur === 'Sent') v = '';
      else v = 'Yes';
      if (cur === v) return;
      patchContainer(c, { qcReportRequested: v }).then(ok => { if (ok) renderContainers(); });
      return;
    }
    // V102 · Comments / Survey / Claim → large note box (read without Edit; write with Edit mode)
    if (td?.dataset.k === 'comments' || td?.dataset.k === 'survey' || td?.dataset.k === 'claim') {
      editNoteBox(td, c, td.dataset.k); return;
    }
    if (td?.classList.contains('ed') && state.edit) { startEdit(td, c); return; }
    if (td?.classList.contains('editing')) return;
    // V160 · left edge click pins / unpins the row (does not open detail)
    const edge = tr.getBoundingClientRect();
    if (e.clientX - edge.left <= 14) {
      if (!state.pinC) state.pinC = new Set();
      if (state.pinC.has(c.key)) state.pinC.delete(c.key); else state.pinC.add(c.key);
      tr.classList.toggle('pin', state.pinC.has(c.key));
      return;
    }
    state.open.has(c.key) ? state.open.delete(c.key) : state.open.add(c.key);
    renderContainers();
  });

  // upload (toolbar + drag-drop on Tracking)
  $('#file').addEventListener('change', async e => {
    const files = [...e.target.files]; e.target.value = '';
    await runUploadFiles(files);
  });
  bindTrackingDropImport();

  // save (+ force publish so the phone gets latest Market Prices / Tracking)
  $('#saveBtn').addEventListener('click', async () => {
    try {
      const r = await api('/api/save', { method: 'POST', timeoutMs: 120000 });
      state.lastSave = r;
      showLastSave();
      $('#lastSave').classList.add('fresh');
      const pubOk = r.publish?.state === 'ok';
      const pubErr = r.publish?.error;
      const dbName = r.fullDb ? ` · Full DB ${r.fullDb}` : ' · Full DB in Saves\\Full DB';
      toast(pubOk
        ? `Saved · phone updated${dbName}`
        : (pubErr ? `Saved (CSV + Full DB). Phone publish failed: ${pubErr}` : `Saved CSV + Full DB${dbName}`));
    } catch (e) { toast('Save failed: ' + e.message, true); }
  });
  // V233 · Restore from dated Full DB json
  $('#restoreDbFile')?.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (!state.edit) { toast('Turn on Edit mode in Settings to restore.', true); return; }
    if (!/\.json$/i.test(f.name || '')) { toast('Choose a .json Full DB file.', true); return; }
    const ok = confirm(`Restore Kuai Tracking from:\n${f.name}\n\nThis replaces ALL current containers and Daily Sales with that snapshot.\nA safety copy of today's data is saved first in Saves\\Full DB.`);
    if (!ok) return;
    try {
      const text = await f.text();
      let parsed;
      try { parsed = JSON.parse(text); }
      catch { toast('That file is not valid JSON.', true); return; }
      const r = await api('/api/restore-db', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
        timeoutMs: 120000,
      });
      await load();
      toast(`Restored ${r.containers} containers · ${r.daily} Daily Sales.` + (r.preBackup ? ` Safety copy: ${r.preBackup}` : ''));
    } catch (err) {
      toast('Restore failed: ' + (err.message || err), true);
    }
  });

  // daily
  $('#dImport').addEventListener('click', () => importContainers().catch(err => toast(err.message, true)));
  $('#adCancel').addEventListener('click', () => $('#addDlg').hidden = true);
  $('#adCode').addEventListener('input', previewAdd);
  $('#adForm').addEventListener('change', previewAdd);
  $('#adForm').addEventListener('submit', e => { e.preventDefault(); addRowFromDialog().catch(err => toast(err.message, true)); });
  $('#upOk').addEventListener('click', () => {
    const updates = [];
    for (const el of document.querySelectorAll('#upBody [data-upfield]:checked')) {
      const field = el.dataset.upfield;
      const keys = String(el.dataset.upkeys || el.dataset.upkey || '').split(',').map(s => s.trim()).filter(Boolean);
      for (const key of keys) updates.push({ key, field });
    }
    const packEl = $('#upPackType');
    const defaultPackType = packEl ? String(packEl.value || '').trim() : '';
    if ($('#upAskPack') && !defaultPackType) {
      toast('Please type the Packing Type for this file (e.g. CARTÓN MALETA 5 KG).', true);
      packEl?.focus();
      return;
    }
    $('#upDlg').hidden = true;
    upDecide?.({ go: true, updates, defaultPackType });
    upDecide = null;
  });
  $('#upCancel').addEventListener('click', () => { $('#upDlg').hidden = true; upDecide?.({ go: false }); upDecide = null; });
  $('#upBody')?.addEventListener('click', e => {
    const all = e.target.closest('[data-upall]');
    if (all) {
      const on = all.dataset.upall === '1';
      document.querySelectorAll('#upBody [data-upfield]').forEach(el => { el.checked = on; });
      return;
    }
    const mute = e.target.closest('.up-mute');
    if (!mute) return;
    e.preventDefault();
    e.stopPropagation();
    muteUploadChange(mute).catch(err => toast(err.message, true));
  });
  $('#ignBtn')?.addEventListener('click', () => openIgnoredUploadDlg().catch(err => toast(err.message, true)));
  $('#ignClose')?.addEventListener('click', () => { $('#ignDlg').hidden = true; });
  $('#ignBody')?.addEventListener('click', e => {
    const un = e.target.closest('[data-unignore]');
    if (!un) return;
    unignoreUploadChange(Number(un.dataset.unignore)).catch(err => toast(err.message, true));
  });
  // Daily Sales dates: box like the toolbar buttons; one or more dates
  $('#dTodayLabel').addEventListener('click', e => {
    const btn = e.target.closest('#dViewBtn'); if (!btn) return;
    const open = document.querySelector('.ddate-pop');
    if (open) { open.remove(); return; }
    openDailyDates(btn);
  });
  document.addEventListener('click', e => {
    if (e.target.closest('.ddate-pop') || e.target.closest('#dViewBtn') || e.target.closest('#dTodayLabel')) return;
    document.querySelectorAll('.ddate-pop').forEach(b => b.remove());
  });

  $('#dAdd').addEventListener('click', () => {
    if (!state.edit) { toast('Turn on Edit mode in Settings to add rows.'); return; }
    $('#adCode').value = ''; $('#adPreview').textContent = ''; $('#addDlg').hidden = false; $('#adCode').focus();
  });
  $('#dClear').addEventListener('click', () => {
    state._dCleared = true;
    state.dViewDates = new Set();
    state.df = {};
    state.dSel.clear();
    syncDailyDateFilter();
    renderDaily();
    toast('Daily Sales cleared.');
  });
  $('#dtable thead').addEventListener('click', e => {
    const th = e.target.closest('th'); const k = th?.dataset.col; if (!k) return;
    if (fpop && fpop.dataset.key === 'd' + k) { closeFilter(); return; }
    const items = state._dbase.filter(d => passes(state.df, kk => dVal(d, kk), k));
    openFilter(th, 'd', k, DCOLS.find(c => c.k === k).t, items, (d, kk) => dVal(d, kk));
    fpop.dataset.key = 'd' + k;
  });
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-clear],[data-clearall]'); if (!b) return;
    const t = b.dataset.table || b.dataset.clearall; const f = t === 'c' ? state.cf : t === 't' ? state.tf : state.df;
    if (b.dataset.clearall) { Object.keys(f).forEach(k => f[k] = null); if (t === 'c') { state.chip = 'all'; state.species = null; state.ssDay = null; ssLabel(); } } else f[b.dataset.clear] = null;
    t === 'c' ? renderContainers() : t === 't' ? renderTotal() : renderDaily();
  });
  $('#dtable').addEventListener('click', async e => {
    if (e.target.id === 'dAll') {
      const shown = state._dShown || [];
      if (e.target.checked) {
        for (const r of shown) if (!isGenericaLabel(r.label)) state.dSel.add(r.id);
      } else {
        for (const r of shown) if (!isGenericaLabel(r.label)) state.dSel.delete(r.id);
      }
      renderDaily(); return;
    }
    const tr = e.target.closest('tbody tr'); if (!tr) return;
    const r = state.daily.find(d => d.id === +tr.dataset.id); if (!r) return;
    if (e.target.matches('input[type=checkbox]')) { e.target.checked ? state.dSel.add(r.id) : state.dSel.delete(r.id); renderDaily(); return; }
    if (e.target.dataset.del) {
      if (!state.edit) { toast('Turn on Edit mode in Settings to delete rows.'); return; }
      await api('/api/daily/' + r.id, { method: 'DELETE' });
      state.daily = state.daily.filter(d => d.id !== r.id); state.dSel.delete(r.id); renderDaily(); return;
    }
    // V21 · Daily Sales cells are read-only (data comes from Tracking). Status is derived, not typed.
  });
  $('#dCopy').addEventListener('click', async () => {
    const shown = state._dShown || [];
    const rows = shown.filter(d => state.dSel.has(d.id));
    if (!rows.length) { toast('Select the rows on screen to copy.', true); return; }
    $('#dCopy').disabled = true;
    try {
      const how = await copyReportImage(rows);
      toast(how === 'copied' ? `Image with ${rows.length} rows copied. Paste it in WeChat with Ctrl+V.` : `Image with ${rows.length} rows saved. Send it in WeChat as a picture.`);
    } catch (e) { toast('Could not create the image: ' + e.message, true); }
    finally { $('#dCopy').disabled = !state.dSel.size; }
  });
  $('#dDel').addEventListener('click', async e => {
    const b = e.currentTarget;
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = `Confirm delete (${state.dSel.size})`; return; }
    for (const id of state.dSel) { await api('/api/daily/' + id, { method: 'DELETE' }); }
    state.daily = state.daily.filter(d => !state.dSel.has(d.id)); state.dSel.clear(); renderDaily();
  });

  // commands drawer

  // settings
  const openSet = open => { $('#settings').hidden = !open; $('#setBtn').setAttribute('aria-expanded', open); };
  $('#setBtn').addEventListener('click', e => { e.stopPropagation(); openSet($('#settings').hidden); });
  document.addEventListener('click', e => { if (!$('#settings').hidden && !e.target.closest('#settings')) openSet(false); });
  $('#editSwitch').addEventListener('click', () => { setEdit(!state.edit); toast(state.edit ? 'Edit mode ON: cells can be edited.' : 'Edit mode OFF: tables are locked.'); });

  // phone link settings (PC only)
  const fmtPubWhen = iso => iso ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const showPub = p => {
    const st = $('#pubStatus'); st.className = 'pub-status';
    const t = fmtPubWhen(p.status?.at);
    $('#pubToken').placeholder = p.hasToken ? 'GitHub token saved (paste a new one to replace it)' : 'GitHub token (github_pat_…)';
    if (!p.hasToken || !p.hasPassword) st.textContent = 'Not set up yet. Paste the GitHub token, choose a password and press Save & publish.';
    else if (p.status?.state === 'error') { st.classList.add('err'); st.textContent = 'Last publish failed: ' + p.status.error; }
    else if (p.status?.state === 'publishing') st.textContent = 'Publishing…';
    else if (!p.enabled) st.textContent = 'Publishing is OFF.';
    else { st.classList.add('ok'); st.textContent = t ? 'Published ' + t + '. It updates within 10 minutes of any change.' : 'Waiting for the first publish…'; }
    $('#pubLinkRow').hidden = !p.link || !p.hasPassword; $('#pubLink').textContent = p.link;
    const sw = $('#pubSwitch'); sw.setAttribute('aria-checked', !!p.enabled); sw.querySelector('.lbl').textContent = p.enabled ? 'ON' : 'OFF';
    const br = $('#braulioStatus');
    const btn = $('#braulioUpdate');
    if (br) {
      br.className = 'pub-status';
      const ready = p.hasToken && p.hasPassword;
      if (btn) btn.disabled = !ready || p.status?.state === 'publishing';
      if (!ready) br.textContent = 'Set up Phone link first (token + password).';
      else if (p.status?.state === 'publishing') br.textContent = 'Publishing your latest data to Braulio’s link…';
      else if (p.status?.state === 'error') { br.classList.add('err'); br.textContent = 'Last publish failed: ' + p.status.error; }
      else if (!p.enabled) { br.classList.add('warn'); br.textContent = 'Publishing is OFF. Turn it on under Phone link, then press Update.'; }
      else if (!p.upToDate) {
        br.classList.add('warn');
        br.textContent = t
          ? `Not up to date. Last published ${t}. Your data is newer — press the button to update Braulio’s link.`
          : 'Not up to date. Press the button to publish your latest data to Braulio’s link.';
      }
      else { br.classList.add('ok'); br.textContent = t ? `Up to date. Published ${t}.` : 'Up to date.'; }
    }
  };
  const refreshPub = () => api('/api/publish').then(showPub).catch(() => { $('#pubBox').hidden = true; const b = $('#braulioBox'); if (b) b.hidden = true; });
  $('#setBtn').addEventListener('click', refreshPub);
  $('#pubSave').addEventListener('click', async () => {
    const pw = $('#pubPw').value, token = $('#pubToken').value.trim();
    if (pw && pw.length < 6) { toast('Use at least 6 characters.', true); return; }
    $('#pubStatus').textContent = 'Publishing…';
    try { const p = await api('/api/publish', { method: 'POST', timeoutMs: 180000, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, ...(pw ? { password: pw } : {}), ...(token ? { token } : {}) }) }); $('#pubPw').value = ''; $('#pubToken').value = ''; showPub(p); }
    catch (e) { toast(e.message, true); }
  });
  $('#pubSwitch').addEventListener('click', async () => {
    const on = $('#pubSwitch').getAttribute('aria-checked') !== 'true';
    try { showPub(await api('/api/publish', { method: 'POST', timeoutMs: 180000, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: on }) })); } catch (e) { toast(e.message, true); }
  });
  $('#pubCopy').addEventListener('click', async () => { const ok = await copyText($('#pubLink').textContent); toast(ok ? 'Link copied.' : 'Select the link and copy it.'); });
  $('#braulioUpdate')?.addEventListener('click', async () => {
    const btn = $('#braulioUpdate');
    const br = $('#braulioStatus');
    if (btn) btn.disabled = true;
    if (br) { br.className = 'pub-status'; br.textContent = 'Publishing your latest data to Braulio’s link…'; }
    try {
      const p = await api('/api/publish', {
        method: 'POST',
        timeoutMs: 180000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      showPub(p);
      if (p.status?.state === 'ok') toast("Braulio’s link updated with your latest data.");
      else toast(p.status?.error || 'Publish did not finish.', true);
    } catch (e) { toast(e.message, true); refreshPub(); }
    finally { if (btn) btn.disabled = false; }
  });

  // status suggestions
  const dl = document.createElement('datalist'); dl.id = 'statusList';
  dl.innerHTML = ['SOLD', 'IN PROCESS', 'IN TRANSIT', 'ARRIVED', 'UNDER INSPECTION', 'ON HOLD'].map(v => `<option value="${v}">`).join('');
  document.body.appendChild(dl);
}

// ---------- phone link (github.io): encrypted snapshot, decrypted here with the password ----------
const REMOTE = location.protocol === 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
// V213 · Tracy portal (Pallet Finder only)
const TRACY = !!window.KT_TRACY || /\/tracy\.html(?:$|\?)/i.test(location.pathname + location.search);
const TRACY_USER = 'Tracy';
const LOGIN_WEEK_KEY_TRACY = 'kt-login-week-tracy';
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function decryptSnapshot(enc, password) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(enc.salt), iterations: enc.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const gz = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(enc.iv) }, key, b64(enc.data));
  const text = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return JSON.parse(text);
}
/** V29 · login art opt 2/3 + one real password panel (covers the painted form so it is not duplicated). */
function pickGateScene() {
  const pick = Math.random() < 0.5 ? '2' : '3';
  const shot = $('#gateShot');
  const art = $('#gateArt');
  if (shot) shot.dataset.scene = pick;
  if (art) {
    art.src = (pick === '2' ? 'img/gate-opt2.jpg' : 'img/gate-opt3.jpg') + '?v=52';
    art.alt = 'Kuai Tracking';
  }
  const title = $('#gatePanelTitle');
  const sub = $('#gatePanelSub');
  const userLab = $('#gateUserLab');
  const passLab = $('#gatePassLab');
  const go = $('#gateGo');
  const userInp = document.querySelector('#gateForm .gp-user input');
  if (pick === '2') {
    if (title) title.textContent = 'Secure Access';
    if (sub) sub.textContent = 'Type your password to open Kuai Tracking.';
    if (userLab) userLab.textContent = 'User ID';
    if (passLab) passLab.textContent = 'Password';
    if (userInp) userInp.value = 'CANTI_ADMIN';
    if (go) go.textContent = 'Unlock Tracking';
  } else {
    if (title) title.textContent = 'Secure Access';
    if (sub) sub.textContent = 'Sign in to track shipments.';
    if (userLab) userLab.textContent = 'Operator ID';
    if (passLab) passLab.textContent = 'Passphrase';
    if (userInp) userInp.value = 'CANTI_ADMIN';
    if (go) go.textContent = 'Unlock Tracking Console';
  }
  const eye = $('#gateEye');
  const pw = $('#gatePw');
  if (pw) { pw.placeholder = ''; pw.type = 'password'; }
  if (eye) { eye.classList.remove('on'); eye.title = 'Show password'; eye.setAttribute('aria-label', 'Show password'); }
}
function lockGateViewport() {
  document.querySelector('meta[name="viewport"]')?.setAttribute(
    'content', 'width=device-width, initial-scale=1, maximum-scale=1, minimum-scale=1, user-scalable=no, viewport-fit=cover');
  document.documentElement.style.touchAction = 'none';
}
function unlockGateViewport() {
  document.querySelector('meta[name="viewport"]')?.setAttribute(
    'content', 'width=device-width, initial-scale=1, viewport-fit=cover');
  document.documentElement.style.touchAction = '';
}
// Login stays valid for 7 days on this browser. The password is asked again after that.
const LOGIN_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WEEK_KEY = 'kt-login-week';
function packLoginPw(pw) {
  try { return btoa(unescape(encodeURIComponent(String(pw || '')))); } catch { return ''; }
}
function unpackLoginPw(s) {
  try { return decodeURIComponent(escape(atob(String(s || '')))); } catch { return ''; }
}
function rememberLoginWeek(pw) {
  if (!pw) return;
  try { localStorage.setItem(LOGIN_WEEK_KEY, JSON.stringify({ at: Date.now(), p: packLoginPw(pw) })); } catch { }
}
function recalledLoginWeek() {
  try {
    const j = JSON.parse(localStorage.getItem(LOGIN_WEEK_KEY) || 'null');
    const at = Number(j?.at);
    if (!j || !at || Date.now() < at || Date.now() - at >= LOGIN_WEEK_MS) return '';
    return unpackLoginPw(j.p);
  } catch { return ''; }
}
function forgetLoginWeek() {
  try { localStorage.removeItem(LOGIN_WEEK_KEY); } catch { }
}
function askPassword(msg, opts = {}) {
  return new Promise(resolve => {
    lockGateViewport();
    const text = $('#gateText');
    if (text) text.textContent = opts.text || 'Enter the password to view the containers.';
    pickGateScene();
    $('#gate').hidden = false;
    const err = $('#gateErr');
    if (err) { err.hidden = !msg; err.textContent = msg || ''; }
    const pw = $('#gatePw');
    if (pw) { pw.disabled = false; pw.value = ''; pw.focus({ preventScroll: true }); }
    const go = $('#gateGo');
    if (go) go.disabled = false;
    $('#gateForm').onsubmit = e => {
      e.preventDefault();
      const v = $('#gatePw')?.value;
      // V50 · do not hide the gate before claim/load finish (Drive can stall → empty Tracking)
      if (v) { if (!opts.keepOpen) $('#gate').hidden = true; resolve(v); }
    };
  });
}
$('#gateEye')?.addEventListener('click', () => {
  const pw = $('#gatePw'); const eye = $('#gateEye'); if (!pw || !eye) return;
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  eye.classList.toggle('on', show);
  eye.title = show ? 'Hide password' : 'Show password';
  eye.setAttribute('aria-label', eye.title);
  pw.focus();
});
$('#gateForgot')?.addEventListener('click', () => {
  const box = $('#gateHint');
  const t = $('#gateHintText');
  if (t) t.textContent = 'music band';
  if (box) box.hidden = false;
});
$('#gateHintOk')?.addEventListener('click', () => { const box = $('#gateHint'); if (box) box.hidden = true; });
$('#gateHint')?.addEventListener('click', e => { if (e.target.id === 'gateHint') e.currentTarget.hidden = true; });
async function loadRemote() {
  let enc, offline = false;
  try {
    const r = await fetch('data/snapshot.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    enc = await r.json();
    try { localStorage.setItem('kt-enc', JSON.stringify(enc)); } catch { }
  } catch (e) {
    try { enc = JSON.parse(localStorage.getItem('kt-enc')); } catch { }
    if (!enc) throw new Error('Could not load the data. Check your internet or VPN.');
    offline = true;
  }
  // View link: remember a successful login for one week
  const remembered = recalledLoginWeek();
  if (remembered) {
    try {
      const s = await decryptSnapshot(enc, remembered);
      s.viewOnly = true;
      return { s, offline };
    } catch { forgetLoginWeek(); }
  }
  let msg = null;
  for (;;) {
    const pw = await askPassword(msg, { text: 'Enter the password to view the containers.' });
    try {
      const s = await decryptSnapshot(enc, pw);
      rememberLoginWeek(pw);
      s.viewOnly = true;
      return { s, offline };
    } catch { msg = 'Wrong password. Try again.'; }
  }
}

// ---------- V27/V99 · Windows edits; Mac visualization by default (no lock fight). ----------
let editorLive = false, editorHb = null, editorWatch = null;
const EDITOR_GATE_TEXT = 'Enter the password to edit on this computer. The other computer will show that the web is open here and will close its edit session.';
function editorBannerText(info) {
  if (info?.message) return info.message;
  const place = info?.place || '';
  if (place === 'Windows' || /win/i.test(info?.platform || '') || /canti/i.test(info?.machine || '')) return 'Web open on Windows';
  if (place === 'Mac' || /darwin|mac/i.test(info?.platform || '') || /mac/i.test(info?.machine || '')) return 'Web is being used by Mac';
  if (info?.machine) return `Web open on ${info.machine}`;
  return 'Web open on another computer';
}
function showEditorKick(info) {
  editorLive = false;
  clearInterval(editorHb);
  editorHb = null;
  try { closeBoxes(); } catch { }
  try { closeFilter(); } catch { }
  const el = $('#editorKick');
  const t = $('#kickText');
  if (t) {
    t.textContent = `${editorBannerText(info)}. This edit session is closed automatically so both computers do not interfere.`;
  }
  if (el) el.hidden = false;
  document.body.classList.add('editor-kicked');
  updateEditorBadge(info);
}
function hideEditorKick() {
  const el = $('#editorKick');
  if (el) el.hidden = true;
  document.body.classList.remove('editor-kicked');
}
function updateEditorBadge(info) {
  const b = $('#viewBadge');
  if (!b) return;
  let msg = editorBannerText(info);
  // Never show "Web open on Windows" next to the Kuai Tracking brand
  if (/^Web open on Windows$/i.test(String(msg || '').trim())) msg = '';
  if (editorLive || (!state.viewOnly && !msg)) {
    b.hidden = true;
    b.textContent = '';
    b.classList.remove('editor-elsewhere');
    return;
  }
  if (!msg && !state.viewOnly) { if (!b.dataset.keep) b.hidden = true; return; }
  if (state.viewOnly || info?.held || info?.message || info?.place || msg) {
    b.hidden = false;
    const base = state.viewOnly ? 'VIEW ONLY' : '';
    b.textContent = base && msg ? `${base} · ${msg}` : (msg || base || 'VIEW ONLY');
    b.classList.toggle('editor-elsewhere', /Mac|another/i.test(msg));
  }
}
function startEditorHeartbeat() {
  clearInterval(editorHb);
  editorHb = setInterval(async () => {
    if (!editorLive || REMOTE) return;
    try {
      const r = await fetch('/api/editor/heartbeat', { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok || data.kicked) showEditorKick(data);
    } catch { /* network blip — next tick */ }
  }, 2000);
}
/** Mac / visualization: watch who holds the editor without claiming the lock. */
function startEditorWatch() {
  clearInterval(editorWatch);
  const tick = async () => {
    if (REMOTE || editorLive) return;
    try {
      const r = await fetch('/api/editor/status');
      const data = await r.json().catch(() => ({}));
      if (data.held && !data.mine) updateEditorBadge(data);
      else if (data.message) updateEditorBadge(data);
    } catch { /* ignore */ }
  };
  tick();
  editorWatch = setInterval(tick, 4000);
}
async function unlockEditor() {
  hideEditorKick();
  // Silent week-login must give up quickly so the password box can be typed.
  const silentAbort = new AbortController();
  const silentTimer = setTimeout(() => silentAbort.abort(), 12000);
  const signal = silentAbort.signal;
  // Mac policy: visualization only — never claim (Windows keeps the editor)
  try {
    const pol = await api('/api/editor/policy', { timeoutMs: 12000, retries: 0, signal });
    if (pol.forceViewOnly) {
      editorLive = false;
      state.viewOnly = true;
      updateEditorBadge(pol.editor?.held ? pol.editor : { message: 'Web open on Windows', place: 'Windows', held: true });
      startEditorWatch();
      return { viewOnly: true };
    }
  } catch { /* old/slow server — fall through to claim */ }
  // V232 · claim must stay snappy (server no longer awaits Drive). Long timeouts left UI on "Starting…".
  const claimEditorPw = (pw, quiet) => api('/api/editor/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pw }),
    timeoutMs: 20000,
    retries: 0,
    ...(quiet ? { signal } : {}),
  });
  const viewOnlyMac = e => e?.message && /visualization-only|Mac is visualization/i.test(e.message);
  const remembered = recalledLoginWeek();
  if (remembered) {
    try {
      await claimEditorPw(remembered, true);
      editorLive = true;
      hideEditorKick();
      startEditorHeartbeat();
      updateEditorBadge({});
      return { viewOnly: false };
    } catch (e) {
      if (viewOnlyMac(e)) {
        editorLive = false;
        state.viewOnly = true;
        updateEditorBadge({ message: 'Web open on Windows', place: 'Windows', held: true });
        startEditorWatch();
        return { viewOnly: true };
      }
      if (/wrong password/i.test(e.message || '')) forgetLoginWeek();
    }
  }
  clearTimeout(silentTimer);
  let msg = null;
  for (;;) {
    const pw = await askPassword(msg, { text: EDITOR_GATE_TEXT, keepOpen: true });
    const go = $('#gateGo');
    if (go) { go.disabled = true; go.textContent = 'Opening…'; }
    try {
      await claimEditorPw(pw, false);
      rememberLoginWeek(pw);
      break;
    } catch (e) {
      if (viewOnlyMac(e)) {
        editorLive = false;
        state.viewOnly = true;
        updateEditorBadge({ message: 'Web open on Windows', place: 'Windows', held: true });
        startEditorWatch();
        return { viewOnly: true };
      }
      msg = e.message || 'Wrong password.';
      if (go) { go.disabled = false; go.textContent = 'Unlock Tracking'; }
    }
  }
  editorLive = true;
  hideEditorKick();
  startEditorHeartbeat();
  updateEditorBadge({}); // clear brand badge on this editor PC
  return { viewOnly: false };
}
$('#kickReopen')?.addEventListener('click', async () => {
  try {
    const r = await unlockEditor();
    const go = $('#gateGo');
    if (go) go.textContent = 'Loading data…';
    await load();
    $('#gate').hidden = true;
    if (r?.viewOnly) toast('Mac is visualization-only. Edit on Windows.');
    else toast('Editor opened on this computer. The other computer will close.');
  } catch (e) { toast(e.message, true); $('#gate').hidden = true; }
});

// Phone / other devices get a view-only copy. The last data received is kept on the device,
// so search keeps working even if the PC cannot be reached for a while.
// Upload summary window: new containers + V63 confirm field updates (old vs new / empty → add).
let upDecide = null;
let dropDecide = null;
let dropDepth = 0;
const IMPORT_FILE_RE = /\.(csv|xlsx)$/i;
function isImportableFile(f) {
  return !!(f && IMPORT_FILE_RE.test(f.name || ''));
}
/** Tracking tab visible, no side panel covering the table, editor PC only. */
function trackingDropTargetOk() {
  if (REMOTE || state.viewOnly) return false;
  if (document.body.classList.contains('viewer') || document.body.classList.contains('phone')) return false;
  const tab = $('#tab-containers');
  if (!tab || tab.hidden) return false;
  if ([...document.querySelectorAll('.sidepanel')].some(p => p && !p.hidden)) return false;
  return true;
}
function setDropOverlay(on) {
  const el = $('#dropOverlay');
  if (!el) return;
  el.hidden = !on;
  el.setAttribute('aria-hidden', on ? 'false' : 'true');
  document.body.classList.toggle('drop-hover', !!on);
  if (!on) dropDepth = 0;
}
function hasDragFiles(e) {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  return [...types].includes('Files');
}
function showDropConfirm(files) {
  const list = [...files];
  $('#dropFiles').textContent = list.map(f => f.name).join('\n');
  $('#dropDlg').hidden = false;
  return new Promise(res => { dropDecide = res; });
}
async function runUploadFiles(fileList) {
  const files = [...fileList || []].filter(Boolean);
  if (!files.length) return;
  if (REMOTE || state.viewOnly) { toast('Upload is only available on the editor PC.', true); return; }
  if (!state.edit) { toast('Turn on Edit mode in Settings to upload.', true); return; }
  const loadId = new Date().toISOString(); // every file chosen together is one load (Load Allocation > This load)
  for (const f of files) {
    try {
      toast(`Reading ${f.name}…`);
      const preview = await api('/api/import?dry=1', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(f.name) }, body: f });
      showUploadSummary(f.name, preview);
      const decide = await new Promise(res => { upDecide = res; });
      if (!decide?.go) { toast(`${f.name}: cancelled. Nothing was loaded.`); continue; }
      const headers = {
        'X-Filename': encodeURIComponent(f.name),
        'X-Load-Id': loadId,
        'X-Apply-Updates': encodeURIComponent(JSON.stringify(decide.updates || [])),
      };
      if (decide.defaultPackType) headers['X-Default-Pack-Type'] = encodeURIComponent(decide.defaultPackType);
      const r = await api('/api/import', { method: 'POST', headers, body: f });
      await load(); if (!$('#adjPanel').hidden) renderAdj();
      const bits = [];
      if ((r.newCodes || []).length) bits.push(`${r.newCodes.length} new`);
      if (r.fieldsUpdated) bits.push(`${r.fieldsUpdated} field update${r.fieldsUpdated === 1 ? '' : 's'}`);
      toast(`${f.name}: loaded${bits.length ? ' · ' + bits.join(' · ') : '.'}`);
    } catch (err) { toast(`${f.name}: ${err.message}`, true); }
  }
}
function bindTrackingDropImport() {
  const onDragEnter = e => {
    if (!hasDragFiles(e)) return;
    if (!trackingDropTargetOk()) return;
    e.preventDefault();
    dropDepth += 1;
    setDropOverlay(true);
  };
  const onDragOver = e => {
    if (!hasDragFiles(e)) return;
    if (!trackingDropTargetOk()) {
      if (document.body.classList.contains('drop-hover')) setDropOverlay(false);
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if ($('#dropOverlay')?.hidden) setDropOverlay(true);
  };
  const onDragLeave = e => {
    if (!document.body.classList.contains('drop-hover') && dropDepth === 0) return;
    dropDepth = Math.max(0, dropDepth - 1);
    if (dropDepth === 0) setDropOverlay(false);
  };
  const onDrop = async e => {
    const files = [...(e.dataTransfer?.files || [])];
    const accept = trackingDropTargetOk() || document.body.classList.contains('drop-hover');
    setDropOverlay(false);
    if (!accept) return;
    e.preventDefault();
    e.stopPropagation();
    if (!trackingDropTargetOk()) return;
    if (!files.length) return;
    const ok = files.filter(isImportableFile);
    const bad = files.filter(f => !isImportableFile(f));
    if (bad.length) {
      toast(`Kuai Tracking cannot read: ${bad.map(f => f.name).join(', ')}. Use .xlsx or .csv.`, true);
    }
    if (!ok.length) return;
    if (!state.edit) { toast('Turn on Edit mode in Settings to upload.', true); return; }
    const go = await showDropConfirm(ok);
    if (!go) { toast('Drop cancelled. Nothing was loaded.'); return; }
    await runUploadFiles(ok);
  };
  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('drop', onDrop);
  $('#dropCancel')?.addEventListener('click', () => {
    $('#dropDlg').hidden = true;
    dropDecide?.(false);
    dropDecide = null;
  });
  $('#dropOk')?.addEventListener('click', () => {
    $('#dropDlg').hidden = true;
    dropDecide?.(true);
    dropDecide = null;
  });
}
function refreshUpChangeCounts() {
  const rows = [...document.querySelectorAll('#upBody [data-uprow]')];
  const blocks = [...document.querySelectorAll('#upBody .up-upd-block')].filter(b => b.querySelector('[data-uprow]'));
  const keys = new Set();
  for (const row of rows) {
    const raw = row.querySelector('[data-upfield]')?.dataset.upkeys || '';
    raw.split(',').map(s => s.trim()).filter(Boolean).forEach(k => keys.add(k));
  }
  const nCh = rows.length;
  const nBlk = keys.size || blocks.length;
  const cEl = $('#upChCount'); if (cEl) cEl.textContent = String(nCh);
  const bEl = $('#upBlkCount'); if (bEl) bEl.textContent = String(nBlk);
  const headB = document.querySelector('#upBody .up-upd-head b');
  if (headB && cEl) {
    headB.childNodes.forEach(n => {
      if (n.nodeType === 3 && /change/.test(n.textContent)) n.textContent = ` change${nCh === 1 ? '' : 's'}`;
    });
  }
  if (!nCh) {
    const box = document.querySelector('#upBody .up-upd');
    if (box) box.remove();
    const mutedNote = document.querySelector('#upBody .up-muted-note');
    if (!mutedNote) {
      const p = document.createElement('p');
      p.className = 'up-sub up-muted-note';
      p.textContent = 'No field changes left to confirm (some may be hidden via “No mostrar nuevamente”).';
      $('#upBody')?.appendChild(p);
    }
  }
}
async function muteUploadChange(btn) {
  let members = [];
  try { members = JSON.parse(btn.dataset.muteMembers || '[]'); } catch { members = []; }
  if (!Array.isArray(members) || !members.length) {
    members = [{
      key: btn.dataset.muteKey || '',
      vesselCode: btn.dataset.muteVessel || '',
      containerNo: btn.dataset.muteCont || '',
      transport: btn.dataset.muteTransport || '',
    }];
  }
  const base = {
    field: btn.dataset.muteField || '',
    old: btn.dataset.muteOld || '',
    new: btn.dataset.muteNew || '',
    label: btn.dataset.muteLabel || '',
    kind: btn.dataset.muteKind || '',
  };
  btn.disabled = true;
  try {
    for (const m of members) {
      if (!m?.key) continue;
      await api('/api/upload-ignore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...base,
          key: m.key,
          vesselCode: m.vesselCode || '',
          containerNo: m.containerNo || '',
          transport: m.transport || '',
          old: m.old != null && m.old !== '' ? m.old : base.old,
          new: m.new != null && m.new !== '' ? m.new : base.new,
          kind: m.kind || base.kind,
          label: m.label || base.label,
        }),
        timeoutMs: 8000,
      });
    }
    const row = btn.closest('[data-uprow]');
    const block = btn.closest('.up-upd-block');
    row?.remove();
    if (block && !block.querySelector('[data-uprow]')) block.remove();
    refreshUpChangeCounts();
    toast(members.length > 1
      ? `Won’t show that change again on ${members.length} containers.`
      : 'Won’t show that change again on future uploads.');
  } catch (e) {
    btn.disabled = false;
    throw e;
  }
}
async function openIgnoredUploadDlg() {
  const r = await api('/api/upload-ignore');
  const items = r.items || [];
  $('#ignDlg').hidden = false;
  if (!items.length) {
    $('#ignBody').innerHTML = '<p class="dnote">No hidden upload changes yet. Use <b>No mostrar nuevamente</b> on a field diff when uploading a Despachos.</p>';
    return;
  }
  $('#ignBody').innerHTML = `<div class="up-ign-list">${items.map(it => `
    <div class="up-ign-row">
      <div class="up-ign-main">
        <div class="up-ign-code"><b>${esc(it.vesselCode || '—')}</b> · ${esc(it.containerNo || '—')} · ${esc(it.label || it.field || '')}</div>
        <div class="up-ign-vals"><span class="up-upd-old">${esc(it.old)}</span> <span class="up-upd-arrow">→</span> <span class="up-upd-new">${esc(it.new)}</span></div>
        <div class="dnote">${it.at ? esc(new Date(it.at).toLocaleString()) : ''}</div>
      </div>
      <button type="button" class="btn ghost" data-unignore="${it.id}">Show again</button>
    </div>`).join('')}</div>`;
}
async function unignoreUploadChange(id) {
  await api('/api/upload-ignore', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
    timeoutMs: 8000,
  });
  toast('That change will show again on the next upload if it still differs.');
  await openIgnoredUploadDlg();
}
/** Same vessel + same field + same old→new = one tick (e.g. one ETA for the whole ship). */
function uploadChangeGroups(updates) {
  const groups = [];
  const index = new Map();
  for (const u of updates || []) {
    const ship = String(u.vesselName || '').trim().toUpperCase();
    const transport = /^A/i.test(u.transport) ? 'A' : 'M';
    for (const ch of u.changes || []) {
      const shipKey = ship || `CODE:${String(u.vesselCode || '').trim().toUpperCase()}`;
      // ETA / ETD / week belong to the ship: same new date = one row, even if current dates differ.
      const shipDate = ch.field === 'eta' || ch.field === 'etd' || ch.field === 'week';
      const sig = shipDate
        ? [shipKey, transport, ch.field, ch.new].join('\u0001')
        : [shipKey, transport, ch.field, ch.kind, ch.old, ch.new].join('\u0001');
      let g = index.get(sig);
      if (!g) {
        g = {
          field: ch.field, label: ch.label, kind: ch.kind, old: ch.old, new: ch.new,
          vesselName: u.vesselName || '', transport: u.transport || '', members: [], olds: [],
        };
        index.set(sig, g);
        groups.push(g);
      }
      if (ch.old && !g.olds.includes(ch.old)) g.olds.push(ch.old);
      const key = ch.key || u.key;
      if (key && !g.members.some(m => m.key === key)) {
        g.members.push({
          key, vesselCode: u.vesselCode || '', containerNo: u.containerNo || '',
          transport: u.transport || '', vesselName: u.vesselName || '',
          old: ch.old, new: ch.new, kind: ch.kind, label: ch.label,
        });
      }
    }
  }
  return groups;
}
function uploadGroupHtml(g) {
  const multi = g.members.length > 1;
  const keys = g.members.map(m => m.key).join(',');
  const kindLab = g.kind === 'add' ? 'Add' : g.kind === 'etaUpdated' ? 'ETA Updated' : 'Replace';
  const air = /^A/i.test(g.transport) ? 'Air' : 'Sea';
  const codes = g.members.map(m => m.vesselCode).filter(Boolean);
  const shown = codes.slice(0, 14);
  const more = codes.length - shown.length;
  const head = multi
    ? `<div class="up-upd-code"><b>${esc(g.vesselName || '—')}</b> · ${air} · same change on <b>${g.members.length}</b> containers</div>
       <div class="dnote">One tick applies it to the whole vessel: ${shown.map(c => `<b>${esc(c)}</b>`).join(', ')}${more > 0 ? ` +${more} more` : ''}</div>`
    : `<div class="up-upd-code"><b>${esc(g.members[0]?.vesselCode || '—')}</b> · ${esc(g.members[0]?.containerNo || '—')} · ${air} · ${esc(g.vesselName || '')}</div>`;
  const oldText = (g.olds || []).length > 1 ? `${g.olds.length} different current values` : g.old;
  const members = JSON.stringify(g.members.map(m => ({
    key: m.key, vesselCode: m.vesselCode, containerNo: m.containerNo, transport: m.transport,
    old: m.old, new: m.new, kind: m.kind, label: m.label,
  })));
  return `<div class="up-upd-block" data-upblock="${esc(keys)}">
    ${head}
    <div class="up-upd-row ${esc(g.kind)}" data-uprow>
      <label class="up-upd-main">
        <input type="checkbox" checked data-upkeys="${esc(keys)}" data-upfield="${esc(g.field)}">
        <span class="up-upd-lab"><i class="up-kind">${kindLab}</i> ${esc(g.label)}</span>
        <span class="up-upd-old" title="Current">${esc(oldText)}</span>
        <span class="up-upd-arrow">→</span>
        <span class="up-upd-new" title="From file">${esc(g.new)}</span>
      </label>
      <button type="button" class="btn ghost up-mute"
        data-mute-members="${esc(members)}"
        data-mute-field="${esc(g.field)}"
        data-mute-old="${esc(oldText)}"
        data-mute-new="${esc(g.new)}"
        data-mute-label="${esc(g.label)}"
        data-mute-kind="${esc(g.kind)}"
        title="Hide this exact change on future uploads">No mostrar nuevamente</button>
    </div>
  </div>`;
}
function showUploadSummary(name, r) {
  const fileRows = Array.isArray(r.fileRows) && r.fileRows.length ? r.fileRows : null;
  let codes = r.newCodes || [];
  if (!codes.length && fileRows) {
    codes = fileRows.filter(x => x.status === 'new').map(x => ({
      code: x.code, id: x.id, transport: x.transport, vessel: x.vessel, species: '',
    }));
  }
  const nv = (r.newVessels || []).length;
  const updates = r.updates || [];
  const groups = uploadChangeGroups(updates);
  const nCont = new Set(groups.flatMap(g => g.members.map(m => m.key))).size;
  const nCh = groups.length;
  $('#upTitle').textContent = name;
  $('#upHead').textContent = nCh ? 'Check before loading · confirm updates' : 'Check before loading';
  const skippedN = typeof r.skipped === 'number' ? r.skipped : 0;
  const okBtn = $('#upOk');
  if (okBtn) okBtn.textContent = codes.length ? `Load ${codes.length} new shipment${codes.length === 1 ? '' : 's'}` : (nCh ? 'Load selected' : 'Load');
  const updateHtml = updates.length ? `
    <div class="up-upd">
      <div class="up-upd-head">
        <b><span id="upChCount">${nCh}</span> change${nCh === 1 ? '' : 's'}</b> on <span id="upBlkCount">${nCont}</span> existing container${nCont === 1 ? '' : 's'}
        <span class="up-upd-acts">
          <button type="button" class="btn ghost" data-upall="1">Select all</button>
          <button type="button" class="btn ghost" data-upall="0">Select none</button>
        </span>
      </div>
      <p class="up-sub">Tick what you want to apply. The same change on one vessel (for example one ETA for the whole ship) is a single row: one tick updates every container listed. <b class="up-add">Add</b> = cell was empty. <b class="up-rep">Replace</b> = old value → new value. <b class="up-eta">ETA Updated</b> = keeps the first ETA as Original and stores the file date as Updated (Status uses Updated). <b>No mostrar nuevamente</b> hides that exact change on future uploads (saved in Settings).</p>
      <div class="up-upd-list">${groups.map(uploadGroupHtml).join('')}</div>
    </div>` : '';
  $('#upBody').innerHTML = `
    <div class="up-nums">
      <div><b>${nv}</b><span>new vessel${nv === 1 ? '' : 's'}</span></div>
      <div><b>${codes.length}</b><span>new vessel code${codes.length === 1 ? '' : 's'}<br>(containers / bookings)</span></div>
      <div><b>${codes.filter(c => /^A/i.test(c.transport)).length} / ${codes.filter(c => !/^A/i.test(c.transport)).length}</b><span>new Air / new Sea</span></div>
      ${skippedN ? `<div class="muted"><b>${skippedN}</b><span>already in the list${nCh ? `<br><b class="up-ch">${nCh}</b> field change${nCh === 1 ? '' : 's'} to confirm` : '<br>no field changes on those'}${r.oldCodes ? ` (${r.oldCodes.air} Air / ${r.oldCodes.sea} Sea)` : ''}</span></div>` : ''}
    </div>
    ${r.inFile ? `<p class="up-sub">In this file: <b>${r.inFile.air}</b> Air and <b>${r.inFile.sea}</b> Sea.</p>` : ''}
    ${(r.dualAm || []).length ? `<p class="up-sub">ℹ Same Cod Nave as <b>Air and Sea</b> (kept separate): ${r.dualAm.map(c => `<b>${esc(c)}</b>`).join(', ')}. A and M with the same number are different cargos.</p>` : ''}
    ${(r.noId || []).length ? `<p class="up-sub err">⚠ ${r.noId.length} vessel code${r.noId.length > 1 ? 's have' : ' has'} no ${r.noId.some(x => /^A/i.test(x.transport)) ? 'booking' : 'container number'} in the file and ${r.noId.length > 1 ? 'were' : 'was'} identified by vessel code: ${r.noId.map(x => `<b>${esc(x.code)}</b> ${/^A/i.test(x.transport) ? 'Air' : 'Sea'} (${esc(x.vessel)})`).join(', ')}. Add the ${r.noId.some(x => /^A/i.test(x.transport)) ? 'booking' : 'number'} by hand when you have it.</p>` : ''}
    ${(r.missingCols || []).length ? `<p class="up-sub err">⚠ Column${r.missingCols.length > 1 ? 's' : ''} not found in this file: <b>${r.missingCols.map(esc).join('</b>, <b>')}</b>.</p>` : ''}
    ${r.askPackType ? `<div class="up-sub err" id="upAskPack">
      <b>Packing Type missing</b> in this Despacho / Packing List.<br>
      What Packing Type should we use for these cargos?
      <input id="upPackType" class="cf-search" type="text" value="CARTÓN MALETA 5 KG" placeholder="e.g. CARTÓN MALETA 5 KG" aria-label="Default Packing Type" style="display:block;width:min(360px,100%);margin-top:8px">
    </div>` : ''}
    ${nv ? `<p class="up-sub">New vessels: ${r.newVessels.map(esc).join(', ')}</p>` : ''}
    ${(() => {
      const bySp = new Map();
      for (const c of codes) {
        const sp = String(c.species || '').trim() || '—';
        bySp.set(sp, (bySp.get(sp) || 0) + 1);
      }
      if (!bySp.size) return '';
      const bits = [...bySp.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([sp, n]) => `<b>${esc(sp)}</b> × ${n}`);
      return `<p class="up-sub">Species in new cargos: ${bits.join(' · ')}</p>`;
    })()}
    ${codes.length ? `<div class="up-list">${codes.map(c => `<div><span>${esc(c.code)}</span><span>${esc(c.id)}</span><span>${c.transport === 'A' ? 'Air' : 'Sea'}</span><span>${esc(c.species || '—')}</span><span>${esc(c.vessel)}</span></div>`).join('')}</div>` : ''}
    ${updateHtml}
    ${r.daily ? `<p class="up-sub">${r.daily} Daily Sales rows added.</p>` : ''}
    ${codes.length ? `<p class="up-sub">Not in Tracking yet. Press <b>Load ${codes.length} new shipment${codes.length === 1 ? '' : 's'}</b> to add ${codes.length === 1 ? 'it' : 'them'}.</p>` : ''}
    ${!codes.length && !r.daily && !nCh && r.emptyParse ? `<p class="up-sub err">This packing list was recognized (${esc((r.sheets || []).join(', ') || 'sheet')}) but no cargo could be identified. Need a Shipment / Cod Nave, AWB / Booking, or container number with boxes.</p>` : ''}
    ${!codes.length && !r.daily && !nCh && Array.isArray(fileRows) && fileRows.length ? `<p class="up-sub">Nothing new in this file: every vessel code was already in the list and no fields differ.${fileRows.some(x => x.status === 'existing') ? ` Matched: ${fileRows.filter(x => x.status === 'existing').map(x => `<b>${esc(x.code || '—')}</b> ${esc(x.id || '')} → ${esc(x.existingCode || '')} ${esc(x.existingId || '')}`).join(', ')}.` : ''}</p>` : ''}
    ${!codes.length && !r.daily && !nCh && !r.emptyParse && !fileRows ? '<p class="up-sub err">This page did not get the file from Kuai. Close the tab and open <b>http://127.0.0.2:3100/</b> (Start Kuai Tracking). Do not use localhost while Cursor is open.</p>' : ''}`;
  $('#upDlg').hidden = false;
}

async function load() {
  let s, offline = false;
  if (REMOTE) { ({ s, offline } = await loadRemote()); }
  else try {
    // V229/V230 · retry while server starts; /api/state is large (~4MB) and can take >12s when busy
    s = await api('/api/state', { timeoutMs: 45000, retries: 2 });
    if (s.viewOnly) { try { localStorage.setItem('kt-cache', JSON.stringify(s)); } catch { } }
  } catch (e) {
    let cached = null; try { cached = JSON.parse(localStorage.getItem('kt-cache')); } catch { }
    if (!cached) throw e;
    s = cached; offline = true;
  }
  state.viewOnly = !!s.viewOnly;
  if (state.viewOnly) {
    document.body.classList.add('viewer');
    if (matchMedia('(pointer: coarse)').matches || innerWidth < 900) phoneMode();
    state.edit = false; document.body.classList.remove('locked');
    const b = $('#viewBadge'); b.hidden = false; b.classList.toggle('off', offline);
    const t = s.at ? new Date(s.at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const edMsg = s.editorMessage || s.editor?.message || (s.editor?.place === 'Windows' ? 'Web open on Windows' : s.editor?.place === 'Mac' ? 'Web is being used by Mac' : '');
    b.textContent = offline
      ? `OFFLINE · data from ${t}`
      : (edMsg ? `VIEW ONLY · ${edMsg}` : `VIEW ONLY · updated ${t}`);
    if (edMsg) b.classList.add('editor-elsewhere');
  } else if (s.editorMessage || s.editor?.message) {
    updateEditorBadge(s.editor || { message: s.editorMessage, place: s.editorPlace });
  }
  state.containers = s.containers; state.history = s.history || []; state.weather = s.weather || state.weather; state.daily = (s.daily || []).map(d => d.status ? { ...d, status: dailyStatus(d.status) } : d); state.lastSave = s.lastSave; state.lastLoad = s.lastLoad || '';
  invalidateSalesCaches();
  // Keep Daily Sales Vessel Name (and blank client/market/species) aligned with Tracking
  for (const d of state.daily) {
    const c = byVessel(d.vesselCode, d.transport);
    if (!c) continue;
    d.vesselName = c.vesselName || d.vesselName || '';
    if (!String(d.client || '').trim()) d.client = c.client || '';
    if (!String(d.market || '').trim()) d.market = c.salesCity || '';
    if (!String(d.species || '').trim()) d.species = c.species || '';
    if (!String(d.transport || '').trim()) d.transport = c.transport || '';
  }
  // Phone snapshot carries QC YES/NO (Drive is only scanned on the PC at publish time)
  if (s.qc && typeof s.qc === 'object') {
    state.qc.map = s.qc.map || {};
    state.qc.scannedAt = s.qc.scannedAt || 0;
  }
  // Phone / view link: Daily Market Prices from the published snapshot (no Drive on the phone)
  if (s.marketPrices && typeof s.marketPrices === 'object' && Array.isArray(s.marketPrices.rows)) {
    state.mkt.data = s.marketPrices;
    try { localStorage.setItem('kt-mkt', JSON.stringify(s.marketPrices)); } catch { }
  }
  if (Array.isArray(s.marketNotes)) {
    state.mkt.notes = s.marketNotes;
    state.mkt._snapNotes = s.marketNotes;
    state.mkt.notesLoaded = true;
  }
  showLastSave();
  applySeasonChrome();
  // Paint Tracking immediately; QC YES/NO refreshes in the background (do not block open)
  renderContainers(); if (!$('#tab-daily').hidden) renderDaily();
  loadQcReports().then(() => {
    renderContainers(); if (!$('#tab-daily').hidden) renderDaily();
  }).catch(() => { });
  // Editor: persist Vessel Name into Daily rows so CSV / next load stay in sync
  if (!state.viewOnly && !REMOTE && !isHistSeason()) {
    syncDailyVesselNames().catch(() => { });
    reconcileDailyPrices().then(() => { if (!$('#tab-daily').hidden) renderDaily(); }).catch(() => { });
  }
}

/** Persist Tracking Vessel Name onto Daily Sales rows that are missing or outdated. */
async function syncDailyVesselNames() {
  if (state.viewOnly || !editorLive) return;
  for (const d of state.daily) {
    const c = byVessel(d.vesselCode, d.transport);
    if (!c) continue;
    const want = c.vesselName || '';
    if (String(d.vesselName || '') === want) continue;
    try {
      Object.assign(d, await api('/api/daily/' + d.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vesselName: want }) }));
    } catch { }
  }
  if (!$('#tab-daily').hidden) renderDaily();
}

function rememberLoginWeekTracy(pw) {
  if (!pw) return;
  try { localStorage.setItem(LOGIN_WEEK_KEY_TRACY, JSON.stringify({ at: Date.now(), p: packLoginPw(pw) })); } catch { }
}
function recalledLoginWeekTracy() {
  try {
    const j = JSON.parse(localStorage.getItem(LOGIN_WEEK_KEY_TRACY) || 'null');
    const at = Number(j?.at);
    if (!j || !at || Date.now() < at || Date.now() - at >= LOGIN_WEEK_MS) return '';
    return unpackLoginPw(j.p);
  } catch { return ''; }
}
function forgetLoginWeekTracy() {
  try { localStorage.removeItem(LOGIN_WEEK_KEY_TRACY); } catch { }
}
function askTracyLogin(msg) {
  return new Promise(resolve => {
    lockGateViewport();
    const err = $('#gateErr');
    if (err) { err.hidden = !msg; err.textContent = msg || ''; }
    const gate = $('#gate');
    if (gate) gate.hidden = false;
    const user = $('#gateUser');
    const pw = $('#gatePw');
    const go = $('#gateGo');
    if (user && !user.value) user.value = TRACY_USER;
    if (pw) { pw.value = ''; pw.type = 'password'; }
    if (go) { go.disabled = false; go.textContent = 'Open Pallet Finder'; }
    $('#gateForm').onsubmit = e => {
      e.preventDefault();
      const u = String($('#gateUser')?.value || '').trim();
      const v = $('#gatePw')?.value;
      if (u.toLowerCase() !== TRACY_USER.toLowerCase()) {
        if (err) { err.hidden = false; err.textContent = 'User must be Tracy.'; }
        return;
      }
      if (!v) {
        if (err) { err.hidden = false; err.textContent = 'Type the password.'; }
        return;
      }
      resolve({ user: TRACY_USER, password: v });
    };
    setTimeout(() => (pw || user)?.focus(), 50);
  });
}
function showTracyWeek() {
  const el = $('#weekNo');
  if (!el) return;
  el.textContent = `第${isoWeek(todayISO()).w}周`;
}
async function loadTracy() {
  let enc, offline = false;
  try {
    const r = await fetch('data/snapshot-tracy.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    enc = await r.json();
    try { localStorage.setItem('kt-enc-tracy', JSON.stringify(enc)); } catch { }
  } catch (e) {
    try { enc = JSON.parse(localStorage.getItem('kt-enc-tracy')); } catch { }
    if (!enc) throw new Error('Could not load Tracy data. Publish from the PC first, or check internet / VPN.');
    offline = true;
  }
  const remembered = recalledLoginWeekTracy();
  if (remembered) {
    try {
      const s = await decryptSnapshot(enc, remembered);
      state.containers = s.containers || [];
      state.viewOnly = true;
      return { offline };
    } catch { forgetLoginWeekTracy(); }
  }
  let msg = null;
  for (;;) {
    const cred = await askTracyLogin(msg);
    try {
      const s = await decryptSnapshot(enc, cred.password);
      rememberLoginWeekTracy(cred.password);
      state.containers = s.containers || [];
      state.viewOnly = true;
      return { offline };
    } catch { msg = 'Wrong password. Try again.'; }
  }
}

if (!TRACY) {
  bind();
  setEdit(state.edit);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
  const showBootGate = (label, errText) => {
    const gate = $('#gate');
    if (!gate) return;
    lockGateViewport();
    pickGateScene();
    gate.hidden = false;
    const text = $('#gateText');
    if (text) text.textContent = EDITOR_GATE_TEXT || 'Enter the password to view the containers.';
    const err = $('#gateErr');
    if (err) { err.hidden = !errText; err.textContent = errText || ''; }
    const go = $('#gateGo');
    if (go) {
      go.onclick = null;
      go.disabled = !!(label && !errText);
      go.textContent = errText ? 'Retry' : (label || 'Unlock Tracking');
      if (errText) {
        go.onclick = e => { e.preventDefault(); location.reload(); };
      }
    }
    const pw = $('#gatePw');
    // Keep the password box typeable. Disabling it left the form stuck on Opening.
    if (pw) pw.disabled = false;
  };
  (async () => {
    // V232 · show Opening briefly; never leave password locked forever on a hung claim
    showBootGate('Opening…');
    if (!REMOTE) await unlockEditor();
    showBootGate('Loading data…');
    await load();
    if (!Array.isArray(state.containers) || !state.containers.length) {
      throw new Error('No container data loaded. Click Retry or open Start Kuai Tracking.');
    }
    const pw = $('#gatePw'); if (pw) pw.disabled = false;
    $('#gate').hidden = true;
    unlockGateViewport();
    if (state.viewOnly && !REMOTE) startEditorWatch();
  })().catch(e => {
    const msg = String(e && e.message || e);
    const nice = REMOTE ? msg
      : (msg.includes('Start Kuai Tracking') || msg.includes('Retry') ? msg
        : 'Could not load Kuai Tracking. ' + msg);
    showBootGate('Retry', nice);
    toast(nice, true);
  });
  // refresh "arriving soon" and the last-save label (scheduled saves happen on the server)
  setInterval(() => { if (state.viewOnly && !document.querySelector('td.editing')) load().catch(() => { }); }, REMOTE ? 5 * 60000 : 60000);
  setInterval(async () => { if (state.viewOnly || !editorLive) return; try { const s = await api('/api/state'); if (s.lastSave?.at !== state.lastSave?.at) { state.lastSave = s.lastSave; showLastSave(); } } catch { } }, 60000);
  setInterval(() => { if (!document.querySelector('td.editing')) renderContainers(); }, 10 * 60000);
} else {
  document.body.classList.add('tracy', 'viewer');
  $('#gateEye')?.addEventListener('click', () => {
    const pw = $('#gatePw'); const eye = $('#gateEye'); if (!pw || !eye) return;
    const show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    eye.classList.toggle('on', show);
    eye.title = show ? 'Hide password' : 'Show password';
    eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
  (async () => {
    showTracyWeek();
    setInterval(showTracyWeek, 3600000);
    await loadTracy();
    $('#gate').hidden = true;
    document.documentElement.style.touchAction = '';
    startTicker();
    renderPallets();
    setTimeout(() => $('#pfInput')?.focus(), 80);
  })().catch(e => {
    toast(e.message || String(e), true);
  });
  // Refresh Tracy pallet data quietly (no login gate if the week login is still valid)
  setInterval(() => {
    fetch('data/snapshot-tracy.json?t=' + Date.now(), { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(async enc => {
        if (!enc) return;
        const pw = recalledLoginWeekTracy();
        if (!pw) return;
        try {
          const s = await decryptSnapshot(enc, pw);
          state.containers = s.containers || [];
          try { localStorage.setItem('kt-enc-tracy', JSON.stringify(enc)); } catch { }
          renderPallets();
        } catch { }
      }).catch(() => { });
  }, 5 * 60000);
}

// ---------- Excel-style keys: arrows move between cells, Ctrl+C / Ctrl+V copy and paste ----------
// Paste only between cells of the same kind: date -> date, text -> text (numbers into number cells).
state.sel = null;          // { t: 'c' | 'd', id, k }
state.clip = null;         // { value, kind }
const tableOf = t => t === 'c' ? '#ctable' : '#dtable';
const rowSel = t => t === 'c' ? 'tbody tr.c' : 'tbody tr[data-id]';
const rowIdOf = (t, tr) => t === 'c' ? tr.dataset.key : tr.dataset.id;
function markSel() {
  document.querySelectorAll('td.selcell').forEach(x => x.classList.remove('selcell'));
  const s = state.sel; if (!s) return;
  const tr = document.querySelector(`${tableOf(s.t)} ${s.t === 'c' ? `tr.c[data-key="${CSS.escape(s.id)}"]` : `tr[data-id="${CSS.escape(String(s.id))}"]`}`);
  tr?.querySelector(`td[data-k="${CSS.escape(s.k)}"]`)?.classList.add('selcell');
}
function selectCell(td) {
  const tr = td.closest('tr'); const t = td.closest('#ctable') ? 'c' : td.closest('#dtable') ? 'd' : null;
  if (!t || !td.dataset.k) return;
  state.sel = { t, id: rowIdOf(t, tr), k: td.dataset.k };
  markSel();
}
const colDef = (t, k) => (t === 'c' ? CCOLS : DCOLS).find(c => c.k === k);
const kindOf = (t, k) => colDef(t, k)?.date ? 'date' : colDef(t, k)?.n ? 'number' : 'text';
const recOf = s => s.t === 'c' ? state.containers.find(c => c.key === s.id) : state.daily.find(d => String(d.id) === String(s.id));
function cellValue(s) {
  const rec = recOf(s); if (!rec) return '';
  if (s.t === 'c' && s.k === 'pct') return pctSold(rec);
  if (s.t === 'c' && s.k === 'qc') { const f = qcFlags(rec); return `${f.report ? 'YES' : 'NO'} ${f.thermo ? 'YES' : 'NO'}`; }
  if (s.t === 'c' && s.k === 'etaDiff') return etaDiffText(rec);
  if (s.t === 'c' && s.k === 'eta') return etaEffectiveOf(rec);
  if (s.t === 'c' && s.k === 'status') return rec.status || stateOf(rec).auto;
  return rec[s.k] ?? '';
}
// read a pasted text as a date (dd-mm-yyyy, dd/mm/yyyy or yyyy-mm-dd)
function asISO(v) {
  const t = String(v || '').trim();
  if (isISO(t)) return t;
  const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}
async function pasteInto(s, clip) {
  if (!state.edit) { toast('Turn on Edit mode in Settings to paste.', true); return; }
  if (s.t === 'd') { toast('Daily Sales comes from Tracking and cannot be edited.', true); return; }
  const td = document.querySelector(`${tableOf(s.t)} td.selcell`);
  const rec = recOf(s);
  if (!td || !rec || !td.classList.contains('ed')) { toast('This cell cannot be edited.', true); return; }
  if (s.t === 'c' && s.k === 'openingPrices') { toast('Opening Prices are entered in their own box (click the cell).', true); return; }
  if (s.t === 'c' && s.k === 'pct') { toast('Pallets sold per day are entered in their own box (click the cell).', true); return; }
  if (s.t === 'c' && s.k === 'qc') { toast('QC Report is view-only. Click YES to download PDFs.', true); return; }
  if (s.t === 'c' && s.k === 'qcReportRequested') {
    const raw = String(clip.value ?? '').trim();
    const v = /^sent$/i.test(raw) ? 'Sent' : /^y(es)?$/i.test(raw) ? 'Yes' : /^n(o)?$/i.test(raw) ? 'No' : '';
    if (!v) { toast('QC Report Requested/Sent accepts Yes, Sent or No.', true); return; }
    if (await patchContainer(rec, { qcReportRequested: v })) { renderContainers(); toast('Pasted.'); }
    return;
  }
  if (s.t === 'c' && s.k === 'eta') {
    toast('Open the ETA cell to edit ETA Updated (Original stays fixed).', true);
    return;
  }
  if (s.t === 'c' && s.k === 'ata') {
    const iso = asISO(String(clip.value ?? ''));
    if (!iso) { toast('ATA needs a date (dd-mm-yyyy).', true); return; }
    const scope = await saveAta(rec, iso);
    if (scope) renderContainers();
    if (scope === 'one') toast('Pasted.');
    return;
  }
  const want = kindOf(s.t, s.k);
  if (want !== clip.kind && !(want === 'text' && clip.kind === 'number')) {
    toast(`Cannot paste: you copied a ${clip.kind} and this cell is a ${want} cell.`, true); return;
  }
  let v = String(clip.value ?? '');
  if (want === 'number' && !/^-?\d+([.,]\d+)?$/.test(v.trim())) { toast('Cannot paste: this cell needs a number.', true); return; }
  if (s.t === 'c') {
    if (s.k === 'status') v = enStatus(v); else if (s.k === 'salesCity' || s.k === 'client') v = v.toUpperCase();
    if (await patchContainer(rec, { [s.k]: v })) { renderContainers(); toast('Pasted.'); }
  } else {
    if (s.k === 'netWeight') v = kgUI(v); else if (s.k !== 'date') v = s.k === 'status' ? enStatus(v) : v.toUpperCase();
    try {
      Object.assign(rec, await api('/api/daily/' + rec.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [s.k]: v }) }));
      if (s.k === 'price') queueAutoSave();
      renderDaily(); toast('Pasted.');
    }
    catch (e) { toast('Could not paste: ' + e.message, true); }
  }
}
document.addEventListener('click', e => { const td = e.target.closest('#ctable td[data-k], #dtable td[data-k]'); if (td) selectCell(td); }, true);
document.addEventListener('dblclick', async e => {
  const td = e.target.closest('#ctable td[data-k]');
  if (!td || td.querySelector('input, textarea, select')) return;
  const txt = (td.innerText || '').trim();
  if (!txt) return;
  const ok = await copyText(txt);
  toast(ok ? `Copied: ${txt.length > 40 ? txt.slice(0, 40) + '…' : txt}` : 'Could not copy.');
});
// V212 · Tracking: hold a cell 0.9s → copy its text (mouse or finger)
(() => {
  const HOLD_MS = 900;
  let timer = null, start = null, tdHold = null;
  const cancel = () => { clearTimeout(timer); timer = null; start = null; tdHold = null; };
  const canHold = td => td && !td.classList.contains('editing') && !td.querySelector('input, textarea, select');
  document.addEventListener('pointerdown', e => {
    if (e.button != null && e.button !== 0) return;
    if (e.target.closest('button, a, input, textarea, select')) return;
    const td = e.target.closest('#ctable td[data-k]');
    if (!canHold(td)) return;
    start = { x: e.clientX, y: e.clientY };
    tdHold = td;
    timer = setTimeout(async () => {
      const el = tdHold;
      cancel();
      if (!el || !el.isConnected) return;
      const txt = (el.innerText || '').trim();
      if (!txt) return;
      const ok = await copyText(txt);
      if (!ok) { toast('Could not copy.', true); return; }
      state.clipText = txt;
      el.classList.add('copied');
      setTimeout(() => el.classList.remove('copied'), 700);
      toast(`Copied: ${txt.length > 40 ? txt.slice(0, 40) + '…' : txt}`);
      // Block the click that follows a long-press so the row does not open / edit
      const suppress = ev => {
        if (el.contains(ev.target) || ev.target.closest('#ctable td[data-k]') === el) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        document.removeEventListener('click', suppress, true);
        clearTimeout(kill);
      };
      const kill = setTimeout(() => document.removeEventListener('click', suppress, true), 450);
      document.addEventListener('click', suppress, true);
    }, HOLD_MS);
  }, { passive: true });
  document.addEventListener('pointermove', e => {
    if (!timer || !start) return;
    if (Math.abs(e.clientX - start.x) > 10 || Math.abs(e.clientY - start.y) > 10) cancel();
  }, { passive: true });
  document.addEventListener('pointerup', cancel);
  document.addEventListener('pointercancel', cancel);
})();
document.addEventListener('keydown', async e => {
  const s = state.sel; if (!s) return;
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;          // typing in a cell or a box
  if (document.querySelector('.fpop, .opbox') || [...document.querySelectorAll('.dlg-wrap')].some(d => !d.hidden)) return;
  const table = document.querySelector(tableOf(s.t));
  if (!table || table.closest('[hidden]')) return;
  const td = table.querySelector('td.selcell'); if (!td) return;
  const key = e.key;
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) {
    e.preventDefault();
    const rows = [...table.querySelectorAll(rowSel(s.t))];
    const tr = td.closest('tr'); let ri = rows.indexOf(tr);
    const cells = [...tr.querySelectorAll('td[data-k]')]; let ci = cells.indexOf(td);
    if (key === 'ArrowUp') ri = Math.max(0, ri - 1);
    if (key === 'ArrowDown') ri = Math.min(rows.length - 1, ri + 1);
    if (key === 'ArrowLeft') ci = Math.max(0, ci - 1);
    if (key === 'ArrowRight') ci = Math.min(cells.length - 1, ci + 1);
    const k = (rows[ri] === tr ? cells[ci] : [...rows[ri].querySelectorAll('td[data-k]')][ci])?.dataset.k || s.k;
    state.sel = { t: s.t, id: rowIdOf(s.t, rows[ri]), k };
    markSel();
    table.querySelector('td.selcell')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return;
  }
  if ((key === 'Enter' || key === 'F2') && s.t === 'c' && s.k === 'qc') {
    e.preventDefault();
    const rec = recOf(s);
    if (rec && qcHas(rec)) showQc(td, rec);
    return;
  }
  if ((key === 'Enter' || key === 'F2') && td.classList.contains('ed') && state.edit) {
    e.preventDefault();
    if (s.t === 'c') startEdit(td, recOf(s));
    // Daily Sales is read-only (comes from Tracking)
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'c') {
    e.preventDefault();
    const value = cellValue(s);
    state.clip = { value, kind: kindOf(s.t, s.k) };
    try { await navigator.clipboard.writeText(colDef(s.t, s.k)?.date ? fmt(value) : String(value)); } catch { }
    toast(`Copied: ${colDef(s.t, s.k)?.date ? fmt(value) : value || '(empty)'}`);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'v') {
    e.preventDefault();
    let clip = state.clip;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      const mine = clip && (clip.kind === 'date' ? fmt(clip.value) : String(clip.value)) === text;
      if (text && !mine) clip = asISO(text) ? { value: asISO(text), kind: 'date' } : /^-?\d+([.,]\d+)?$/.test(text) ? { value: text, kind: 'number' } : { value: text, kind: 'text' };
    } catch { }
    if (!clip) { toast('Nothing copied yet. Select a cell and press Ctrl+C.', true); return; }
    await pasteInto(s, clip);
  }
});
// keep the selected cell highlighted after the tables are redrawn
{ const _rc = renderContainers, _rd = renderDaily;
  renderContainers = function (...a) { const r = _rc.apply(this, a); markSel(); return r; };
  renderDaily = function (...a) { const r = _rd.apply(this, a); markSel(); return r; }; }

// ---------- floating boxes: drag them by the title or an edge; switching tab closes them without saving ----------
function closeBoxes() {
  document.body.classList.remove('rep-open');
  document.querySelectorAll('.opbox').forEach(b => b.remove());
  document.querySelectorAll('td.editing').forEach(td => td.classList.remove('editing'));
  closeFilter();
  document.querySelectorAll('.dlg-wrap').forEach(d => { if (d.id !== 'upDlg') d.hidden = true; });
  unpinTip();
}
function centerOpbox(el) {
  if (!el) return;
  el.style.position = 'fixed';
  el.style.left = '50%';
  el.style.top = '50%';
  el.style.right = 'auto';
  el.style.bottom = 'auto';
  el.style.margin = '0';
  el.style.transform = 'translate(-50%, -50%)';
}
document.addEventListener('mousedown', e => {
  const box = e.target.closest('.opbox, .fpop, .dlg');
  if (!box || e.button !== 0) return;
  if (box.classList.contains('repsamp') && box.classList.contains('full')) return; // V154 · fullscreen samples stay pinned
  const rc = box.getBoundingClientRect(), edge = 10;
  // Leave bottom-right corner free so CSS resize: both works on note boxes
  if (box.classList.contains('resizable') && rc.right - e.clientX < 22 && rc.bottom - e.clientY < 22) return;
  if (e.target.closest('textarea, input, select, button, .note-ta')) return;
  const onEdge = e.clientX - rc.left < edge || rc.right - e.clientX < edge || e.clientY - rc.top < edge || rc.bottom - e.clientY < edge;
  const onHead = !!e.target.closest('.op-head, .fp-head, .dlg-title, .op-date > :not(select)') && !e.target.closest('input, select, button, textarea');
  if (!onEdge && !onHead) return;
  e.preventDefault();
  if (getComputedStyle(box).position !== 'fixed') { box.style.position = 'fixed'; box.style.margin = '0'; }
  const dx = e.clientX - rc.left, dy = e.clientY - rc.top;
  box.style.left = rc.left + 'px'; box.style.top = rc.top + 'px'; box.style.transform = 'none';
  box.classList.add('dragging');
  const move = ev => {
    box.style.left = Math.min(innerWidth - 40, Math.max(-rc.width + 60, ev.clientX - dx)) + 'px';
    box.style.top = Math.min(innerHeight - 30, Math.max(0, ev.clientY - dy)) + 'px';
  };
  const up = () => { box.classList.remove('dragging'); document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
});


// =====================================================================================
// Side panels: Cherry Program · Load Allocation · Comparison (Total Sales)
// =====================================================================================
// Fruit Color clients and how many containers each one gets this season
const PROGRAM = [
  { name: 'SHUNFA', target: 15, alias: ['SHUNFA', 'SHUN FA'] },
  { name: 'YUEHAO', target: 25, alias: ['YUEHAO', 'YUE HAO'] },
  { name: 'ZHONGXIN', target: 15, alias: ['ZHONGXIN', 'ZHONGXING', 'ZHONG XIN', 'ZHONG XING', 'ZHXING'] },
  { name: 'PENGSHENG', target: 15, alias: ['PENGSHENG', 'PENG SHENG'] },
  { name: 'BALONGZHOU', target: 10, alias: ['BALONGZHOU', 'BA LONG ZHOU'] },
  { name: 'ZHIZUNBAO', target: 7, alias: ['ZHIZUNBAO', 'ZHI ZUN BAO'] },
  // V145 · JD planned 1 FCL/week W51–W52 (2026) + W1–W3 (2027); gray = idea only, Program FCL counts only LOF - JD
  { name: 'JD', target: 5, alias: ['JD'] },
];
/** Planned maritime FCLs shown gray in Cherries until a real LOF/FC - CLIENT sea container covers that ETA week. */
const CHERRY_PLANNED_FCL = [
  { client: 'JD', week: 51, year: 2026 },
  { client: 'JD', week: 52, year: 2026 },
  { client: 'JD', week: 1, year: 2027 },
  { client: 'JD', week: 2, year: 2027 },
  { client: 'JD', week: 3, year: 2027 },
];
const cherryPlanKey = s => `${s.year}-${String(s.week).padStart(2, '0')}`;
// "FRUIT COLOR - SHUNFA" or "LOF-SHUNFA" -> "SHUNFA"; plain "FRUIT COLOR" -> ''
const fcSub = client => U(client).replace(/^(?:FRUIT\s*COLOU?R|LOF\b)\s*-?\s*/, '').trim();
const programClientOf = c => { const sub = fcSub(c.client); if (!sub) return null; return PROGRAM.find(p => p.alias.some(a => sub === a || sub.startsWith(a))) || null; };
// Week number (Monday start). Week 1 = the week that contains 1 January of that year.
// ISO 8601 would call 28-Dec-2026 … 3-Jan-2027 week 53 of 2026 (1 Jan 2026 was Thursday,
// so 2026 has 53 ISO weeks). Gesex / Kuai show that week as 第1周 of 2027; 4-Jan is week 2.
function isoWeek(iso) {
  const d = new Date(iso + 'T12:00');
  if (isNaN(d)) return { y: 0, w: 0 };
  const day = (d.getDay() + 6) % 7;
  const monday = new Date(d);
  monday.setDate(d.getDate() - day);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  let y, w1;
  if (sunday.getFullYear() > monday.getFullYear()) {
    y = sunday.getFullYear();
    w1 = monday;
  } else {
    y = monday.getFullYear();
    const jan1 = new Date(y, 0, 1);
    w1 = new Date(jan1);
    w1.setDate(jan1.getDate() - ((jan1.getDay() + 6) % 7));
  }
  const w = 1 + Math.round((monday - w1) / 86400000 / 7);
  return { y, w };
}

let qltyRows = [];
let qltyFirmRows = [];
const qltyExporter = new Set(['GESEX']);
let qltyFrom = '';
let qltyTo = '';
let qltyOpen = '';
let qltyGroup = 'variety';
let qltyLineOpen = '';
let qltyRollup = 'avg';
let qltyCompareBy = '';
const QLTY_SPLIT_DIMS = ['grower', 'packing', 'variety', 'size', 'label'];
const qltyPick = {};
const qltyDefectOn = new Set();
const qltyParamOn = new Set();

const QLTY_DIMS = [
  { k: 'shipment', t: 'Shipment' },
  { k: 'city', t: 'City' },
  { k: 'receiver', t: 'Receiver' },
  { k: 'transport', t: 'Transport' },
  { k: 'grower', t: 'Grower' },
  { k: 'packing', t: 'Packing' },
  { k: 'variety', t: 'Variety' },
  { k: 'size', t: 'Size' },
  { k: 'label', t: 'Label' },
];
const QLTY_DEFECTS = [
  ['bajoCalibre', 'Undersize'],
  ['bruises', 'Bruises'],
  ['cracking', 'Cracking'],
  ['decay', 'Decay'],
  ['insect', 'Insect damage'],
  ['machucon', 'Crush'],
  ['mechanical', 'Mechanical damage'],
  ['mold', 'Mold'],
  ['noStems', 'No Stems'],
  ['pitting', 'Pitting'],
  ['sensitive', 'Sensitive'],
  ['soft', 'Soft'],
  ['stemless', 'Stemless'],
  ['sunburn', 'Sunburn'],
  ['wounds', 'Wounds'],
];
const QLTY_PARAMS = [
  ['color', 'Color'],
  ['brix', 'Brix'],
  ['durofel', 'Durofel'],
];
const QLTY_FIRM = [
  ['extreme', 'Extremely Firm >75'],
  ['firm', 'Firm >70–75'],
  ['sensitive', 'Sensitive >65–70'],
  ['soft', 'Soft ≤65'],
];

const QLTY_GROUPS = [
  { k: 'variety', t: 'Variety' },
  { k: 'grower', t: 'Grower' },
  { k: 'packing', t: 'Packing' },
  { k: 'label', t: 'Label' },
  { k: 'defect', t: 'Defects' },
  { k: 'param', t: 'Parameters' },
];

function qltyTransportLabel(t) {
  return t === 'A' ? 'Air' : t === 'M' ? 'Sea' : (t || '');
}
function qltyFold(s) {
  return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
function qltyDefectPct(r, k) {
  const d = r.defects || {};
  if (k === 'soft') return (Number(d.soft) || 0) + (Number(d.blando) || 0);
  return Number(d[k]) || 0;
}
function qltyFirmShares(list) {
  const weights = { extreme: 0, firm: 0, sensitive: 0, soft: 0 };
  let w = 0;
  for (const r of list) {
    if (r.durofel == null || r.durofel === '') continue;
    const d = Number(r.durofel);
    if (!Number.isFinite(d)) continue;
    const wt = qltyWeight(r);
    w += wt;
    if (d > 75) weights.extreme += wt;
    else if (d > 70) weights.firm += wt;
    else if (d > 65) weights.sensitive += wt;
    else weights.soft += wt;
  }
  return {
    w,
    pct: k => (w ? weights[k] / w * 100 : 0),
    avg: qltyWavg(list, r => r.durofel == null || !Number.isFinite(Number(r.durofel)) ? null : Number(r.durofel)),
  };
}
function qltyDisplay(raws) {
  const counts = new Map();
  for (const r of raws) {
    const t = String(r || '').trim();
    if (!t) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const items = [...counts.entries()];
  if (!items.length) return '—';
  const mixed = items.filter(([t]) => /[a-z]/.test(t) && /[A-Z]/.test(t));
  const pool = mixed.length ? mixed : items;
  pool.sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  return pool[0][0];
}
function qltyStoreKey(dim, raw) {
  if (!raw) return '';
  if (dim === 'shipment' || dim === 'grower' || dim === 'transport') return raw;
  return qltyFold(raw);
}
function qltyOpt(row, k) {
  if (k === 'shipment') return row.shipment || '';
  if (k === 'city') return row.city || '';
  if (k === 'receiver') return row.receiver || '';
  if (k === 'transport') return row.transport || '';
  if (k === 'grower') return row.growerCode || '';
  if (k === 'packing') return row.packing || '';
  if (k === 'variety') return row.variety || '';
  if (k === 'size') return row.size || '';
  if (k === 'label') return row.label || '';
  return '';
}
function qltyOptLabel(k, value, rows) {
  if (!value) return '—';
  if (k === 'transport') return qltyTransportLabel(value);
  if (k === 'shipment') {
    const name = rows.find(r => r.shipment === value && r.vesselName)?.vesselName || '';
    return name ? `${value} · ${name}` : value;
  }
  if (k === 'grower') {
    const name = rows.find(r => r.growerCode === value && r.growerName)?.growerName || '';
    return name ? `${value} · ${name}` : value;
  }
  return value;
}
function fmtPct(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const x = Number(n);
  const tenth = Math.round(x * 10) / 10;
  if (x > 0 && tenth === 0) {
    const hundredth = Math.round(x * 100) / 100;
    return (hundredth === 0 ? '<0.01' : hundredth.toFixed(2)) + '%';
  }
  return (Number.isInteger(tenth) ? String(tenth) : tenth.toFixed(1)) + '%';
}
function fmtNum(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const r = Math.round(Number(n) * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}
function qltyWeight(row) {
  const n = Number(row.fruits);
  return n > 0 ? n : 1;
}
function qltyWavg(rows, pick) {
  let vsum = 0, wsum = 0, n = 0;
  for (const r of rows) {
    const v = pick(r);
    if (v == null || !Number.isFinite(v)) continue;
    const w = qltyWeight(r);
    vsum += v * w;
    wsum += w;
    n++;
  }
  if (!n || !wsum) return null;
  return vsum / wsum;
}
function qltyColor(rows) {
  const vals = rows.map(r => String(r.colorNote || '').trim()).filter(Boolean);
  if (!vals.length) return '—';
  const nums = vals.map(v => Number(String(v).replace(',', '.')));
  if (nums.every(n => Number.isFinite(n))) {
    return fmtNum(qltyWavg(rows.filter(r => String(r.colorNote || '').trim()), r => Number(String(r.colorNote).replace(',', '.'))));
  }
  const uniq = [...new Set(vals)];
  return uniq.slice(0, 4).join(' · ') + (uniq.length > 4 ? '…' : '');
}
function qltyExporterNames() {
  const names = new Set(qltyFirmRows.map(r => String(r.exporter || '').trim().toUpperCase()).filter(Boolean));
  names.add('GESEX');
  return [...names].sort((a, b) => (a === 'GESEX' ? -1 : b === 'GESEX' ? 1 : a.localeCompare(b)));
}
function qltySelectedExporters() {
  const known = qltyExporterNames();
  const picked = [...qltyExporter].map(s => String(s).trim().toUpperCase()).filter(n => known.includes(n));
  return picked.length ? picked : ['GESEX'];
}
function qltyExporterMode() {
  const names = qltySelectedExporters();
  if (names.length >= 2) return 'compare';
  if (names.length === 1 && names[0] !== 'GESEX') return 'other';
  return 'gesex';
}
function qltyVisibleDims() {
  const keep = ['shipment', 'city', 'transport', 'variety', 'size', 'label'];
  if (qltyExporterMode() === 'gesex') return QLTY_DIMS;
  return QLTY_DIMS.filter(d => keep.includes(d.k));
}
function qltyChartGroups() {
  if (qltyExporterMode() === 'gesex') return QLTY_GROUPS;
  return [
    { k: 'variety', t: 'Variety' },
    { k: 'label', t: 'Label' },
    { k: 'param', t: 'Parameters' },
  ];
}
function qltyFirmFiltered(exporters) {
  const mode = qltyExporterMode();
  const want = new Set((exporters || qltySelectedExporters()).map(s => qltyFold(s)));
  const dims = qltyVisibleDims();
  const qShips = new Set(qltyRows.filter(r => {
    for (const d of dims) {
      if (d.k === 'packing' || d.k === 'receiver') continue;
      const picked = qltyPick[d.k];
      if (!picked || !picked.size) continue;
      const v = qltyStoreKey(d.k, qltyOpt(r, d.k)) || '__empty__';
      if (!picked.has(v)) return false;
    }
    const packing = qltyPick.packing;
    const receiver = qltyPick.receiver;
    if (mode === 'gesex' && packing?.size) {
      const v = qltyStoreKey('packing', qltyOpt(r, 'packing')) || '__empty__';
      if (!packing.has(v)) return false;
    }
    if (mode === 'gesex' && receiver?.size) {
      const v = qltyStoreKey('receiver', qltyOpt(r, 'receiver')) || '__empty__';
      if (!receiver.has(v)) return false;
    }
    return true;
  }).map(r => String(r.shipment || '').trim().toUpperCase()));
  const limitByQuality = mode === 'gesex' && ((qltyPick.packing && qltyPick.packing.size) || (qltyPick.receiver && qltyPick.receiver.size));
  return qltyFirmRows.filter(r => {
    if (!want.has(qltyFold(r.exporter))) return false;
    const day = String(r.date || '').slice(0, 10);
    if (mode !== 'other') {
      if ((qltyFrom || qltyTo) && !day) return false;
      if (qltyFrom && day < qltyFrom) return false;
      if (qltyTo && day > qltyTo) return false;
    }
    const probe = {
      shipment: r.shipment || '',
      city: r.city || '',
      transport: r.transport || '',
      variety: r.variety || '',
      size: r.size || '',
      label: r.label || '',
      grower: r.growerCode || '',
    };
    for (const d of dims) {
      if (!probe.hasOwnProperty(d.k)) continue;
      const picked = qltyPick[d.k];
      if (!picked || !picked.size) continue;
      const raw = probe[d.k];
      const key = (d.k === 'shipment' || d.k === 'grower' || d.k === 'transport') ? raw : qltyFold(raw);
      if (!picked.has(key || '__empty__')) return false;
    }
    if (limitByQuality && !qShips.has(String(r.shipment || '').trim().toUpperCase())) return false;
    return true;
  });
}
function qltyFiltered() {
  return qltyRows.filter(r => {
    const day = String(r.date || '').slice(0, 10);
    if ((qltyFrom || qltyTo) && !day) return false;
    if (qltyFrom && day < qltyFrom) return false;
    if (qltyTo && day > qltyTo) return false;
    for (const d of QLTY_DIMS) {
      const picked = qltyPick[d.k];
      if (!picked || !picked.size) continue;
      const v = qltyStoreKey(d.k, qltyOpt(r, d.k)) || '__empty__';
      if (!picked.has(v)) return false;
    }
    return true;
  });
}
function qltyBtnLabel(d) {
  if (d.k === 'date') {
    if (qltyFrom && qltyTo) return `${fmt(qltyFrom)} – ${fmt(qltyTo)}`;
    if (qltyFrom) return `From ${fmt(qltyFrom)}`;
    if (qltyTo) return `To ${fmt(qltyTo)}`;
    return 'Date';
  }
  if (d.k === 'defect') return qltyDefectOn.size ? `Defects · ${qltyDefectOn.size}` : 'Defects';
  if (d.k === 'param') return qltyParamOn.size ? `Parameters · ${qltyParamOn.size}` : 'Parameters';
  if (d.k === 'exporter') {
    const names = qltySelectedExporters();
    const custom = names.length !== 1 || names[0] !== 'GESEX';
    return custom ? `Exporter · ${names.length}` : 'Exporter';
  }
  const n = qltyPick[d.k]?.size || 0;
  return n ? `${d.t} · ${n}` : d.t;
}
function qltyOptionRaws(dim) {
  const mode = qltyExporterMode();
  const fromQuality = mode === 'gesex' ? qltyRows.map(r => qltyOpt(r, dim)) : [];
  const firmDims = new Set(['shipment', 'city', 'transport', 'variety', 'size', 'label', 'grower']);
  if (!firmDims.has(dim)) return fromQuality;
  const want = new Set(qltySelectedExporters().map(qltyFold));
  const extra = qltyFirmRows.filter(r => want.has(qltyFold(r.exporter))).map(r => {
    if (dim === 'grower') return r.growerCode || '';
    if (dim === 'shipment') return r.shipment || '';
    if (dim === 'city') return r.city || '';
    if (dim === 'transport') return r.transport || '';
    if (dim === 'variety') return r.variety || '';
    if (dim === 'size') return r.size || '';
    if (dim === 'label') return r.label || '';
    return '';
  });
  return mode === 'gesex' ? [...fromQuality, ...extra] : extra;
}
function qltyOptions(dim) {
  const buckets = new Map();
  for (const raw of qltyOptionRaws(dim)) {
    const key = qltyStoreKey(dim, raw) || '__empty__';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(raw);
  }
  return [...buckets.entries()].map(([key, raws]) => {
    let label = '—';
    if (key !== '__empty__') {
      if (dim === 'transport') label = qltyTransportLabel(raws[0]) || raws[0];
      else if (dim === 'shipment' || dim === 'grower') label = qltyOptLabel(dim, raws[0], qltyRows);
      else label = qltyDisplay(raws);
    }
    return { key, label };
  }).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
}
function qltyMatchQuery(label, q) {
  const query = qltyFold(q);
  if (!query) return true;
  const name = qltyFold(label);
  if (name.includes(query)) return true;
  const initials = name.split(/[^a-z0-9]+/).filter(Boolean).map(w => w[0]).join('');
  return initials.startsWith(query);
}
function renderQltyFilters() {
  const box = $('#qltyFilters');
  if (!box) return;
  const mode = qltyExporterMode();
  const dims = [{ k: 'exporter', t: 'Exporter' }];
  if (mode !== 'other') dims.push({ k: 'date', t: 'Date' });
  dims.push(...qltyVisibleDims());
  if (mode === 'gesex') dims.push({ k: 'defect', t: 'Defects' });
  dims.push({ k: 'param', t: 'Parameters' });
  box.innerHTML = dims.map(d => {
    const exporterCustom = d.k === 'exporter' && !(qltySelectedExporters().length === 1 && qltySelectedExporters()[0] === 'GESEX');
    const picked = d.k === 'exporter' ? exporterCustom : d.k === 'date' ? !!(qltyFrom || qltyTo) : d.k === 'defect' ? qltyDefectOn.size > 0 : d.k === 'param' ? qltyParamOn.size > 0 : (qltyPick[d.k]?.size || 0) > 0;
    const on = qltyOpen === d.k ? ' on' : '';
    const has = picked ? ' has' : '';
    return `<button type="button" class="qlty-fbtn${on}${has}" data-qlty-filter="${d.k}">${esc(qltyBtnLabel(d))}</button>`;
  }).join('') + '<button type="button" class="btn ghost" id="qltyClear">Clear filters</button>';
}
function qltyClosePop() {
  qltyOpen = '';
  const pop = $('#qltyPop');
  if (pop) { pop.hidden = true; pop.innerHTML = ''; }
  renderQltyFilters();
}
function qltyEnsurePop() {
  let pop = $('#qltyPop');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'qltyPop';
    pop.className = 'qlty-pop';
    pop.hidden = true;
    document.body.appendChild(pop);
  }
  return pop;
}
function qltyPlacePop(btn) {
  const pop = qltyEnsurePop();
  const r = btn.getBoundingClientRect();
  const width = 300;
  pop.hidden = false;
  pop.style.top = `${Math.min(r.bottom + 6, Math.max(8, window.innerHeight - 380))}px`;
  pop.style.left = `${Math.min(r.left, Math.max(8, window.innerWidth - width - 8))}px`;
}
function qltyOpenFilter(key, btn) {
  if (qltyOpen === key) { qltyClosePop(); return; }
  qltyOpen = key;
  const pop = qltyEnsurePop();
  const actions = `<div class="qlty-pop-actions"><button type="button" class="btn ghost" id="qltyPopClear">Clear filter</button><button type="button" class="btn ghost" id="qltyPopAll">Select all</button></div>`;
  if (key === 'date') {
    pop.innerHTML = `<label class="qlty-date">From<input id="qltyFrom" type="date" value="${esc(qltyFrom)}"></label><label class="qlty-date">To<input id="qltyTo" type="date" value="${esc(qltyTo)}"></label>${actions}`;
  } else if (key === 'defect') {
    const opts = QLTY_DEFECTS.map(([k, label]) => {
      const on = qltyDefectOn.has(k) ? ' checked' : '';
      return `<label class="qlty-opt" data-label="${esc(label)}"><input type="checkbox" data-qlty-defect="${esc(k)}"${on}>${esc(label)}</label>`;
    }).join('');
    pop.innerHTML = `<input id="qltyFind" type="search" placeholder="Type to find" autocomplete="off"><div class="qlty-opt-list">${opts}</div>${actions}`;
  } else if (key === 'exporter') {
    const opts = qltyExporterNames().map(name => {
      const on = qltyExporter.has(name) ? ' checked' : '';
      return `<label class="qlty-opt" data-label="${esc(name)}"><input type="checkbox" data-qlty-exporter="${esc(name)}"${on}>${esc(name)}</label>`;
    }).join('');
    pop.innerHTML = `<input id="qltyFind" type="search" placeholder="Type to find" autocomplete="off"><div class="qlty-opt-list">${opts}</div>${actions}`;
  } else if (key === 'param') {
    const params = qltyExporterMode() === 'gesex' ? QLTY_PARAMS : QLTY_PARAMS.filter(([k]) => k === 'durofel');
    const opts = params.map(([k, label]) => {
      const on = qltyParamOn.has(k) ? ' checked' : '';
      return `<label class="qlty-opt" data-label="${esc(label)}"><input type="checkbox" data-qlty-param="${esc(k)}"${on}>${esc(label)}</label>`;
    }).join('');
    pop.innerHTML = `<input id="qltyFind" type="search" placeholder="Type to find" autocomplete="off"><div class="qlty-opt-list">${opts}</div>${actions}`;
  } else {
    const picked = qltyPick[key] || new Set();
    const opts = qltyOptions(key).map(o => {
      const on = picked.has(o.key) ? ' checked' : '';
      return `<label class="qlty-opt" data-label="${esc(o.label)}"><input type="checkbox" data-qlty-val="${esc(o.key)}"${on}>${esc(o.label)}</label>`;
    }).join('');
    pop.innerHTML = `<input id="qltyFind" type="search" placeholder="Type to find" autocomplete="off"><div class="qlty-opt-list">${opts}</div>${actions}`;
  }
  pop.dataset.dim = key;
  qltyPlacePop(btn);
  renderQltyFilters();
  $('#qltyFind')?.focus();
}
function qltyFilterClearOne() {
  const dim = $('#qltyPop')?.dataset.dim;
  if (!dim) return;
  if (dim === 'date') {
    qltyFrom = '';
    qltyTo = '';
    const from = $('#qltyFrom');
    const to = $('#qltyTo');
    if (from) from.value = '';
    if (to) to.value = '';
  } else if (dim === 'defect') {
    qltyDefectOn.clear();
    $('#qltyPop')?.querySelectorAll('[data-qlty-defect]').forEach(el => { el.checked = false; });
  } else if (dim === 'param') {
    qltyParamOn.clear();
    $('#qltyPop')?.querySelectorAll('[data-qlty-param]').forEach(el => { el.checked = false; });
  } else if (dim === 'exporter') {
    qltyExporter.clear();
    qltyExporter.add('GESEX');
    if (!qltyChartGroups().some(g => g.k === qltyGroup)) qltyGroup = 'variety';
    $('#qltyPop')?.querySelectorAll('[data-qlty-exporter]').forEach(el => { el.checked = el.dataset.qltyExporter === 'GESEX'; });
    qltyDropHiddenPicks();
  } else {
    qltyPick[dim]?.clear();
    $('#qltyPop')?.querySelectorAll('[data-qlty-val]').forEach(el => { el.checked = false; });
  }
  renderQltyFilters();
  renderQltyResults();
}
function qltyFilterSelectAll() {
  const dim = $('#qltyPop')?.dataset.dim;
  if (!dim) return;
  if (dim === 'date') {
    const days = [...qltyRows, ...qltyFirmRows].map(r => String(r.date || '').slice(0, 10)).filter(Boolean).sort();
    if (!days.length) return;
    qltyFrom = days[0];
    qltyTo = days[days.length - 1];
    const from = $('#qltyFrom');
    const to = $('#qltyTo');
    if (from) from.value = qltyFrom;
    if (to) to.value = qltyTo;
  } else if (dim === 'defect') {
    for (const [k] of QLTY_DEFECTS) qltyDefectOn.add(k);
    $('#qltyPop')?.querySelectorAll('[data-qlty-defect]').forEach(el => { el.checked = true; });
  } else if (dim === 'param') {
    const params = qltyExporterMode() === 'gesex' ? QLTY_PARAMS : QLTY_PARAMS.filter(([k]) => k === 'durofel');
    for (const [k] of params) qltyParamOn.add(k);
    qltyGroup = 'param';
    $('#qltyPop')?.querySelectorAll('[data-qlty-param]').forEach(el => { el.checked = true; });
  } else if (dim === 'exporter') {
    qltyExporter.clear();
    for (const name of qltyExporterNames()) qltyExporter.add(name);
    $('#qltyPop')?.querySelectorAll('[data-qlty-exporter]').forEach(el => { el.checked = true; });
    qltyDropHiddenPicks();
    qltyGroup = 'param';
  } else {
    if (!qltyPick[dim]) qltyPick[dim] = new Set();
    for (const o of qltyOptions(dim)) qltyPick[dim].add(o.key);
    if (QLTY_SPLIT_DIMS.includes(dim) && qltyPick[dim].size >= 2) qltyCompareBy = dim;
    $('#qltyPop')?.querySelectorAll('[data-qlty-val]').forEach(el => { el.checked = true; });
  }
  renderQltyFilters();
  renderQltyResults();
}
function qltyDropHiddenPicks() {
  const mode = qltyExporterMode();
  if (mode === 'gesex') return;
  qltyDefectOn.clear();
  qltyParamOn.delete('color');
  qltyParamOn.delete('brix');
  const keep = new Set(qltyVisibleDims().map(d => d.k));
  for (const k of Object.keys(qltyPick)) {
    if (!keep.has(k)) qltyPick[k].clear();
  }
  if (mode === 'other') {
    qltyFrom = '';
    qltyTo = '';
  }
}
function qltyResetFilters() {
  qltyFrom = '';
  qltyTo = '';
  qltyDefectOn.clear();
  qltyParamOn.clear();
  qltyExporter.clear();
  qltyExporter.add('GESEX');
  qltyGroup = 'variety';
  qltyLineOpen = '';
  qltyRollup = 'avg';
  qltyCompareBy = '';
  for (const k of Object.keys(qltyPick)) qltyPick[k].clear();
  qltyClosePop();
  renderQltyResults();
}
function qltyColorAvg(rows) {
  return qltyWavg(rows, r => {
    const raw = String(r.colorNote || '').trim();
    if (!raw) return null;
    const n = Number(raw.replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  });
}
function qltyAvgLine(key, label, value, max, expandable, asPct) {
  const n = Number(value);
  const w = Number.isFinite(n) && max > 0 ? Math.max(0, Math.min(100, (n / max) * 100)) : 0;
  const open = expandable && qltyLineOpen === key;
  const cls = expandable ? `qlty-bar-row hit${open ? ' open' : ''}` : 'qlty-bar-row';
  const tag = expandable ? 'button' : 'div';
  const type = expandable ? ' type="button"' : '';
  const attr = expandable ? ` data-qlty-line="${esc(key)}"` : '';
  const text = asPct ? fmtPct(Number.isFinite(n) ? n : null) : fmtNum(Number.isFinite(n) ? n : null);
  return `<${tag} class="${cls}"${type}${attr}><span title="${esc(label)}">${esc(label)}</span><div class="qlty-bar-track"><div class="qlty-bar-fill" style="width:${w}%"></div></div><b>${esc(text)}</b></${tag}>`;
}
function qltyMultiDims() {
  const visible = new Set(qltyVisibleDims().map(d => d.k));
  return QLTY_SPLIT_DIMS.filter(k => visible.has(k) && (qltyPick[k]?.size || 0) >= 2);
}
function qltyCompareDim() {
  if (qltyRollup !== 'compare') return '';
  if (qltyGroup !== 'param' && qltyGroup !== 'defect') return '';
  const dims = qltyMultiDims();
  if (!dims.length) return '';
  return dims.includes(qltyCompareBy) ? qltyCompareBy : dims[0];
}
function qltyRollupControls() {
  if ((qltyGroup !== 'param' && qltyGroup !== 'defect') || !qltyMultiDims().length) return '';
  const dims = qltyMultiDims();
  const roll = `<div class="qlty-group"><span>Selected</span><button type="button" class="qlty-fbtn${qltyRollup !== 'compare' ? ' on' : ''}" data-qlty-rollup="avg">Average</button><button type="button" class="qlty-fbtn${qltyRollup === 'compare' ? ' on' : ''}" data-qlty-rollup="compare">Compare</button></div>`;
  if (qltyRollup !== 'compare' || dims.length < 2) return roll;
  const by = qltyCompareDim();
  const chips = dims.map(k => {
    const t = QLTY_DIMS.find(d => d.k === k)?.t || k;
    return `<button type="button" class="qlty-fbtn${k === by ? ' on' : ''}" data-qlty-compare="${k}">${esc(t)}</button>`;
  }).join('');
  return `${roll}<div class="qlty-group"><span>Compare by</span>${chips}</div>`;
}
function qltySplitName(dim, key, list) {
  if (!key || key === '__empty__') return '—';
  if (dim === 'grower') return qltyOptLabel('grower', key, list.length ? list : qltyRows);
  if (list.length) return qltyDisplay(list.map(r => qltyOpt(r, dim)));
  return qltyOptions(dim).find(o => o.key === key)?.label || key;
}
function qltyCompareGroups(rows, dim) {
  const picked = [...(qltyPick[dim] || [])];
  const buckets = new Map(picked.map(k => [k, []]));
  for (const r of rows) {
    const key = qltyStoreKey(dim, qltyOpt(r, dim)) || '__empty__';
    if (!buckets.has(key)) continue;
    buckets.get(key).push(r);
  }
  return picked.map(key => {
    const list = buckets.get(key) || [];
    return { key, list, name: qltySplitName(dim, key, list) };
  });
}
function qltyFirmRaw(r, dim) {
  if (dim === 'grower') return r.growerCode || '';
  if (dim === 'variety') return r.variety || '';
  if (dim === 'size') return r.size || '';
  if (dim === 'label') return r.label || '';
  if (dim === 'packing') return '';
  return '';
}
function qltyFirmForGroup(dim, group) {
  const firms = qltyFirmFiltered();
  if (dim === 'packing') {
    const ships = new Set(group.list.map(r => String(r.shipment || '').trim().toUpperCase()));
    return firms.filter(r => ships.has(String(r.shipment || '').trim().toUpperCase()));
  }
  return firms.filter(r => (qltyStoreKey(dim, qltyFirmRaw(r, dim)) || '__empty__') === group.key);
}
function qltyDefectDetail(list, defects) {
  const bars = defects.map(([k, label]) => {
    const p = qltyWavg(list, r => qltyDefectPct(r, k)) || 0;
    const w = Math.max(0, Math.min(100, p));
    return `<div class="qlty-bar-row"><span title="${esc(label)}">${esc(label)}</span><div class="qlty-bar-track"><div class="qlty-bar-fill" style="width:${w}%"></div></div><b>${esc(fmtPct(p))}</b></div>`;
  }).join('');
  const body = defects.map(([k, label]) => `<tr><td class="qlty-name">${esc(label)}</td><td class="num">${esc(fmtPct(qltyWavg(list, r => qltyDefectPct(r, k)) || 0))}</td></tr>`).join('');
  return `<div class="qlty-line-detail"><div class="qlty-bars">${bars}</div><div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>Defect</th><th>%</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
}
function qltyFirmDetail(firm) {
  const bars = QLTY_FIRM.map(([k, label]) => {
    const p = firm.pct(k);
    const w = Math.max(0, Math.min(100, p));
    return `<div class="qlty-bar-row"><span title="${esc(label)}">${esc(label)}</span><div class="qlty-bar-track"><div class="qlty-bar-fill" style="width:${w}%"></div></div><b>${esc(fmtPct(p))}</b></div>`;
  }).join('');
  const body = QLTY_FIRM.map(([k, label]) => `<tr><td class="qlty-name">${esc(label)}</td><td class="num">${esc(fmtPct(firm.pct(k)))}</td></tr>`).join('');
  return `<div class="qlty-line-detail"><div class="qlty-bars">${bars}</div><div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>Firmness</th><th>%</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
}
function qltyFirmForQuality(list) {
  const firms = qltyFirmFiltered();
  if (!list?.length || qltyGroup === 'defect') return firms;
  if (qltyGroup === 'grower') {
    const code = list[0].growerCode || '';
    return firms.filter(r => r.growerCode === code);
  }
  if (qltyGroup === 'variety') {
    const key = qltyFold(list[0].variety);
    return firms.filter(r => qltyFold(r.variety) === key);
  }
  if (qltyGroup === 'label') {
    const key = qltyFold(list[0].label);
    return firms.filter(r => qltyFold(r.label) === key);
  }
  if (qltyGroup === 'packing') {
    const ships = new Set(list.map(r => String(r.shipment || '').trim().toUpperCase()));
    return firms.filter(r => ships.has(String(r.shipment || '').trim().toUpperCase()));
  }
  return firms;
}
function renderQltyOutside() {
  const host = $('#qltyResults');
  if (!host) return;
  const mode = qltyExporterMode();
  const firms = qltyFirmFiltered();
  const count = $('#qltyCount');
  if (count) count.textContent = `${firms.length} firmness reading${firms.length === 1 ? '' : 's'}`;
  const switches = qltyChartGroups().map(g => `<button type="button" class="qlty-fbtn${g.k === qltyGroup ? ' on' : ''}" data-qlty-group="${g.k}">${esc(g.t)}</button>`).join('');
  const names = qltySelectedExporters();
  if (!firms.length) {
    host.innerHTML = `<p class="qlty-empty">No Random Batch firmness readings match these filters.</p><div class="qlty-group"><span>Chart</span>${switches}</div>`;
    return;
  }
  const note = 'Durofel readings are Random Batch only, one row per measurement. Each line is that exporter’s average on a scale of 100. Press a line to see Extremely Firm, Firm, Sensitive and Soft.';
  if (qltyGroup === 'param') {
    const dim = qltyCompareDim();
    let blocks;
    if (dim) {
      const manyEx = names.length > 1;
      blocks = [];
      for (const key of (qltyPick[dim] || [])) {
        for (const name of names) {
          const list = qltyFirmFiltered([name]).filter(r => (qltyStoreKey(dim, qltyFirmRaw(r, dim)) || '__empty__') === key);
          const piece = list.length ? qltyDisplay(list.map(r => qltyFirmRaw(r, dim))) : (qltyOptions(dim).find(o => o.key === key)?.label || key);
          blocks.push({ key: `${key}|${qltyFold(name)}`, name: manyEx ? `${piece} · ${name}` : piece, list, firm: qltyFirmShares(list) });
        }
      }
      blocks.sort((a, b) => (b.firm.avg || 0) - (a.firm.avg || 0) || b.list.length - a.list.length);
    } else {
      blocks = names.map(name => {
        const list = qltyFirmFiltered([name]);
        return { key: name, name, list, firm: qltyFirmShares(list) };
      });
    }
    const many = !dim && blocks.length > 1;
    const keys = blocks.map(b => (dim || many) ? b.key : 'durofel');
    if (qltyLineOpen && !keys.includes(qltyLineOpen)) qltyLineOpen = '';
    const bars = blocks.map(b => {
      const key = (dim || many) ? b.key : 'durofel';
      const label = (dim || many) ? b.name : 'Durofel';
      const line = qltyAvgLine(key, label, b.firm.avg, 100, true);
      return line + (qltyLineOpen === key ? qltyFirmDetail(b.firm) : '');
    }).join('');
    const headName = dim ? (QLTY_DIMS.find(d => d.k === dim)?.t || 'Item') : 'Exporter';
    const body = blocks.map(b => `<tr><td class="qlty-name">${esc(b.name)}</td><td class="num">${b.list.length}</td><td class="num">${esc(fmtNum(b.firm.avg))}</td></tr>`).join('');
    host.innerHTML = `
      <p class="qlty-note">${esc(note)}${many ? ' Shared filters apply to every exporter. Grower is averaged in.' : ''}${dim ? ' Compare shows each selected item. Average pools them into one line.' : ''}</p>
      <div class="qlty-group"><span>Chart</span>${switches}</div>
      ${qltyRollupControls()}
      <h4 class="qlty-h">Durofel</h4>
      <div class="qlty-bars">${bars}</div>
      <div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>${esc(headName)}</th><th>Readings</th><th>Durofel</th></tr></thead><tbody>${body}</tbody></table></div>`;
    return;
  }
  const buckets = new Map();
  for (const r of firms) {
    const raw = qltyGroup === 'label' ? r.label : r.variety;
    const key = `${qltyFold(raw)}|${qltyFold(r.exporter)}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r);
  }
  const ranked = [...buckets.values()].map(list => {
    const firm = qltyFirmShares(list);
    const piece = qltyDisplay(list.map(r => qltyGroup === 'label' ? r.label : r.variety));
    const name = mode === 'compare' ? `${piece} · ${list[0].exporter}` : piece;
    return { name, list, firm };
  }).sort((a, b) => (b.firm.avg || 0) - (a.firm.avg || 0) || b.list.length - a.list.length);
  const bars = ranked.map(g => {
    const w = Math.max(0, Math.min(100, g.firm.avg || 0));
    return `<div class="qlty-bar-row"><span title="${esc(g.name)}">${esc(g.name)}</span><div class="qlty-bar-track"><div class="qlty-bar-fill" style="width:${w}%"></div></div><b>${esc(fmtNum(g.firm.avg))}</b></div>`;
  }).join('');
  const body = ranked.map(g => `<tr><td class="qlty-name">${esc(g.name)}</td><td class="num">${g.list.length}</td><td class="num">${esc(fmtNum(g.firm.avg))}</td>${QLTY_FIRM.map(([k]) => `<td class="num">${esc(fmtPct(g.firm.pct(k)))}</td>`).join('')}</tr>`).join('');
  const groupTitle = qltyGroup === 'label' ? 'Label' : 'Variety';
  host.innerHTML = `
    <p class="qlty-note">${esc(note)}</p>
    <div class="qlty-group"><span>Chart</span>${switches}</div>
    <h4 class="qlty-h">Durofel by ${esc(groupTitle.toLowerCase())}</h4>
    <div class="qlty-bars">${bars}</div>
    <div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>${esc(groupTitle)}</th><th>Readings</th><th>Durofel</th>${QLTY_FIRM.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
}
function renderQltyResults() {
  const host = $('#qltyResults');
  if (!host) return;
  const mode = qltyExporterMode();
  const allowed = new Set(qltyChartGroups().map(g => g.k));
  if (!allowed.has(qltyGroup)) qltyGroup = mode === 'gesex' ? 'variety' : 'param';
  if (mode !== 'gesex') {
    renderQltyOutside();
    return;
  }
  const rows = qltyFiltered();
  const firmAll = qltyFirmShares(qltyFirmFiltered());
  const count = $('#qltyCount');
  if (count) count.textContent = `${qltyRows.length} sample${qltyRows.length === 1 ? '' : 's'} · ${firmAll.w} firmness reading${firmAll.w === 1 ? '' : 's'}`;
  if (!qltyRows.length && !qltyFirmRows.length) {
    host.innerHTML = '<p class="qlty-empty">No quality samples yet. Use Attach Excel to add the first file.</p>';
    return;
  }
  if (!rows.length) {
    host.innerHTML = '<p class="qlty-empty">No samples match these filters.</p>';
    return;
  }
  const useDefects = qltyDefectOn.size
    ? QLTY_DEFECTS.filter(([k]) => qltyDefectOn.has(k))
    : (() => {
      const shown = QLTY_DEFECTS.filter(([k]) => rows.some(r => qltyDefectPct(r, k) > 0));
      return shown.length ? shown : QLTY_DEFECTS;
    })();
  const metricOf = r => useDefects.reduce((s, [k]) => s + qltyDefectPct(r, k), 0);
  const brix = qltyWavg(rows, r => r.brix == null ? null : Number(r.brix));
  const duro = firmAll.avg;
  const total = qltyWavg(rows, metricOf);
  const fruit = rows.reduce((s, r) => s + (Number(r.fruits) || 0), 0);
  const metricName = qltyDefectOn.size === 1
    ? (QLTY_DEFECTS.find(([k]) => qltyDefectOn.has(k))?.[1] || 'Defect')
    : qltyDefectOn.size > 1 ? 'Selected defects' : 'Total defects';
  const cards = [
    ['Samples', String(rows.length)],
    ['Fruit checked', fruit ? String(fruit) : '—'],
    ['Brix', fmtNum(brix)],
    ['Durofel', fmtNum(duro)],
    ['Color note', qltyColor(rows)],
    [metricName, fmtPct(total)],
  ].map(([t, v]) => `<div class="qlty-card"><span>${esc(t)}</span><b>${esc(v)}</b></div>`).join('');
  const groupTitle = QLTY_GROUPS.find(g => g.k === qltyGroup)?.t || 'Variety';
  const switches = qltyChartGroups().map(g => `<button type="button" class="qlty-fbtn${g.k === qltyGroup ? ' on' : ''}" data-qlty-group="${g.k}">${esc(g.t)}</button>`).join('');
  const showDuro = !qltyParamOn.size || qltyParamOn.has('durofel');
  const showBrix = !qltyParamOn.size || qltyParamOn.has('brix');
  const showColor = !qltyParamOn.size || qltyParamOn.has('color');
  if (qltyGroup === 'param') {
    const dim = qltyCompareDim();
    if (dim) {
      const dimTitle = QLTY_DIMS.find(d => d.k === dim)?.t || dim;
      const several = [showColor, showBrix, showDuro].filter(Boolean).length > 1;
      const groups = qltyCompareGroups(rows, dim).map(g => ({
        ...g,
        firm: qltyFirmShares(qltyFirmForGroup(dim, g)),
        brix: qltyWavg(g.list, r => r.brix == null ? null : Number(r.brix)),
        color: qltyColorAvg(g.list),
      }));
      const score = g => (showDuro ? g.firm.avg : showBrix ? g.brix : g.color) || 0;
      groups.sort((a, b) => score(b) - score(a));
      const keys = [];
      const bars = groups.map(g => {
        const bits = [];
        if (showColor) bits.push({ key: `color|${g.key}`, label: several ? `${g.name} · Color` : g.name, value: g.color, max: 5, open: false });
        if (showBrix) bits.push({ key: `brix|${g.key}`, label: several ? `${g.name} · Brix` : g.name, value: g.brix, max: 30, open: false });
        if (showDuro) bits.push({ key: `durofel|${g.key}`, label: several ? `${g.name} · Durofel` : g.name, value: g.firm.avg, max: 100, open: true, firm: g.firm });
        return bits.map(l => {
          keys.push(l.key);
          return qltyAvgLine(l.key, l.label, l.value, l.max, l.open) + (l.open && qltyLineOpen === l.key ? qltyFirmDetail(l.firm) : '');
        }).join('');
      }).join('');
      if (qltyLineOpen && !keys.includes(qltyLineOpen)) qltyLineOpen = '';
      const body = groups.map(g => `<tr><td class="qlty-name">${esc(g.name)}</td>${showColor ? `<td class="num">${esc(fmtNum(g.color))}</td>` : ''}${showBrix ? `<td class="num">${esc(fmtNum(g.brix))}</td>` : ''}${showDuro ? `<td class="num">${esc(fmtNum(g.firm.avg))}</td><td class="num">${g.firm.w}</td>` : ''}</tr>`).join('');
      const note = `Compare shows each selected ${dimTitle.toLowerCase()}. Average pools them into one line. Color fills a scale of 5, Brix a scale of 30 and Durofel a scale of 100. Press a Durofel line to see its firmness ranges.`;
      host.innerHTML = `
        <p class="qlty-note">${esc(note)}</p>
        <div class="qlty-cards">${cards}</div>
        <div class="qlty-group"><span>Chart</span>${switches}</div>
        ${qltyRollupControls()}
        <h4 class="qlty-h">Parameters by ${esc(dimTitle.toLowerCase())}</h4>
        <div class="qlty-bars">${bars}</div>
        <div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>${esc(dimTitle)}</th>${showColor ? '<th>Color</th>' : ''}${showBrix ? '<th>Brix</th>' : ''}${showDuro ? '<th>Durofel</th><th>Readings</th>' : ''}</tr></thead><tbody>${body}</tbody></table></div>`;
      return;
    }
    const colorAvg = qltyColorAvg(rows);
    const lines = [];
    if (showColor) lines.push({ key: 'color', label: 'Color', value: colorAvg, max: 5, open: false });
    if (showBrix) lines.push({ key: 'brix', label: 'Brix', value: brix, max: 30, open: false });
    if (showDuro) lines.push({ key: 'durofel', label: 'Durofel', value: firmAll.avg, max: 100, open: true });
    if (qltyLineOpen && !lines.some(l => l.open && l.key === qltyLineOpen)) qltyLineOpen = '';
    const bars = lines.map(l => {
      const line = qltyAvgLine(l.key, l.label, l.value, l.max, l.open);
      return line + (l.open && qltyLineOpen === l.key ? qltyFirmDetail(firmAll) : '');
    }).join('');
    const body = lines.map(l => `<tr><td class="qlty-name">${esc(l.label)}</td><td class="num">${esc(fmtNum(l.value))}</td><td class="num">${esc(String(l.max))}</td></tr>`).join('');
    const note = 'Each line is the average. Color fills a scale of 5, Brix a scale of 30 and Durofel a scale of 100. Press the Durofel line to see Extremely Firm, Firm, Sensitive and Soft.';
    host.innerHTML = `
      <p class="qlty-note">${esc(note)}</p>
      <div class="qlty-cards">${cards}</div>
      <div class="qlty-group"><span>Chart</span>${switches}</div>
      ${qltyRollupControls()}
      <h4 class="qlty-h">Parameters</h4>
      <div class="qlty-bars">${bars}</div>
      <div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>Parameter</th><th>Average</th><th>Scale</th></tr></thead><tbody>${body}</tbody></table></div>`;
    return;
  }
  const barIsDuro = qltyParamOn.has('durofel') && qltyGroup !== 'defect';
  let ranked;
  if (qltyGroup === 'defect' && qltyCompareDim()) {
    const dim = qltyCompareDim();
    const dimTitle = QLTY_DIMS.find(d => d.k === dim)?.t || dim;
    const groups = qltyCompareGroups(rows, dim).map(g => ({
      ...g,
      total: qltyWavg(g.list, metricOf) || 0,
    })).sort((a, b) => b.total - a.total || b.list.length - a.list.length);
    const expandable = useDefects.length > 1;
    const keys = groups.map(g => `def|${g.key}`);
    if (qltyLineOpen && !keys.includes(qltyLineOpen)) qltyLineOpen = '';
    const bars = groups.map(g => {
      const key = `def|${g.key}`;
      return qltyAvgLine(key, g.name, g.total, 100, expandable, true) + (expandable && qltyLineOpen === key ? qltyDefectDetail(g.list, useDefects) : '');
    }).join('');
    const body = groups.map(g => `<tr><td class="qlty-name">${esc(g.name)}</td><td class="num">${g.list.length}</td>${useDefects.map(([k]) => `<td class="num">${esc(fmtPct(qltyWavg(g.list, r => qltyDefectPct(r, k)) || 0))}</td>`).join('')}<td class="num">${esc(fmtPct(g.total))}</td></tr>`).join('');
    host.innerHTML = `
      <p class="qlty-note">Compare shows each selected ${esc(dimTitle.toLowerCase())}. Average pools them into one total. Press a line to see each defect. Averages are weighted by fruits checked.</p>
      <div class="qlty-cards">${cards}</div>
      <div class="qlty-group"><span>Chart</span>${switches}</div>
      ${qltyRollupControls()}
      <h4 class="qlty-h">${esc(metricName)} by ${esc(dimTitle.toLowerCase())}</h4>
      <div class="qlty-bars">${bars}</div>
      <div class="qlty-table-wrap"><table class="qlty-table"><thead><tr><th>${esc(dimTitle)}</th><th>Samples</th>${useDefects.map(([, l]) => `<th>${esc(l)}</th>`).join('')}<th>Total</th></tr></thead><tbody>${body}</tbody></table></div>`;
    return;
  }
  if (qltyGroup === 'defect') {
    ranked = useDefects.map(([k, label]) => ({
      list: rows,
      name: label,
      total: qltyWavg(rows, r => qltyDefectPct(r, k)) || 0,
      brix: brix,
      duro: duro,
      defects: { [k]: qltyWavg(rows, r => qltyDefectPct(r, k)) || 0 },
    })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  } else {
    const buckets = new Map();
    for (const r of rows) {
      const key = qltyGroup === 'grower'
        ? (r.growerCode || '')
        : qltyGroup === 'packing'
          ? qltyFold(r.packing)
          : qltyGroup === 'label'
            ? qltyFold(r.label)
            : qltyFold(r.variety);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    ranked = [...buckets.values()].map(list => {
      let name = '—';
      if (qltyGroup === 'grower') {
        const code = list[0].growerCode || '';
        const gname = qltyDisplay(list.map(r => r.growerName).filter(Boolean));
        name = code && gname !== '—' ? `${code} · ${gname}` : (code || gname);
      } else if (qltyGroup === 'packing') name = qltyDisplay(list.map(r => r.packing));
      else if (qltyGroup === 'label') name = qltyDisplay(list.map(r => r.label));
      else name = qltyDisplay(list.map(r => r.variety));
      const firm = qltyFirmShares(qltyFirmForQuality(list));
      return {
        list,
        name,
        total: barIsDuro ? (firm.avg || 0) : (qltyWavg(list, metricOf) || 0),
        brix: qltyWavg(list, r => r.brix == null ? null : Number(r.brix)),
        duro: firm.avg,
        firm,
        defects: Object.fromEntries(useDefects.map(([k]) => [k, qltyWavg(list, r => qltyDefectPct(r, k)) || 0])),
      };
    }).sort((a, b) => b.total - a.total || b.list.length - a.list.length);
  }
  const maxT = ranked[0]?.total || 0;
  const bars = ranked.map(g => {
    const w = Math.max(0, Math.min(100, g.total));
    const text = barIsDuro ? fmtNum(g.total) : fmtPct(g.total);
    return `<div class="qlty-bar-row"><span title="${esc(g.name)}">${esc(g.name)}</span><div class="qlty-bar-track"><div class="qlty-bar-fill" style="width:${w}%"></div></div><b>${esc(text)}</b></div>`;
  }).join('');
  const head = qltyGroup === 'defect'
    ? `<tr><th>Defect</th><th>%</th></tr>`
    : barIsDuro
      ? `<tr><th>${esc(groupTitle)}</th><th>Readings</th><th>Brix</th><th>Durofel</th>${QLTY_FIRM.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr>`
      : `<tr><th>${esc(groupTitle)}</th><th>Samples</th><th>Brix</th><th>Durofel</th>${useDefects.map(([, l]) => `<th>${esc(l)}</th>`).join('')}<th>Total</th></tr>`;
  const body = qltyGroup === 'defect'
    ? ranked.map(g => `<tr><td class="qlty-name">${esc(g.name)}</td><td class="num">${esc(fmtPct(g.total))}</td></tr>`).join('')
    : barIsDuro
      ? ranked.map(g => `<tr><td class="qlty-name">${esc(g.name)}</td><td class="num">${g.firm.w}</td><td class="num">${esc(fmtNum(g.brix))}</td><td class="num">${esc(fmtNum(g.duro))}</td>${QLTY_FIRM.map(([k]) => `<td class="num">${esc(fmtPct(g.firm.pct(k)))}</td>`).join('')}</tr>`).join('')
      : ranked.map(g => {
    const heat = maxT > 0 && g.total > 0 ? ` style="background:color-mix(in srgb, var(--coral) ${Math.round(12 + (g.total / maxT) * 48)}%, transparent)"` : '';
    return `<tr><td class="qlty-name">${esc(g.name)}</td><td class="num">${g.list.length}</td><td class="num">${esc(fmtNum(g.brix))}</td><td class="num">${esc(fmtNum(g.duro))}</td>${useDefects.map(([k]) => `<td class="num">${esc(fmtPct(g.defects[k]))}</td>`).join('')}<td class="num qlty-total"${heat}>${esc(fmtPct(g.total))}</td></tr>`;
  }).join('');
  const chartTitle = qltyGroup === 'defect'
    ? metricName
    : barIsDuro
      ? `Durofel ${fmtNum(duro)} by ${groupTitle.toLowerCase()}`
      : `${metricName} by ${groupTitle.toLowerCase()}`;
  const note = barIsDuro
    ? 'Durofel is the average of Random Batch readings from Firmeza Documento Madre for this group. Each bar is that average. The table splits those readings into Extremely Firm >75, Firm >70–75, Sensitive >65–70 and Soft ≤65.'
    : 'Averages are weighted by fruits checked. Each defect is a percentage. Total defects is the sum of those percentages.';
  host.innerHTML = `
    <p class="qlty-note">${esc(note)}</p>
    <div class="qlty-cards">${cards}</div>
    <div class="qlty-group"><span>Chart</span>${switches}</div>
    ${qltyRollupControls()}
    <h4 class="qlty-h">${esc(chartTitle)}</h4>
    <div class="qlty-bars">${bars}</div>
    <div class="qlty-table-wrap"><table class="qlty-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}
async function openQuality() {
  try {
    const data = await api('/api/quality');
    qltyRows = data.rows || [];
    qltyFirmRows = data.firmness || [];
  } catch (e) {
    toast(e.message, true);
    if (!qltyRows.length) qltyRows = [];
  }
  if (!$('#qltyFilters')) $('#qltyBody').innerHTML = '<div id="qltyFilters" class="qlty-filters"></div><div id="qltyResults"></div>';
  qltyEnsurePop();
  renderQltyFilters();
  renderQltyResults();
}

function openPanel(id) {
  if (id !== 'qltyPanel' && qltyOpen) qltyClosePop();
  document.body.classList.toggle('mkt-open', id === 'mktPanel' && document.body.classList.contains('phone'));
  closeBoxes();
  document.querySelectorAll('.sidepanel').forEach(p => p.hidden = p.id !== id);
  document.querySelectorAll('.sidetab').forEach(t => t.classList.toggle('on', t.dataset.panel === id));
  if (id === 'progPanel') renderProgram();
  if (id === 'adjPanel') renderAdj();
  if (id === 'volPanel') renderVolumes();
  if (id === 'cmpPanel') {
    const body = $('#cmpBody');
    if (body && !body.querySelector('.cg-t')) body.innerHTML = '<div class="empty">Building comparison…</div>';
    requestAnimationFrame(() => renderComparativa());
  }
  if (id === 'mktPanel') renderMarketPrices(true);
  if (id === 'bmPanel') {
    renderBenchmarking();
    bmRefreshSavedList().catch(() => {});
  }
  if (id === 'agrostaPanel') renderAgrosta();
  if (id === 'qltyPanel') openQuality();
  if (id === 'pfPanel') { renderPallets(); setTimeout(() => $('#pfInput')?.focus(), 50); }
}
function closePanels() {
  if (qltyOpen) qltyClosePop();
  document.querySelectorAll('.sidepanel').forEach(p => p.hidden = true);
  document.querySelectorAll('.sidetab').forEach(t => t.classList.remove('on'));
  document.body.classList.remove('mkt-open');
}
// Phone: while Market Prices is open, block scroll on the page behind it
document.addEventListener('touchmove', e => {
  if (!document.body.classList.contains('mkt-open')) return;
  if (e.target.closest('#mktPanel') || e.target.closest('.sidetabs')) return;
  e.preventDefault();
}, { passive: false });

// ---------- Programs (Cherry live + Season 2025-2026 multi-species) ----------
state.progKind = 'cherry'; // live: cherry | flat | wf · hist: cherry | nectWf | nectFlat | lemons | plums | grapes
state.progPlans = null;

function defaultProgPlansClient() {
  return {
    cherry: {
      payment: `1. JD:
Var: Lapins
Calibres 2J-3J
Color: Preferentemente Rojo, completar con Dark.
Categoría: Premium.
Formato: 2in1 5kg.
Puerto: Hk, Ns o Sh.`,
      slots: [],
    },
    flat: {
      payment: '1. FrutaCloud: Consignment',
      details: `1. Shunfa (GZ):
Calibre: #30s
Embalaje: One layer 2.5kg Qilin
Color: Full color
Sugar Content: 13 brix
Target price: 180 rmb

2. Junli (SH / Shanghai):
Calibre: #30-40 / #50-60
Embalaje: 5 kg bulk carton
Color: Full color
Sugar Content: 13 brix
Target price: #30-40 280 / #50-60`,
      slots: [
        { id: 1, client: 'FrutaCloud', week: 4, year: 2027, sent: false },
        { id: 2, client: 'FrutaCloud', week: 5, year: 2027, sent: false },
        // V163 · Supafresh FCL (gray until LOF - SUPAFRESH): W5×1, W6×2, W7×1, W8×2, W9×1 (2027)
        { id: 13, client: 'Supafresh', week: 5, year: 2027, sent: false },
        { id: 14, client: 'Supafresh', week: 6, year: 2027, sent: false },
        { id: 15, client: 'Supafresh', week: 6, year: 2027, sent: false },
        { id: 16, client: 'Supafresh', week: 7, year: 2027, sent: false },
        { id: 17, client: 'Supafresh', week: 8, year: 2027, sent: false },
        { id: 18, client: 'Supafresh', week: 8, year: 2027, sent: false },
        { id: 19, client: 'Supafresh', week: 9, year: 2027, sent: false },
        { id: 3, client: 'Shunfa', week: 52, year: 2026, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 4, client: 'Shunfa', week: 53, year: 2026, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 5, client: 'Shunfa', week: 1, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 6, client: 'Shunfa', week: 2, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 7, client: 'Shunfa', week: 3, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 8, client: 'Junli', week: 52, year: 2026, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 9, client: 'Junli', week: 53, year: 2026, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 10, client: 'Junli', week: 1, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 11, client: 'Junli', week: 2, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
        { id: 12, client: 'Junli', week: 3, year: 2027, sent: false, unit: 'pallets', planned: '3-5' },
      ],
    },
    wf: {
      payment: '1. FrutaCloud: Consignment',
      // V165 · Supafresh 1 FCL/week W3–W7 (2027), gray until LOF - SUPAFRESH
      slots: [
        { id: 1, client: 'FrutaCloud', week: 5, year: 2027, sent: false },
        { id: 2, client: 'FrutaCloud', week: 6, year: 2027, sent: false },
        ...[3, 4, 5, 6, 7].map((w, i) => ({
          id: 3 + i, client: 'Supafresh', week: w, year: 2027, sent: false,
        })),
      ],
    },
  };
}
async function ensureProgPlansClient() {
  if (state.progPlans) return state.progPlans;
  if (REMOTE || state.viewOnly) {
    state.progPlans = defaultProgPlansClient();
    return state.progPlans;
  }
  try {
    state.progPlans = await api('/api/prog-plans', { timeoutMs: 8000 });
  } catch {
    state.progPlans = defaultProgPlansClient();
  }
  return state.progPlans;
}
async function saveProgPlansPatch(patch) {
  if (REMOTE || state.viewOnly) { toast('Edit on the PC to update Programs.', true); return null; }
  const plans = await api('/api/prog-plans', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    timeoutMs: 8000,
  });
  state.progPlans = plans;
  return plans;
}

/** Long display names for Season 2025-2026 programs (BLZ→Balongzuo, CQ→Yuehao, Riverking→SAMS…). */
function histClientDisplay(client) {
  const raw = String(client || '').trim();
  if (!raw) return '—';
  const u = U(raw);
  if (/RIVERKING/i.test(u) || /(^|[^A-Z])SAMS([^A-Z]|$)/.test(u) || /LOF-SAMS|\bSM\b/.test(u)) return 'SAMS';
  if (/CCMAX|WUHAN\s*CCMAX/i.test(u)) return 'CCMAX';
  if (/QUPAI|FRESH\s*GO/i.test(u)) return 'Qupai';
  if (/KINGO|FLOURISH/i.test(u)) return 'Kingo';
  if (/XIANFENG/i.test(u)) return 'Xianfeng';
  if (/FAIKEE/i.test(u)) return 'Faikee';
  if (/FULLBLOOM/i.test(u)) return 'Fullbloom';
  if (/FRUTACLOUD/i.test(u)) return 'Frutacloud';
  if (/CMS\s*PLANET/i.test(u)) return 'CMS Planet';
  if (/QIN\s*GUO/i.test(u)) return 'Qin Guo';
  if (/YOGO/i.test(u)) return 'Yogo';
  if (/JUNLI/i.test(u)) return 'Junli';
  if (/HENGJING|\bHJ\b/i.test(u)) return 'Hengjing';
  if (/HUI\s*ZHAN/i.test(u)) return 'Hui Zhan';
  const m = /^(?:LOF|GSX|FRUIT\s*COLOU?R(?:\s+IMP(?:\s*&\s*EXP)?(?:\s+COMPANY)?(?:\s+LIMITED)?)?)\s*[-–]?\s*(.*)$/i.exec(raw);
  let sub = U((m ? m[1] : raw)).replace(/\s+/g, ' ').trim();
  if (!sub || /^(IMP|EXP|COMPANY|LIMITED)\b/.test(sub)) {
    if (isFC(raw) || /^FRUIT\s*COLOU?R/i.test(raw)) return 'Fruit Color';
  }
  const map = {
    SH: 'Shunfa', SHUNFA: 'Shunfa', SF: 'Shunfa',
    YH: 'Yuehao', YUEHAO: 'Yuehao', CQ: 'Yuehao',
    PS: 'Pengsheng', PENGSHENG: 'Pengsheng',
    BLZ: 'Balongzuo', BALONGZUO: 'Balongzuo', BALONGZHOU: 'Balongzuo',
    ZHX: 'Zhongxin', ZX: 'Zhongxin', ZHONGXIN: 'Zhongxin', ZHONGXING: 'Zhongxin',
    ZF: 'Zhixing', ZHXING: 'Zhixing',
    JL: 'Junli', JUNLI: 'Junli',
    HJ: 'Hengjing', HENGJING: 'Hengjing',
    CCMAX: 'CCMAX',
    SAMS: 'SAMS', SM: 'SAMS',
    FK: 'Faikee', FAIKEE: 'Faikee',
    YG: 'Yogo', YOGO: 'Yogo',
    KINGO: 'Kingo',
  };
  const compact = sub.replace(/\s+/g, '');
  if (map[sub] || map[compact]) return map[sub] || map[compact];
  for (const [k, v] of Object.entries(map)) {
    if (sub === k || compact === k || sub.startsWith(k + ' ') || compact.startsWith(k)) return v;
  }
  return sub || raw;
}

/** Nectarine kind: Flat (Cake), White flesh, or mix (counts in both). */
function nectProgramKind(c) {
  const sp = U(c.species);
  if (!/NECTAR|CAKE|PEACH|PLUM/.test(sp)) return null;
  if (/CAKE|FLAT/.test(sp) && !/PLUM|PEACH/.test(sp)) return { flat: true, wf: false, mix: false };
  if (/NECTAR/.test(sp) && /PEACH|PLUM/.test(sp)) return { flat: true, wf: true, mix: true };
  if (/NECTAR/.test(sp)) return { flat: false, wf: true, mix: false };
  return null;
}

function progWeekOf(c) {
  const e = etaEffectiveOf(c);
  return isISO(e) ? isoWeek(e) : null;
}
function progWeekKey(w) { return w ? `${w.y}-${String(w.w).padStart(2, '0')}` : ''; }

function renderProgTable(list, { title, note, showTargets } = {}) {
  const sea = xs => xs.filter(c => !isAir(c));
  const air = xs => xs.filter(isAir);
  // Group by display client; drop empty
  const byClient = new Map();
  for (const c of list) {
    const name = histClientDisplay(c.client);
    if (!byClient.has(name)) byClient.set(name, []);
    byClient.get(name).push(c);
  }
  const rows = [...byClient.entries()]
    .map(([name, cs]) => ({ name, list: cs, mix: cs.filter(x => x._progMix).length }))
    .filter(r => r.list.length)
    .sort((a, b) => b.list.length - a.list.length || a.name.localeCompare(b.name));

  const weeks = new Map();
  for (const c of list) {
    const w = progWeekOf(c);
    if (w) weeks.set(progWeekKey(w), { label: `W${w.w}`, y: w.y, w: w.w });
  }
  const cols = [...weeks.keys()].sort();
  const cellLabel = inW => {
    const nA = inW.filter(isAir).length, nM = inW.length - nA;
    const mix = inW.filter(c => c._progMix).length;
    const parts = [];
    if (nA) parts.push(`${nA}<span class="pg-am">A</span>`);
    if (nM) parts.push(`${nM}<span class="pg-am">M</span>`);
    let s = parts.join(' · ') || String(inW.length);
    if (mix) s += ` <small class="pg-mix">mix×${mix}</small>`;
    return s;
  };
  const cell = (xs, key) => {
    const inW = xs.filter(c => progWeekKey(progWeekOf(c)) === key);
    return inW.length
      ? `<td class="pg-n" data-tip="${esc(inW.map(c => `<div><b>${esc(c.vesselCode)}</b> · ${isAir(c) ? 'A' : 'M'}${c._progMix ? ' · MIX' : ''} · ${esc(c.containerNo || '')} · ETA ${fmt(etaEffectiveOf(c))} · ${esc(c.client || '')}</div>`).join(''))}">${cellLabel(inW)}</td>`
      : '<td class="pg-0">·</td>';
  };
  const totA = air(list).length, totM = sea(list).length;
  return `
    <div class="pg-sum"><b>${esc(title || '')}</b> · <b>${list.length}</b> cargos · <b>${totA}</b> Air (Cargos) · <b>${totM}</b> Maritime (Total FCL)${note ? ` · ${note}` : ''}</div>
    ${!rows.length ? '<div class="empty">No containers for this program.</div>' : `
    <div class="pg-wrap"><table class="pg">
      <thead><tr><th>Client</th>${cols.map(k => `<th>${weeks.get(k).label}<small>${weeks.get(k).y}</small></th>`).join('')}<th>Total Cargo</th><th>Total FCL</th></tr></thead>
      <tbody>${rows.map(r => `<tr>
        <th>${esc(r.name)}${r.mix ? ` <small class="pg-mix">mix×${r.mix}</small>` : ''}</th>
        ${cols.map(k => cell(r.list, k)).join('')}
        <td class="pg-t">${air(r.list).length}</td>
        <td class="pg-t">${sea(r.list).length}</td>
      </tr>`).join('')}</tbody>
      <tfoot><tr class="pg-total"><th>Total</th>${cols.map(k => cell(list, k)).join('')}
        <td class="pg-t">${totA}</td><td class="pg-t">${totM}</td></tr></tfoot>
    </table></div>`}
    <p class="dnote"><b>A</b> → Total Cargo (air) · <b>M</b> → Total FCL (maritime). Clients with 0 volume are hidden. Week = ETA week.</p>`;
}

/** Fruit Color / LOF / GSX clients for historical programs. */
function isHistProgramOffice(c) {
  const cl = String(c.client || '');
  return isOurOffice(cl) || /^GSX\b/i.test(cl) || isFC(cl);
}

function histProgramList(kind) {
  const all = (state.containers || []).filter(isHistProgramOffice);
  if (kind === 'cherry') return all.filter(c => /CHERR/i.test(c.species || '')).map(c => ({ ...c }));
  if (kind === 'nectFlat') {
    return all.map(c => {
      const k = nectProgramKind(c);
      if (!k || !k.flat) return null;
      return { ...c, _progMix: !!k.mix };
    }).filter(Boolean);
  }
  if (kind === 'nectWf') {
    return all.map(c => {
      const k = nectProgramKind(c);
      if (!k || !k.wf) return null;
      return { ...c, _progMix: !!k.mix };
    }).filter(Boolean);
  }
  if (kind === 'lemons') return all.filter(c => /LEMON/i.test(c.species || '')).map(c => ({ ...c }));
  if (kind === 'lemons2025') {
    return all.filter(c => /LEMON/i.test(c.species || '') && String(etaEffectiveOf(c) || '').startsWith('2025')).map(c => ({ ...c }));
  }
  if (kind === 'lemons2026') {
    return all.filter(c => /LEMON/i.test(c.species || '') && String(etaEffectiveOf(c) || '').startsWith('2026')).map(c => ({ ...c }));
  }
  if (kind === 'plums') return all.filter(c => /PLUM/i.test(c.species || '') && !/NECTAR/i.test(c.species || '')).map(c => ({ ...c }));
  if (kind === 'grapes') return all.filter(c => /GRAPE/i.test(c.species || '')).map(c => ({ ...c }));
  return [];
}

function renderHistPrograms() {
  const kinds = [
    ['cherry', 'Cherries'],
    ['nectWf', 'Nectarines WF'],
    ['nectFlat', 'Nectarines Flat'],
    ['lemons', 'Lemons'],
    ['plums', 'Sugar Plums'],
    ['grapes', 'Table Grapes'],
  ];
  if (!kinds.some(([k]) => k === state.progKind) && state.progKind !== 'lemons2025' && state.progKind !== 'lemons2026') {
    state.progKind = 'cherry';
  }
  const kind = state.progKind;
  let body = '';
  if (kind === 'lemons' || kind === 'lemons2025' || kind === 'lemons2026') {
    const sub = kind === 'lemons2025' ? 'lemons2025' : kind === 'lemons2026' ? 'lemons2026' : 'lemons';
    const tabs = `
      <div class="chips pg-lemon-tabs">
        <button type="button" class="chip ${sub === 'lemons' ? 'on' : ''}" data-progkind="lemons">All years</button>
        <button type="button" class="chip ${sub === 'lemons2025' ? 'on' : ''}" data-progkind="lemons2025">Season 2025</button>
        <button type="button" class="chip ${sub === 'lemons2026' ? 'on' : ''}" data-progkind="lemons2026">Season 2026</button>
      </div>`;
    const title = sub === 'lemons2025' ? 'Lemons · ETA 2025' : sub === 'lemons2026' ? 'Lemons · ETA 2026' : 'Lemons · all';
    body = tabs + renderProgTable(histProgramList(sub), { title, note: 'split by ETA year' });
  } else if (kind === 'nectFlat') {
    body = renderProgTable(histProgramList('nectFlat'), {
      title: 'Nectarines Flat (Cake)',
      note: 'mix (nectarine/peach or nectarine/plum) counted here and in WF',
    });
  } else if (kind === 'nectWf') {
    body = renderProgTable(histProgramList('nectWf'), {
      title: 'Nectarines White flesh',
      note: 'mix counted here and in Flat',
    });
  } else if (kind === 'plums') {
    body = renderProgTable(histProgramList('plums'), { title: 'Sugar Plums' });
  } else if (kind === 'grapes') {
    body = renderProgTable(histProgramList('grapes'), { title: 'Table Grapes' });
  } else {
    body = renderProgTable(histProgramList('cherry'), { title: 'Cherry Program 2025-2026' });
  }
  const mainOn = k => k === 'lemons' ? String(kind).startsWith('lemons') : kind === k;
  $('#progBody').innerHTML = `
    <div class="chips pg-kind-tabs">
      ${kinds.map(([k, lab]) => `<button type="button" class="chip ${mainOn(k) ? 'on' : ''}" data-progkind="${esc(k)}">${esc(lab)}</button>`).join('')}
    </div>
    ${body}`;
  fitProgram();
}

function renderCherryProgramLive() {
  // V20 · calendar = "LOF-CLIENT" plus sea containers of the program clients; only sea containers (FCL) count for the Program
  // V141 · JD planned weeks stay gray until a real LOF - JD (sea) covers that ETA week → teal + Program FCL
  // V143 · always show every PROGRAM client (incl. 0 FCL); JD planned count in Program FCL; JD last row
  const isLOF = c => /^LOF\b/i.test(c.client || '') && !!fcSub(c.client);
  const cherry = state.containers.filter(c => /CHERR/i.test(c.species || ''));
  const fc = cherry.filter(c => isLOF(c) || (isFC(c.client) && !isAir(c) && programClientOf(c)));
  const noClient = cherry.filter(c => isFC(c.client) && !isAir(c) && !programClientOf(c)).length;
  const sea = list => list.filter(c => !isAir(c)), air = list => list.filter(isAir);
  const weekOf = c => { const e = etaEffectiveOf(c); return isISO(e) ? isoWeek(e) : null; };
  const weeks = new Map();
  for (const c of fc) { const w = weekOf(c); if (w) weeks.set(`${w.y}-${String(w.w).padStart(2, '0')}`, { label: `W${w.w}`, y: w.y, w: w.w }); }
  for (const s of CHERRY_PLANNED_FCL) {
    const k = cherryPlanKey(s);
    if (!weeks.has(k)) weeks.set(k, { label: `W${s.week}`, y: s.year, w: s.week });
  }
  const cols = [...weeks.keys()].sort();
  const extra = [...new Set(fc.filter(c => !programClientOf(c)).map(c => fcSub(c.client)))].sort();
  const progMain = PROGRAM.filter(p => p.name !== 'JD');
  const progJd = PROGRAM.filter(p => p.name === 'JD');
  const rows = [
    ...progMain.map(p => ({ p, list: fc.filter(c => programClientOf(c) === p) })),
    ...extra.map(n => ({ p: { name: n, target: null, extra: 1 }, list: fc.filter(c => !programClientOf(c) && fcSub(c.client) === n) })),
    ...progJd.map(p => ({ p, list: fc.filter(c => programClientOf(c) === p) })),
  ].filter(r => r.list.length > 0 || r.p.target != null);
  const cellLabel = inW => {
    const nA = inW.filter(isAir).length, nM = inW.length - nA;
    const parts = [];
    if (nA) parts.push(`${nA}<span class="pg-am">A</span>`);
    if (nM) parts.push(`${nM}<span class="pg-am">M</span>`);
    return parts.join(' · ') || String(inW.length);
  };
  const cell = (list, key, clientName) => {
    const inW = list.filter(c => { const w = weekOf(c); return w && `${w.y}-${String(w.w).padStart(2, '0')}` === key; });
    const seaInW = inW.filter(c => !isAir(c));
    if (inW.length) {
      return `<td class="pg-n" data-tip="${esc(inW.map(c => `<div><b>Cod Nave ${esc(c.vesselCode)}</b> · ${isAir(c) ? 'A' : 'M'} · ${esc(c.containerNo || (isAir(c) ? 'Air' : ''))} · ETA ${fmt(etaEffectiveOf(c))}</div>`).join(''))}">${cellLabel(inW)}</td>`;
    }
    const planned = CHERRY_PLANNED_FCL.some(s => s.client === clientName && cherryPlanKey(s) === key);
    if (planned && !seaInW.length) {
      return `<td class="pg-plan pg-wait" title="Planned FCL for ${esc(clientName)} · assign LOF - ${esc(clientName)} in Tracking to fill">
        <span class="pg-plan-n">1<span class="pg-am">M</span></span>
        <span class="pg-plan-st">Programa</span>
      </td>`;
    }
    return '<td class="pg-0">·</td>';
  };
  const noEta = list => list.filter(c => !weekOf(c)).length;
  const plannedOpenFor = (clientName, list) => CHERRY_PLANNED_FCL.filter(s => {
    if (s.client !== clientName) return false;
    return !sea(list).some(c => {
      const w = weekOf(c);
      return w && `${w.y}-${String(w.w).padStart(2, '0')}` === cherryPlanKey(s);
    });
  }).length;
  // Program FCL = only real sea LOF/FC in Tracking (gray planned JD = idea, stays 0 until sent)
  const progNum = r => sea(r.list).length;
  const totalTarget = PROGRAM.reduce((a, p) => a + p.target, 0);
  const assigned = rows.filter(r => r.p.target).reduce((a, r) => a + progNum(r), 0);
  const jdPlannedLeft = plannedOpenFor('JD', rows.find(r => r.p.name === 'JD')?.list || []);
  return `
    <div class="pg-sum"><b>${assigned}</b> of <b>${totalTarget}</b> containers assigned · <b>${noClient}</b> Fruit Color cherry containers without a client yet${rows.some(r => r.p.extra && sea(r.list).length) ? ` · <b>${rows.filter(r => r.p.extra).reduce((a, r) => a + sea(r.list).length, 0)}</b> for other clients` : ''}${jdPlannedLeft ? ` · <b>${jdPlannedLeft}</b> JD planned FCL still gray` : ''} · week = ETA week</div>
    <div class="pg-wrap"><table class="pg">
      <thead><tr><th>Client</th>${cols.map(k => `<th>${weeks.get(k).label}<small>${weeks.get(k).y}</small></th>`).join('')}${rows.some(r => noEta(r.list)) ? '<th>No ETA</th>' : ''}<th>Total Cargo</th><th>Total FCL</th><th>Program FCL</th></tr></thead>
      <tbody>${rows.map(r => {
        const seaN = sea(r.list).length, n = progNum(r), t = r.p.target, pct = t ? Math.min(100, n / t * 100) : 0;
        return `<tr class="${t || r.p.extra ? '' : 'pg-un'}"><th><button type="button" class="pg-cli-name" data-pgclient="${esc(r.p.name)}" data-pgclientscope="cherry" title="Cherry manifesto · Containers / Aéreos">${esc(r.p.name)}</button></th>${cols.map(k => cell(r.list, k, r.p.name)).join('')}${rows.some(x => noEta(x.list)) ? `<td class="${noEta(r.list) ? 'pg-n' : 'pg-0'}">${noEta(r.list) || '·'}</td>` : ''}<td class="pg-t">${air(r.list).length}</td><td class="pg-t">${seaN}</td>
          <td class="pg-prog">${t ? `<span class="pg-frac ${n > t ? 'over' : n === t ? 'done' : ''}">${n}/${t}</span><span class="pg-bar"><i style="width:${pct}%"></i></span>` : ''}</td></tr>`;
      }).join('')}
      </tbody><tfoot><tr class="pg-gap"><td colspan="${cols.length + (rows.some(r => noEta(r.list)) ? 5 : 4)}"></td></tr><tr class="pg-total"><th>Total</th>${cols.map(k => cell(fc, k, '')).join('')}${rows.some(r => noEta(r.list)) ? `<td>${noEta(fc)}</td>` : ''}<td class="pg-t">${air(fc).length}</td><td class="pg-t">${sea(fc).length}</td><td class="pg-prog"><span class="pg-frac">${assigned}/${totalTarget}</span><span class="pg-bar"><i style="width:${Math.min(100, assigned / totalTarget * 100)}%"></i></span></td></tr></tfoot>
    </table></div>
    <p class="dnote"><b>A</b> = Air Cargo / <b>M</b> = FCL · All program clients stay visible. Gray JD cells = planned idea only (stay <b>0/5</b> in Program FCL); when Tracking has <b>LOF - JD</b> (maritime) with ETA in that week, the cell turns teal and counts in <b>Program FCL</b>.</p>
    <p class="dnote">A container counts for a client when its Client in Containers is "LOF - CLIENT" (assign it in Load Allocation; LOF = Fruit Color). Sea "FRUIT COLOR - CLIENT" still counts. Total FCL / Program FCL = sea containers actually in Tracking. Total Cargo = air cargoes. Click a number to see the Cod Nave of those containers.</p>
    <div class="pg-pay-row">
      <button type="button" class="btn hot" data-progpay="cherry">Detalles</button>
    </div>`;
}

/** Normalize client names for Flat/WF program matching (FrutaCloud ≈ Frutacloud ≈ LOF - FrutaCloud). */
function progNameKey(name) {
  return U(String(name || '').replace(/^(?:FRUIT\s*COLOU?R|LOF\b)\s*-?\s*/i, '')).replace(/\s+/g, '');
}
function progNamesMatch(a, b) {
  const x = progNameKey(a), y = progNameKey(b);
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
}

/** Pallets on a Tracking cargo (file list → Pallets field → default 20). */
function progPalletCount(c) {
  if (Array.isArray(c.palletList) && c.palletList.length) return c.palletList.length;
  const fromFile = num(c.palletsInFile);
  if (fromFile != null && fromFile > 0) return fromFile;
  return palletsOf(c);
}

/** Planned program grid (Flat Nectarines / White Flesh): gray until LOF in Tracking fills that ETA week (like Cherries). */
function renderPlannedProgram(kind, title) {
  const plans = state.progPlans || defaultProgPlansClient();
  const block = plans[kind] || defaultProgPlansClient()[kind];
  const slots = [...(block.slots || [])];
  const isLOF = c => /^LOF\b/i.test(c.client || '') && !!fcSub(c.client);
  const matchSp = c => {
    const k = nectProgramKind(c);
    if (!k) return false;
    return kind === 'flat' ? k.flat : k.wf;
  };
  const realAll = state.containers.filter(c => matchSp(c) && (isLOF(c) || isFC(c.client)));
  const weekOf = c => { const e = etaEffectiveOf(c); return isISO(e) ? isoWeek(e) : null; };
  const weekKeyOf = c => { const w = weekOf(c); return w ? `${w.y}-${String(w.w).padStart(2, '0')}` : ''; };
  const slotKey = s => `${s.year || 2027}-${String(s.week).padStart(2, '0')}`;
  const plannedTxt = s => s.planned || (s.plannedMin != null ? `${s.plannedMin}-${s.plannedMax}` : '1');
  const AIR_PAL_TARGET = '15-25'; // Shunfa / Junli season potential

  const plannedNames = [...new Set(slots.map(s => s.client || '—'))];
  const slotsByClient = new Map();
  for (const s of slots) {
    const name = s.client || '—';
    if (!slotsByClient.has(name)) slotsByClient.set(name, []);
    slotsByClient.get(name).push(s);
  }
  // unit:pallets = air pallets; otherwise sea FCL (container = M)
  const clientPallets = name => (slotsByClient.get(name) || []).some(s => s.unit === 'pallets');
  const realByClient = new Map();
  for (const c of realAll) {
    const sub = fcSub(c.client) || histClientDisplay(c.client);
    const planned = plannedNames.find(n => progNamesMatch(n, sub) || progNamesMatch(n, c.client));
    const name = planned || histClientDisplay(c.client) || sub || '—';
    // FCL clients: maritime only · pallet clients: air only
    if (clientPallets(name) ? !isAir(c) : isAir(c)) continue;
    if (!realByClient.has(name)) realByClient.set(name, []);
    realByClient.get(name).push(c);
  }
  const extraNames = [...realByClient.keys()].filter(n => !plannedNames.some(p => progNamesMatch(p, n))).sort();
  const rankName = n => /frutacloud/i.test(n || '') ? 0 : /supafresh/i.test(n || '') ? 1 : /shunfa/i.test(n || '') ? 2 : /junli/i.test(n || '') ? 3 : 9;
  const rowNames = [...plannedNames].sort((a, b) => rankName(a) - rankName(b) || a.localeCompare(b)).concat(extraNames);

  const weeks = new Map();
  for (const s of slots) {
    const k = slotKey(s);
    if (!weeks.has(k)) weeks.set(k, { label: `W${s.week}`, y: s.year || 2027, w: s.week });
  }
  for (const list of realByClient.values()) {
    for (const c of list) {
      const w = weekOf(c);
      if (!w) continue;
      const k = `${w.y}-${String(w.w).padStart(2, '0')}`;
      if (!weeks.has(k)) weeks.set(k, { label: `W${w.w}`, y: w.y, w: w.w });
    }
  }
  const weekKeys = [...weeks.keys()].sort();

  const realsFor = name => {
    const out = [];
    for (const [rn, cs] of realByClient) {
      if (progNamesMatch(rn, name)) for (const c of cs) if (!out.includes(c)) out.push(c);
    }
    return out;
  };
  const cell = (name, key) => {
    const pal = clientPallets(name);
    const inW = realsFor(name).filter(c => weekKeyOf(c) === key);
    if (inW.length) {
      if (pal) {
        const nPal = inW.reduce((a, c) => a + progPalletCount(c), 0);
        return `<td class="pg-n" data-tip="${esc(inW.map(c => `<div><b>Cod Nave ${esc(c.vesselCode)}</b> · Air · ${progPalletCount(c)} pallets · ETA ${fmt(etaEffectiveOf(c))} · ${esc(c.client || '')}</div>`).join(''))}">${nPal}<span class="pg-am">P</span></td>`;
      }
      return `<td class="pg-n" data-tip="${esc(inW.map(c => `<div><b>Cod Nave ${esc(c.vesselCode)}</b> · M (container) · ${esc(c.containerNo || '')} · ETA ${fmt(etaEffectiveOf(c))} · ${esc(c.client || '')}</div>`).join(''))}">${inW.length}<span class="pg-am">M</span></td>`;
    }
    const plannedHere = (slotsByClient.get(name) || []).filter(s => slotKey(s) === key);
    if (plannedHere.length) {
      if (pal) {
        const lab = plannedTxt(plannedHere[0]);
        return `<td class="pg-plan pg-wait" title="Planned ${esc(lab)} air pallets · assign LOF - ${esc(name)} air in Tracking (ETA this week) to fill">
          <span class="pg-plan-n">${esc(lab)}<span class="pg-am">P</span></span>
          <span class="pg-plan-st">Programa</span>
        </td>`;
      }
      return `<td class="pg-plan pg-wait" title="Planned FCL (container) · assign LOF - ${esc(name)} sea in Tracking (ETA this week) to fill">
        <span class="pg-plan-n">${plannedHere.length}<span class="pg-am">M</span></span>
        <span class="pg-plan-st">Programa</span>
      </td>`;
    }
    return '<td class="pg-0">·</td>';
  };

  // When several slots share a week (e.g. Supafresh W6×2), fill 1:1 with Tracking containers that week
  const slotFilled = s => {
    const name = s.client || '—';
    const k = slotKey(s);
    const sameWeek = (slotsByClient.get(name) || []).filter(x => slotKey(x) === k)
      .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    const idx = sameWeek.findIndex(x => x === s || (x.id != null && x.id === s.id));
    const have = realsFor(name).filter(c => weekKeyOf(c) === k).length;
    return idx >= 0 && have > idx;
  };
  const filledSlots = slots.filter(slotFilled).length;
  const stillGray = slots.length - filledSlots;
  const hasPal = slots.some(s => s.unit === 'pallets');
  const hasFcl = slots.some(s => s.unit !== 'pallets');
  const flatMode = kind === 'flat' && (hasPal || hasFcl);
  const sumNote = hasPal && hasFcl ? 'FCL + air pallets' : hasPal ? 'air pallets' : 'FCL';

  const totFclAll = rowNames.filter(n => !clientPallets(n)).reduce((a, n) => a + realsFor(n).length, 0);
  const totAirAll = rowNames.filter(n => clientPallets(n)).reduce((a, n) => a + realsFor(n).reduce((x, c) => x + progPalletCount(c), 0), 0);

  const buttons = flatMode
    ? `<button type="button" class="btn hot" data-progpay="flat" data-progfield="payment">Payment Conditions</button>
       <button type="button" class="btn hot" data-progpay="flat" data-progfield="details">Detalles</button>`
    : kind === 'cherry'
      ? `<button type="button" class="btn hot" data-progpay="cherry">Detalles</button>`
      : `<button type="button" class="btn hot" data-progpay="${esc(kind)}">Payment Conditions</button>`;

  return `
    <div class="pg-sum"><b>${esc(title)}</b> · <b>${slots.length}</b> planned (${esc(sumNote)}) · <b>${filledSlots}</b> filled from Tracking · <b>${stillGray}</b> still gray · week = ETA week</div>
    <div class="pg-wrap"><table class="pg pg-plan-table">
      <thead><tr><th>Client</th>${weekKeys.map(k => `<th>${weeks.get(k).label}<small>${weeks.get(k).y}</small></th>`).join('')}${flatMode ? '<th>Total FCL</th><th>Total Air</th><th>Total Program</th>' : '<th>Total FCL</th><th>Total Program</th>'}</tr></thead>
      <tbody>${rowNames.map(name => {
        const clientSlots = slotsByClient.get(name) || [];
        const list = realsFor(name);
        const pal = clientPallets(name);
        const nFcl = pal ? 0 : list.length;
        const nAir = pal ? list.reduce((a, c) => a + progPalletCount(c), 0) : 0;
        const filled = clientSlots.filter(slotFilled).length;
        // FCL: weeks filled / planned weeks · Air: real pallets / 15-25 potential
        const progLabel = pal
          ? `${nAir}/${AIR_PAL_TARGET}`
          : `${filled}/${clientSlots.length || 0}`;
        const progDone = pal ? nAir >= 15 : (clientSlots.length > 0 && filled >= clientSlots.length);
        const progOver = pal ? nAir > 25 : (clientSlots.length > 0 && filled > clientSlots.length);
        const pct = pal
          ? Math.min(100, nAir / 25 * 100)
          : (clientSlots.length ? Math.min(100, filled / clientSlots.length * 100) : 0);
        const tipScope = kind === 'flat' ? 'flat' : kind === 'wf' ? 'whiteFlesh' : 'cherry';
        const tipTitle = tipScope === 'flat' ? 'Flat Nectarines manifesto · Containers / Aéreos'
          : tipScope === 'whiteFlesh' ? 'White Flesh manifesto · Containers / Aéreos'
          : 'Cherry manifesto · Containers / Aéreos';
        if (flatMode) {
          return `<tr>
            <th><button type="button" class="pg-cli-name" data-pgclient="${esc(name)}" data-pgclientscope="${esc(tipScope)}" title="${esc(tipTitle)}">${esc(name)}</button></th>
            ${weekKeys.map(k => cell(name, k)).join('')}
            <td class="pg-t">${nFcl ? `${nFcl}<span class="pg-am">M</span>` : '·'}</td>
            <td class="pg-t">${nAir ? `${nAir}<span class="pg-am">P</span>` : (pal ? '0' : '·')}</td>
            <td class="pg-prog"><span class="pg-frac ${progOver ? 'over' : progDone ? 'done' : ''}">${progLabel}</span><span class="pg-bar"><i style="width:${pct}%"></i></span></td>
          </tr>`;
        }
        return `<tr>
          <th><button type="button" class="pg-cli-name" data-pgclient="${esc(name)}" data-pgclientscope="${esc(tipScope)}" title="${esc(tipTitle)}">${esc(name)}</button></th>
          ${weekKeys.map(k => cell(name, k)).join('')}
          <td class="pg-t">${nFcl || 0}</td>
          <td class="pg-prog"><span class="pg-frac ${progOver ? 'over' : progDone ? 'done' : ''}">${filled}/${clientSlots.length || 0}</span><span class="pg-bar"><i style="width:${pct}%"></i></span></td>
        </tr>`;
      }).join('')}</tbody>
      <tfoot><tr class="pg-total"><th>Total</th>
        ${weekKeys.map(k => {
          const parts = [];
          const fclN = rowNames.filter(n => !clientPallets(n)).reduce((a, n) => a + realsFor(n).filter(c => weekKeyOf(c) === k).length, 0);
          const palN = rowNames.filter(n => clientPallets(n)).reduce((a, n) => a + realsFor(n).filter(c => weekKeyOf(c) === k).reduce((x, c) => x + progPalletCount(c), 0), 0);
          if (fclN) parts.push(`${fclN}<span class="pg-am">M</span>`);
          if (palN) parts.push(`${palN}<span class="pg-am">P</span>`);
          if (parts.length) return `<td class="pg-t">${parts.join(' · ')}</td>`;
          const planSlots = slots.filter(s => slotKey(s) === k);
          if (!planSlots.length) return '<td class="pg-0">·</td>';
          const planParts = [];
          const fclPlan = planSlots.filter(s => s.unit !== 'pallets').length;
          const palSlot = planSlots.find(s => s.unit === 'pallets');
          if (fclPlan) planParts.push(`${fclPlan}<span class="pg-am">M</span>`);
          if (palSlot) planParts.push(`${esc(plannedTxt(palSlot))}<span class="pg-am">P</span>`);
          return `<td class="pg-t pg-plan-foot">${planParts.join(' · ') || '·'}</td>`;
        }).join('')}
        ${flatMode
          ? `<td class="pg-t">${totFclAll ? `${totFclAll}<span class="pg-am">M</span>` : '·'}</td>
             <td class="pg-t">${totAirAll ? `${totAirAll}<span class="pg-am">P</span>` : '0'}</td>
             <td class="pg-prog"><span class="pg-frac">${filledSlots}/${slots.length}</span><span class="pg-bar"><i style="width:${slots.length ? Math.min(100, filledSlots / slots.length * 100) : 0}%"></i></span></td>`
          : `<td class="pg-t">${totFclAll}</td>
             <td class="pg-prog"><span class="pg-frac">${filledSlots}/${slots.length}</span><span class="pg-bar"><i style="width:${slots.length ? Math.min(100, filledSlots / slots.length * 100) : 0}%"></i></span></td>`}
      </tr></tfoot>
    </table></div>
    <p class="dnote">${kind === 'flat'
      ? '<b>M</b> = sea container (FCL) · <b>P</b> = air pallets. <b>FrutaCloud / Supafresh</b> = FCL. <b>Shunfa / Junli</b> = <b>3-5</b> air pallets/week (potential <b>15-25</b> total). Gray = idea only. Teal when Tracking has matching <b>LOF - Client</b> (e.g. <b>LOF - SUPAFRESH</b>) with ETA that week.'
      : 'Gray = planned idea only (Total Program stays <b>0</b>). <b>Supafresh</b> = 1 FCL/week W3–W7. When you assign <b>LOF - SUPAFRESH</b> (maritime) in Tracking with ETA in that week, the cell turns teal and counts.'}</p>
    <div class="pg-pay-row">${buttons}</div>`;
}

function openProgPaymentDlg(kind, field = 'payment') {
  const plans = state.progPlans || defaultProgPlansClient();
  const block = plans[kind] || defaultProgPlansClient()[kind];
  const useDetails = field === 'details' || (kind === 'cherry' && field !== 'payment');
  const storeKey = useDetails && kind === 'flat' ? 'details' : (kind === 'cherry' ? 'payment' : field === 'details' ? 'details' : 'payment');
  document.querySelectorAll('.pg-pay-dlg').forEach(el => el.remove());
  const titles = {
    cherry: 'Detalles · Cherries',
    flat_payment: 'Payment Conditions · Flat Nectarines',
    flat_details: 'Detalles · Flat Nectarines',
    wf: 'Payment Conditions · White Flesh',
  };
  const titleKey = kind === 'flat' ? (storeKey === 'details' ? 'flat_details' : 'flat_payment') : kind;
  const lab = storeKey === 'details' || kind === 'cherry' ? 'Detalles' : 'Conditions';
  const text = storeKey === 'details' ? (block.details || '') : (block.payment || '');
  const box = document.createElement('div');
  box.className = 'dlg-wrap pg-pay-dlg';
  box.innerHTML = `<div class="dlg" role="dialog" aria-labelledby="pgPayHead">
    <b class="dlg-title" id="pgPayHead">${esc(titles[titleKey] || 'Notes')}</b>
    <label class="dnote" for="pgPayText">${esc(lab)}</label>
    <textarea id="pgPayText" class="notes pg-pay-text" rows="10">${esc(text)}</textarea>
    <div class="dlg-foot">
      <button type="button" class="btn ghost" data-pgpayclose="1">Cancel</button>
      <button type="button" class="btn hot" data-pgpaysave="${esc(kind)}" data-progfield="${esc(storeKey)}">Save</button>
    </div>
  </div>`;
  document.body.appendChild(box);
  box.addEventListener('click', e => { if (e.target === box) box.remove(); });
  $('#pgPayText')?.focus();
}

function renderProgram() {
  if (isHistSeason()) { renderHistPrograms(); return; }
  if (!['cherry', 'flat', 'wf'].includes(state.progKind)) state.progKind = 'cherry';
  const title = $('#progTitle');
  if (title) {
    title.textContent = state.progKind === 'flat' ? 'FLAT NECTARINES'
      : state.progKind === 'wf' ? 'WHITE FLESH'
      : 'CHERRIES PROGRAM';
  }
  const tabs = `<div class="chips pg-kind-tabs">
    <button type="button" class="chip ${state.progKind === 'cherry' ? 'on' : ''}" data-progkind="cherry">Cherries</button>
    <button type="button" class="chip ${state.progKind === 'flat' ? 'on' : ''}" data-progkind="flat">Flat Nectarines</button>
    <button type="button" class="chip ${state.progKind === 'wf' ? 'on' : ''}" data-progkind="wf">White Flesh</button>
  </div>`;
  if (!state.progPlans && !REMOTE) {
    $('#progBody').innerHTML = `${tabs}<div class="empty">Loading program…</div>`;
    ensureProgPlansClient().then(() => renderProgram()).catch(e => {
      $('#progBody').innerHTML = `${tabs}<div class="empty">${esc(e.message)}</div>`;
    });
    return;
  }
  let body = '';
  if (state.progKind === 'flat') body = renderPlannedProgram('flat', 'Flat Nectarines');
  else if (state.progKind === 'wf') body = renderPlannedProgram('wf', 'White Flesh');
  else body = renderCherryProgramLive();
  $('#progBody').innerHTML = tabs + body;
  fitProgram();
}

// ---------- Volumes (Season 2025-2026) ----------
const VOL_SPECIES = [
  ['Cherries', 'Cherries'],
  ['WF', 'WF'],
  ['Flat', 'Flat'],
  ['Peaches', 'Peaches'],
  ['Table Grapes', 'Table Grapes'],
  ['Plums', 'Plums'],
];
function renderVolumes() {
  const body = $('#volBody'); if (!body) return;
  if (!isHistSeason()) {
    body.innerHTML = '<div class="empty">Volumes is available in Season 2025-2026.</div>';
    return;
  }
  const data = state.seasonData;
  if (!data?.volumes) {
    body.innerHTML = '<div class="empty">Loading volumes…</div>';
    ensureSeason2025().then(() => renderVolumes()).catch(e => {
      body.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    });
    return;
  }
  const sp = state.volSpecies || 'Cherries';
  const tt = state.volTransport || 'ALL';
  const block = data.volumes[sp]?.[tt] || { weeks: [], rows: [] };
  const weeks = block.weeks || [];
  const rows = block.rows || [];
  const fclMap = (data.boxesPerFcl && typeof data.boxesPerFcl === 'object')
    ? data.boxesPerFcl
    : { Cherries: 3680, WF: 2560, Flat: 2400, Peaches: 2400, 'Table Grapes': 2400, Plums: 2400 };
  const fclDiv = Number(fclMap[sp]) || 2400;
  const showFcl = tt !== 'A';
  const weekTotals = weeks.map(w => rows.reduce((a, r) => a + (r.cells[w] || 0), 0));
  const grand = rows.reduce((a, r) => a + (r.total || 0), 0);
  const fclCell = n => (n ? (n / fclDiv) : 0);
  const fmtN = n => n ? Math.round(n).toLocaleString('en-US') : '';
  const fmtFcl = n => n ? (Math.round(n * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '';

  body.innerHTML = `
    <div class="vol-tools">
      <div class="chips vol-sp">
        ${VOL_SPECIES.map(([k, lab]) => `<button type="button" class="chip ${sp === k ? 'on' : ''}" data-volsp="${esc(k)}">${esc(lab)}</button>`).join('')}
      </div>
      <div class="chips vol-tt">
        <b>Transport</b>
        <button type="button" class="chip ${tt === 'ALL' ? 'on' : ''}" data-voltt="ALL">Both</button>
        <button type="button" class="chip ${tt === 'M' ? 'on' : ''}" data-voltt="M">Maritime</button>
        <button type="button" class="chip ${tt === 'A' ? 'on' : ''}" data-voltt="A">Air</button>
      </div>
    </div>
    <p class="mkt-note">${esc(sp)} · ${tt === 'ALL' ? 'Both transports' : tt === 'M' ? 'Maritime' : 'Air'} · boxes by Semana Arribo · varieties ordered by first volume (W44→).</p>
    <div class="vol-wrap">
      <table class="vol-table">
        <thead><tr><th>Variety</th>${weeks.map(w => `<th class="num">W${esc(w)}</th>`).join('')}<th class="num">Total</th></tr></thead>
        <tbody>
          ${rows.length ? rows.map(r => `<tr>
            <th>${esc(r.variety)}</th>
            ${weeks.map(w => `<td class="num">${fmtN(r.cells[w] || 0)}</td>`).join('')}
            <td class="num"><b>${fmtN(r.total)}</b></td>
          </tr>`).join('') : `<tr><td colspan="${weeks.length + 2}" class="dnote">No boxes for this filter.</td></tr>`}
        </tbody>
        <tfoot>
          <tr class="vol-total"><th>Grand Total</th>${weekTotals.map(n => `<td class="num"><b>${fmtN(n)}</b></td>`).join('')}<td class="num"><b>${fmtN(grand)}</b></td></tr>
          ${showFcl ? `<tr class="vol-fcl"><th>FCL <small>(÷${fclDiv})</small></th>${weekTotals.map(n => `<td class="num">${fmtFcl(fclCell(n))}</td>`).join('')}<td class="num"><b>${fmtFcl(fclCell(grand))}</b></td></tr>` : ''}
        </tfoot>
      </table>
    </div>
    ${!showFcl ? '<p class="dnote">FCL row hidden for Air (cargoes, not containers).</p>' : `<p class="dnote">FCL = boxes ÷ ${fclDiv} for ${esc(sp)} (from DESPACHOS pivot: Cherries 3680 · WF 2560 · Flat/Peaches/Grapes/Plums 2400).</p>`}`;
}

// ---------- Load Allocation ----------
// V140 · Load Allocation: pick 1–4 vessels (no This load / Past ships). dig = { dim, value }
// V236 · view: classic (list) | manifest (Manifesto Pobre/Normal/Premium + Nectarines cards)
// V291 · Program strip under Manifest + up to 4 vessels side by side
state.adj = { ships: [], key: null, dig: null, q: '', view: 'classic', progOpen: false };
const ADJ_MAX_SHIPS = 4;
const ADJ_DIG_DIMS = [
  ['species', 'Species'], ['variety', 'Variety'], ['label', 'Label'], ['size', 'Size'],
  ['grower', 'Grower'], ['packType', 'Packing Type'], ['packaging', 'Cod. Envop'],
  ['plant', 'Packing Name'], ['category', 'Category'], ['netWeight', 'Net Weight'],
];
/** Fruit lines for Load Allocation dig-in (Despachos combos + growers/plants from pallets when present). */
function adjFruitLines(c) {
  const lines = Object.entries(c.combos || {}).filter(([k]) => k.startsWith('v2|')).map(([k, boxes]) => {
    const [, species, variety, netWeight, packType, label, size, category] = k.split('|');
    return { species: U(species), variety: U(variety), netWeight: U(netWeight), packType: U(packType), label: U(label), size: U(size), category: U(category), packaging: '', plant: '', grower: '', boxes };
  });
  // Enrich with grower from pallet rows when available (one line per pallet×size)
  if (c.palletList?.length) {
    const out = [];
    const topKey = (obj) => {
      const e = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
      return e.length ? U(e[0][0]) : '';
    };
    for (const p of c.palletList) {
      const grower = topKey(p.by?.grower);
      const packType = topKey(p.by?.packType) || '';
      const variety = U(p.variety) || topKey(p.by?.variety);
      const label = U(p.label) || topKey(p.by?.label);
      const sizes = Object.keys(p.by?.size || {}).length
        ? Object.entries(p.by.size)
        : [[U((p.sizes && p.sizes[0]) || ''), p.boxes || 0]];
      for (const [sz, n] of sizes) {
        if (!n) continue;
        out.push({
          species: U(p.species), variety, label, size: U(sz), grower, packType,
          packaging: '', plant: '', category: '', netWeight: '', boxes: n,
        });
      }
    }
    if (out.length) return out;
  }
  // Attach packaging / plant shares from breakdown onto combo lines (same proportions)
  if (!lines.length) return lines;
  const plantEntries = Object.entries(c.breakdown?.plant || {});
  const packEntries = Object.entries(c.breakdown?.packaging || {});
  if (!plantEntries.length && !packEntries.length) return lines;
  return lines.map(l => {
    const plant = plantEntries.length === 1 ? plantEntries[0][0] : '';
    const packaging = packEntries.length === 1 ? packEntries[0][0] : '';
    return { ...l, plant: U(plant), packaging: U(packaging) };
  });
}
function adjDigDetail(c, dim, value) {
  const uv = U(value);
  const lines = adjFruitLines(c).filter(l => U(l[dim]) === uv);
  // Fallback: if dig dim is grower/plant/packaging and lines lack it, filter via breakdown-only card of others from full container
  let used = lines, total = lines.reduce((a, l) => a + l.boxes, 0);
  if (!total && c.breakdown?.[dim]?.[value] != null) {
    // no line-level match (e.g. plant not on combos): show whole-container other dims is wrong — show note
    total = c.breakdown[dim][value];
    used = [];
  }
  const cards = ADJ_DIG_DIMS.filter(([k]) => k !== dim).map(([k, t]) => {
    const map = {};
    if (used.length) {
      for (const l of used) {
        const key = l[k] || '—';
        map[key] = (map[key] || 0) + l.boxes;
      }
    } else if (c.breakdown?.[k]) {
      // approximate: scale full breakdown to the share of this value
      const share = (c.totalBoxes || 0) ? total / c.totalBoxes : 0;
      for (const [name, n] of Object.entries(c.breakdown[k])) map[name] = Math.round(n * share);
    }
    const entries = Object.entries(map).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    if (!entries.length) return '';
    const body = entries.length === 1
      ? `<div class="adj-single">✓ ${esc(entries[0][0])} <small>${fmtBoxes(entries[0][1])}</small></div>`
      : entries.map(([name, n], i) => `<div class="adj-bar"><div class="adj-meta"><span>${esc(name)}</span><span><small>${fmtBoxes(n)}</small> ${total ? Math.round(n / total * 1000) / 10 : 0}%</span></div><div class="adj-track"><i class="ac${i % 8}" style="width:${total ? (n / total * 100) : 0}%"></i></div></div>`).join('');
    return `<div class="adj-card"><div class="adj-ch"><span>${t}</span><small>${fmtBoxes(entries.reduce((a, [, n]) => a + n, 0))} boxes</small></div><div class="adj-cb">${body}</div></div>`;
  }).filter(Boolean).join('');
  const dimTitle = ADJ_DIG_DIMS.find(([k]) => k === dim)?.[1] || dim;
  return `<div class="adj-dig">
    <div class="adj-ch"><span>🔎 ${esc(dimTitle)}: <b>${esc(value)}</b></span>
      <button type="button" class="btn ghost" data-adjdigclose>Close</button></div>
    <div class="dnote">${fmtBoxes(total)} boxes with this ${esc(dimTitle.toLowerCase())} in Cod Nave ${esc(c.vesselCode)}.</div>
    <div class="adj-grid">${cards || '<div class="dnote">No further breakdown for this value.</div>'}</div>
  </div>`;
}
/** All Fruit Color / LOF vessels for Load Allocation, sorted by earliest ETA (oldest first). */
function adjVesselCatalog() {
  const allFc = state.containers.filter(c => isOurOffice(c.client));
  const by = new Map();
  for (const c of allFc) {
    const name = c.vesselName || '—';
    if (!by.has(name)) by.set(name, { name, list: [], eta: null, port: '' });
    const g = by.get(name);
    g.list.push(c);
    const e = etaEffectiveOf(c);
    if (isISO(e) && (!g.eta || e < g.eta)) g.eta = e;
    if (!g.port && String(c.port || '').trim()) g.port = String(c.port).trim();
  }
  return [...by.values()].sort((a, b) => {
    if (a.eta && b.eta) return a.eta.localeCompare(b.eta);
    if (a.eta) return -1;
    if (b.eta) return 1;
    return a.name.localeCompare(b.name);
  });
}
/** Searchable text for a Load Allocation container (codes, fruit, growers…). */
function adjContainerHay(c) {
  const bits = [
    c.vesselCode, c.containerNo, c.vesselName, c.client, c.port, c.species,
    c.mainVariety, c.mainLabel, c.etd, etaEffectiveOf(c),
  ];
  const b = c.breakdown || {};
  for (const k of ['species', 'variety', 'label', 'size', 'grower', 'packaging', 'plant', 'category', 'packType']) {
    for (const name of Object.keys(b[k] || {})) bits.push(name);
  }
  if (Array.isArray(c.palletList)) {
    for (const p of c.palletList) {
      bits.push(p.n, p.variety, p.label);
      for (const dim of Object.values(p.by || {})) for (const name of Object.keys(dim || {})) bits.push(name);
    }
  }
  return U(bits.filter(Boolean).join(' '));
}

/** Share of boxes in a breakdown matching pred (0–1). */
function adjBdShare(bd, pred) {
  const entries = Object.entries(bd || {});
  const total = entries.reduce((a, [, n]) => a + (Number(n) || 0), 0);
  if (!total) return 0;
  return entries.filter(([k]) => pred(U(k))).reduce((a, [, n]) => a + (Number(n) || 0), 0) / total;
}
/**
 * Size family: any D/DD/… suffix is the same calibre.
 * XL / XLD / XLDD → XL · L / LD / LDD → L · 2J / 2JD / 2JDD → 2J · J / JD / JDD → J
 */
function adjSizeFamily(sz) {
  const s = U(sz).replace(/\s+/g, '');
  const m = s.match(/^(X?L|\d*J)D*$/i);
  return m ? m[1].toUpperCase() : s;
}
/** Names that accumulate ≥50% of boxes (max 3), largest first. */
function adjTop50(bd) {
  const entries = Object.entries(bd || {}).map(([k, n]) => [k, Number(n) || 0]).filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((a, [, n]) => a + n, 0) || 1;
  const out = [];
  let acc = 0;
  for (const [name, n] of entries) {
    out.push(name);
    acc += n;
    if (acc / total >= 0.5 || out.length >= 3) break;
  }
  return out;
}
function adjIsNectarine(c) {
  if (/NECTAR/i.test(c.species || '')) return true;
  return adjBdShare(c.breakdown?.species, k => /NECTAR/.test(k)) > 0.5;
}
/** Flat Nectarines: variety name starts with Cake (any Cake… share or top variety). */
function adjIsCakeVariety(name) {
  return /^CAKE\b/.test(U(name)) || U(name).startsWith('CAKE');
}
function adjIsFlatNectarine(c) {
  if (!adjIsNectarine(c)) return false;
  const cakeShare = adjBdShare(c.breakdown?.variety, k => adjIsCakeVariety(k));
  if (cakeShare > 0.5) return true;
  if (adjIsCakeVariety(c.mainVariety || '')) return true;
  const top = Object.entries(c.breakdown?.variety || {}).sort((a, b) => b[1] - a[1])[0];
  return !!(top && adjIsCakeVariety(top[0]));
}
/** Unassigned columns L→R: Cherry Pobre · Normal · Premium · Flat · White Flesh */
const ADJ_MANIFEST = [
  { id: 'pobre', title: 'Cherry - Manifesto Pobre', cls: 'pobre' },
  { id: 'normal', title: 'Cherry - Manifesto Normal', cls: 'normal' },
  { id: 'premium', title: 'Cherry - Manifesto Premium', cls: 'premium' },
  { id: 'flat', title: 'Flat Nectarines', cls: 'flat' },
  { id: 'whiteFlesh', title: 'White Flesh Nectarines', cls: 'whiteFlesh' },
];
/** Sort under each client: Premium → Normal → Pobre → Flat → White Flesh */
const ADJ_MANIFEST_ORDER = { premium: 0, normal: 1, pobre: 2, flat: 3, whiteFlesh: 4 };
/**
 * V240 · Manifest quality ladder (one Cod Nave = one container of fruit).
 *
 * Labels: Qilin = best (can be Premium) · Qidu = mid (max Normal) · Generica = poor.
 * Calibres: any D/DD suffix counts as the same family (XL=XLD=XLDD, L=LD=LDD, 2J=2JD…).
 *   2J+ = good · J = mid/Normal · L/XL families = poor.
 * Huelpack/Frusal >50%:
 *   + Qilin >50% → Normal · + Qidu >50% → Pobre · + L/XL >50% → Pobre · else Pobre.
 * Varieties: Santina/Lapins = good · Regina/Sweet Aryana/Sweet Lorenz = weaker (Normal).
 */
function adjManifestShares(c) {
  const size = c.breakdown?.size || {};
  const plant = c.breakdown?.plant || {};
  const label = c.breakdown?.label || {};
  const variety = c.breakdown?.variety || {};
  return {
    badCal: adjBdShare(size, k => { const f = adjSizeFamily(k); return f === 'L' || f === 'XL'; }),
    calJ: adjBdShare(size, k => adjSizeFamily(k) === 'J'),
    goodCal: adjBdShare(size, k => ['2J', '3J', '4J', '5J'].includes(adjSizeFamily(k))),
    hf: adjBdShare(plant, k => /HUELPACK|FRUSAL/.test(k)),
    gen: adjBdShare(label, k => /GENERICA|GEN[EÉ]RICA|^GEN\b/.test(k)),
    qidu: adjBdShare(label, k => /QIDU/.test(k)),
    qilin: adjBdShare(label, k => /QILIN/.test(k)),
    goodVar: adjBdShare(variety, k => /SANTINA|LAPINS/.test(k)),
    midVar: adjBdShare(variety, k => /REGINA|SWEET\s*ARYANA|SWEET\s*LORENZ/.test(k)),
    sweetAryana: adjBdShare(variety, k => /SWEET\s*ARYANA/.test(k)),
  };
}
function adjManifestKind(c) {
  if (adjIsNectarine(c)) return adjIsFlatNectarine(c) ? 'flat' : 'whiteFlesh';
  const s = adjManifestShares(c);

  // --- Hard poor ---
  if (s.gen > 0.5) return 'pobre';

  // Huelpack / Frusal >50%
  if (s.hf > 0.5) {
    if (s.badCal > 0.5) return 'pobre'; // HF + L/XL (all D variants)
    if (s.qidu > 0.5) return 'pobre';   // HF + Qidu
    if (s.qilin > 0.5) return 'normal'; // HF + Qilin
    return 'pobre';
  }

  // Qilin ~50% + Qidu ~50% → Normal, unless Sweet Aryana >50% → Pobre
  if (s.qilin >= 0.4 && s.qidu >= 0.4) {
    if (s.sweetAryana > 0.5) return 'pobre';
    return 'normal';
  }

  // L/XL family sum >50% (incl LD/XLD/XLDD…) → Pobre, but Qilin >50% → Normal
  if (s.badCal > 0.5) {
    if (s.qilin > 0.5) return 'normal';
    return 'pobre';
  }

  // Qidu >50% → cannot be Premium → Normal
  if (s.qidu > 0.5) return 'normal';

  // Mid varieties >50% → max Normal
  if (s.midVar > 0.5) return 'normal';

  // J dominant → Normal
  if (s.calJ > 0.5 && s.goodCal <= 0.5) return 'normal';

  // Premium path: Qilin and/or 2J+ , no Qidu/Generica/HF/L–XL/mid-var blockers
  if (s.qidu <= 0.5 && s.gen <= 0.5 && s.hf <= 0.5 && s.badCal <= 0.5 && s.midVar <= 0.5) {
    if (s.qilin > 0.5 || s.goodCal > 0.5) return 'premium';
    if (s.goodVar > 0.5 && (s.qilin > 0 || s.goodCal > 0)) return 'premium';
  }

  if (s.qilin > 0.5 && s.qidu <= 0.5 && s.gen <= 0.5 && s.hf <= 0.5 && s.badCal <= 0.5) {
    return 'premium';
  }

  return 'normal';
}
/**
 * Counts manifesto kinds for a LOF/FC client across ALL vessels.
 * opts.transport: 'sea' | 'air' · opts.scope: 'cherry' | 'flat' | 'whiteFlesh' | 'all'
 * Cherry window never mixes nectarines; Flat / White Flesh only their own kind.
 */
function adjClientManifestCounts(clientName, opts = {}) {
  const want = U(String(clientName || '').replace(/^(?:FRUIT\s*COLOU?R|LOF\b)\s*-?\s*/i, ''));
  const transport = opts.transport === 'air' ? 'air' : 'sea';
  const scope = opts.scope || 'all';
  const counts = { pobre: 0, normal: 0, premium: 0, flat: 0, whiteFlesh: 0, total: 0 };
  if (!want) return counts;
  for (const c of state.containers || []) {
    if (!isOurOffice(c.client)) continue;
    if (U(fcSub(c.client)) !== want) continue;
    if (transport === 'sea' && isAir(c)) continue;
    if (transport === 'air' && !isAir(c)) continue;
    const k = adjManifestKind(c);
    if (scope === 'cherry' && (k === 'flat' || k === 'whiteFlesh')) continue;
    if (scope === 'flat' && k !== 'flat') continue;
    if (scope === 'whiteFlesh' && k !== 'whiteFlesh') continue;
    if (counts[k] != null) counts[k]++;
    counts.total++;
  }
  return counts;
}
function adjClientManifestTipHTML(clientName, opts = {}) {
  const transport = opts.transport === 'air' ? 'air' : 'sea';
  const scope = opts.scope || 'all';
  const n = adjClientManifestCounts(clientName, { transport, scope });
  const label = id => ADJ_MANIFEST.find(m => m.id === id)?.title || id;
  const unit = transport === 'air' ? (n.total === 1 ? 'air cargo' : 'air cargoes') : (n.total === 1 ? 'container' : 'containers');
  const rows = [];
  if (scope === 'cherry' || scope === 'all') {
    rows.push(`<div class="adj-cli-tip-row pobre"><span>${esc(label('pobre'))}</span><b>${n.pobre}</b></div>`);
    rows.push(`<div class="adj-cli-tip-row normal"><span>${esc(label('normal'))}</span><b>${n.normal}</b></div>`);
    rows.push(`<div class="adj-cli-tip-row premium"><span>${esc(label('premium'))}</span><b>${n.premium}</b></div>`);
  }
  if (scope === 'flat' || (scope === 'all' && n.flat)) {
    rows.push(`<div class="adj-cli-tip-row flat"><span>${esc(label('flat'))}</span><b>${n.flat}</b></div>`);
  }
  if (scope === 'whiteFlesh' || (scope === 'all' && n.whiteFlesh)) {
    rows.push(`<div class="adj-cli-tip-row whiteFlesh"><span>${esc(label('whiteFlesh'))}</span><b>${n.whiteFlesh}</b></div>`);
  }
  return `<div class="adj-cli-tip" data-cli-tip-client="${esc(clientName)}" data-cli-tip-scope="${esc(scope)}">
    <b>${esc(clientName)}</b>
    <div class="adj-cli-tip-tabs" role="tablist" aria-label="Sea or air">
      <button type="button" class="adj-cli-tip-tab ${transport === 'sea' ? 'on' : ''}" data-cli-tip-tr="sea" role="tab" aria-selected="${transport === 'sea'}">Containers</button>
      <button type="button" class="adj-cli-tip-tab ${transport === 'air' ? 'on' : ''}" data-cli-tip-tr="air" role="tab" aria-selected="${transport === 'air'}">Aéreos</button>
    </div>
    <span class="adj-cli-tip-sum">all vessels · <b>${n.total}</b> ${esc(unit)}</span>
    ${rows.join('')}
  </div>`;
}
function showClientManifestTip(anchor, clientName, opts = {}) {
  let tip = $('#pgTip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'pgTip'; tip.className = 'pg-tip pinned'; document.body.appendChild(tip); }
  tip.classList.add('pinned');
  tip.innerHTML = `<button type="button" class="pg-tip-x" aria-label="Close">×</button>${adjClientManifestTipHTML(clientName, opts)}`;
  tip.hidden = false;
  if (opts.keepPos) return;
  if (!anchor) return;
  const r = anchor.getBoundingClientRect();
  tip.style.left = Math.min(r.left, innerWidth - Math.max(tip.offsetWidth, 240) - 10) + 'px';
  tip.style.top = (r.bottom + 6) + 'px';
}
function adjManifestSummary(c) {
  const sizes = adjTop50(c.breakdown?.size);
  const vars = adjTop50(c.breakdown?.variety);
  const labels = adjTop50(c.breakdown?.label);
  const plants = adjTop50(c.breakdown?.plant);
  return {
    sizes,
    varieties: vars,
    labels: labels.length ? labels : (c.mainLabel ? [String(c.mainLabel)] : []),
    packingHouse: plants,
    kind: adjManifestKind(c),
  };
}
function adjClientOptions(assigned) {
  const names = [...new Set([
    ...PROGRAM.map(p => p.name),
    ...state.containers.filter(x => isOurOffice(x.client) && fcSub(x.client) && !programClientOf(x)).map(x => fcSub(x.client)).sort(),
  ])];
  return `<option value="">→ Assign client</option>
    ${names.map(n => `<option ${n === assigned ? 'selected' : ''}>${esc(n)}</option>`).join('')}
    <option value="__new">New client… (type the name)</option>`;
}
/** Detail panel (specs + assign) shared by classic + manifesto views. */
function adjDetailHTML(c) {
  if (!c) return '';
  const assigned = fcSub(c.client);
  const dig = state.adj.dig ? adjDigDetail(c, state.adj.dig.dim, state.adj.dig.value) : '';
  const card = (title, obj, total, dim) => {
    const e = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
    const on = state.adj.dig && state.adj.dig.dim === dim ? state.adj.dig.value : null;
    const row = (k, n, i) => `<button type="button" class="adj-bar adj-digbtn ${on === k ? 'on' : ''}" data-adjdim="${esc(dim)}" data-adjval="${esc(k)}" title="Click to see what this ${esc(title.toLowerCase())} contains">
      <div class="adj-meta"><span>${e.length === 1 ? '✓ ' : ''}${esc(k)}</span><span><small>${fmtBoxes(n)}</small> ${Math.round(n / (total || 1) * 1000) / 10}%</span></div>
      <div class="adj-track"><i class="ac${i % 8}" style="width:${n / (total || 1) * 100}%"></i></div></button>`;
    const body = !e.length ? '<div class="dnote">—</div>' : e.map(([k, n], i) => row(k, n, i)).join('');
    return `<div class="adj-card"><div class="adj-ch"><span>${title}</span><small>${fmtBoxes(total || 0)} boxes</small></div><div class="adj-cb">${body}</div></div>`;
  };
  return `
    <div class="adj-head">
      <div><div class="adj-title">Cod Nave ${esc(c.vesselCode)} <span class="pill">${isAir(c) ? 'Air' : 'Sea'}</span>
        <span class="adj-mchip ${esc(adjManifestKind(c))}">${esc(ADJ_MANIFEST.find(m => m.id === adjManifestKind(c))?.title || '')}</span></div>
        <div class="dnote">${esc(c.vesselName || '')} · ${esc(c.containerNo)} · ETD ${fmt(c.etd) || '—'} · ETA ${fmt(etaEffectiveOf(c)) || '—'} · ${esc(c.port || '—')}</div></div>
      <form class="adj-assign" id="adjForm">
        <select id="adjClient" aria-label="Client for this container">${adjClientOptions(assigned)}</select>
        <input id="adjNew" placeholder="New client name" autocomplete="off" hidden aria-label="New client name">
        <button class="btn hot" type="submit">Save</button>${assigned ? '<button class="btn ghost" type="button" id="adjClear">Remove</button>' : ''}
        <div class="dnote">Client in Tracking: <b>${esc(c.client)}</b>${fcSub(c.client) ? ' · LOF = Fruit Color' : ''}</div>
      </form>
    </div>
    ${similarNote(c)}${lastSeasonNote(c)}
    ${dig}
    <p class="dnote">Click any value (label, variety, size…) to see what else that fruit carries.</p>
    <div class="adj-grid">
      ${card('Species', c.breakdown?.species, c.totalBoxes, 'species')}${card('Variety', c.breakdown?.variety, c.totalBoxes, 'variety')}
      ${card('Label', c.breakdown?.label, c.totalBoxes, 'label')}${card('Cod. Envop', c.breakdown?.packaging, c.totalBoxes, 'packaging')}
      ${card('Size', c.breakdown?.size, c.totalBoxes, 'size')}${card('Packing Name', c.breakdown?.plant, c.totalBoxes, 'plant')}
      <div class="adj-full">${card('Grower', c.breakdown?.grower, c.totalBoxes, 'grower')}</div>
    </div>
    <div class="adj-card adj-clearance-box">
      <div class="adj-ch"><span>Clearance time</span></div>
      <div class="adj-cb adj-clearance-row">
        <input id="adjClearance" type="datetime-local" value="${esc(clearanceInputValue(c.clearanceTime))}" aria-label="Clearance time">
        <button type="button" class="btn hot" id="adjClearanceSave">Save</button>
      </div>
    </div>`;
}
function adjManifestCardHTML(c) {
  const sum = adjManifestSummary(c);
  const assigned = fcSub(c.client);
  const on = c.key === state.adj.key && state.adj.manOpen ? ' on' : '';
  return `<button type="button" class="adj-mcard ${esc(sum.kind)}${on}" data-adjmkey="${esc(c.key)}" title="Open details">
    <div class="adj-mcard-top"><b>${esc(c.vesselCode)}</b><small>${fmtBoxes(c.totalBoxes || 0)}</small></div>
    <div class="adj-mcard-line"><i>Cal</i> ${esc(sum.sizes.join('/') || '—')}</div>
    <div class="adj-mcard-line"><i>Var</i> ${esc(sum.varieties.join('/') || '—')}</div>
    <div class="adj-mcard-line"><i>Lbl</i> ${esc(sum.labels.join('/') || '—')}</div>
    <div class="adj-mcard-line"><i>PH</i> ${esc(sum.packingHouse.join('/') || '—')}</div>
    ${assigned ? `<div class="adj-mcard-cli">→ ${esc(assigned)}</div>${c.clearanceTime ? `<div class="adj-mcard-clear">${esc(fmtClearance(c.clearanceTime))}</div>` : ''}` : ''}
  </button>`;
}
function closeAdjManDetail() {
  state.adj.manOpen = false;
  document.querySelectorAll('.adj-man-dlg').forEach(el => el.remove());
}
/** Visible Manifest cards in on-screen order (Unassigned cols → Assigned by client). */
function adjManifestCardKeys() {
  return [...document.querySelectorAll('#adjBody .adj-mcard[data-adjmkey]')].map(el => el.dataset.adjmkey).filter(Boolean);
}
/** ← / → while Manifest detail is open: previous / next Cod Nave. */
function adjManifestNav(delta) {
  if (!state.adj.manOpen || state.adj.view !== 'manifest') return false;
  const keys = adjManifestCardKeys();
  if (keys.length < 2) return false;
  let i = keys.indexOf(state.adj.key);
  if (i < 0) i = 0;
  else i = (i + delta + keys.length) % keys.length;
  const next = keys[i];
  state.adj.dig = null;
  openAdjManDetail(next);
  document.querySelectorAll('.adj-mcard.on').forEach(el => el.classList.remove('on'));
  const card = document.querySelector(`.adj-mcard[data-adjmkey="${CSS.escape(next)}"]`);
  card?.classList.add('on');
  card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}
function openAdjManDetail(key) {
  const c = state.containers.find(x => x.key === key);
  if (!c) return;
  state.adj.key = key;
  state.adj.manOpen = true;
  let box = document.querySelector('.adj-man-dlg');
  if (!box) {
    box = document.createElement('div');
    box.className = 'dlg-wrap adj-man-dlg';
    box.addEventListener('click', e => {
      if (e.target === box || e.target.closest('[data-adjmanclose]')) {
        closeAdjManDetail();
        if (state.adj.view === 'manifest') renderAdj();
      }
    });
    document.body.appendChild(box);
  }
  box.hidden = false;
  const keys = adjManifestCardKeys();
  const idx = Math.max(0, keys.indexOf(key));
  const navHint = keys.length > 1
    ? `<div class="adj-man-navhint"><kbd>←</kbd> <kbd>→</kbd> next container · ${idx + 1}/${keys.length}</div>`
    : '';
  box.innerHTML = `<div class="dlg adj-man-dlg-card" role="dialog" aria-label="Cod Nave details" tabindex="-1">
    <button type="button" class="x adj-man-x" data-adjmanclose aria-label="Close">×</button>
    ${navHint}
    <div class="adj-man-dlg-body">${adjDetailHTML(c)}</div>
  </div>`;
  box.querySelector('.adj-man-dlg-card')?.focus({ preventScroll: true });
}
function openAdjVesselPicker() {
  document.querySelectorAll('.adj-vpick').forEach(el => el.remove());
  const catalog = adjVesselCatalog();
  const picked = new Set(state.adj.ships || []);
  const box = document.createElement('div');
  box.className = 'dlg-wrap adj-vpick';
  box.innerHTML = `<div class="dlg adj-vpick-dlg" role="dialog" aria-labelledby="adjVPickHead">
    <b class="dlg-title" id="adjVPickHead">Vessels</b>
    <p class="dnote">Select 1 to 4 vessels (ETA oldest → newest). Two to four ships split the screen so you can see them at the same time.</p>
    <input class="adj-vpick-search" id="adjVPickSearch" type="search" placeholder="Search vessel…" aria-label="Search vessel" autocomplete="off">
    <div class="adj-vpick-list" id="adjVPickList">
      ${catalog.length ? catalog.map(v => `
        <label class="adj-vpick-row ${picked.has(v.name) ? 'on' : ''}" data-adjvhay="${esc(U(v.name))}">
          <input type="checkbox" data-adjvname="${esc(v.name)}" ${picked.has(v.name) ? 'checked' : ''}>
          <span class="adj-vpick-name">${esc(v.name)}</span>
          <span class="adj-vpick-eta">ETA ${fmt(v.eta) || '—'}</span>
          <span class="adj-vpick-n">${v.list.length} cont.</span>
        </label>`).join('') : '<div class="empty">No Fruit Color / LOF vessels yet.</div>'}
    </div>
    <p class="dnote" id="adjVPickHint">${picked.size}/${ADJ_MAX_SHIPS} selected</p>
    <div class="dlg-foot">
      <button type="button" class="btn ghost" data-adjvpickcancel="1">Cancel</button>
      <button type="button" class="btn hot" data-adjvpickok="1">OK</button>
    </div>
  </div>`;
  document.body.appendChild(box);
  const syncHint = () => {
    const n = box.querySelectorAll('[data-adjvname]:checked').length;
    const h = box.querySelector('#adjVPickHint');
    const vis = [...box.querySelectorAll('.adj-vpick-row')].filter(r => !r.hidden).length;
    if (h) h.textContent = `${n}/${ADJ_MAX_SHIPS} selected · ${vis} vessel${vis === 1 ? '' : 's'} shown`;
  };
  const applyVSearch = () => {
    const q = U(box.querySelector('#adjVPickSearch')?.value || '');
    box.querySelectorAll('.adj-vpick-row').forEach(row => {
      const hay = row.dataset.adjvhay || '';
      row.hidden = !!(q && !hay.includes(q));
    });
    syncHint();
  };
  box.querySelector('#adjVPickSearch')?.addEventListener('input', applyVSearch);
  box.addEventListener('click', e => {
    if (e.target === box || e.target.closest('[data-adjvpickcancel]')) { box.remove(); return; }
    if (e.target.closest('[data-adjvpickok]')) {
      const names = [...box.querySelectorAll('[data-adjvname]:checked')].map(el => el.dataset.adjvname);
      if (!names.length) { toast('Select at least one vessel.', true); return; }
      if (names.length > ADJ_MAX_SHIPS) { toast(`Select at most ${ADJ_MAX_SHIPS} vessels.`, true); return; }
      // Keep catalog ETA order
      const order = adjVesselCatalog().map(v => v.name);
      state.adj.ships = names.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      state.adj.key = null;
      state.adj.dig = null;
      box.remove();
      renderAdj();
      return;
    }
  });
  box.querySelector('#adjVPickList')?.addEventListener('change', e => {
    const inp = e.target.closest('[data-adjvname]');
    if (!inp) return;
    const checked = [...box.querySelectorAll('[data-adjvname]:checked')];
    if (checked.length > ADJ_MAX_SHIPS) {
      inp.checked = false;
      toast(`Maximum ${ADJ_MAX_SHIPS} vessels.`, true);
    }
    inp.closest('.adj-vpick-row')?.classList.toggle('on', inp.checked);
    syncHint();
  });
  setTimeout(() => box.querySelector('#adjVPickSearch')?.focus(), 0);
}
function adjSelectedContainers() {
  const allFc = state.containers.filter(c => isOurOffice(c.client));
  const selected = new Set(state.adj.ships || []);
  return allFc
    .filter(c => selected.has(c.vesselName || '—'))
    .sort((a, b) => {
      const ia = state.adj.ships.indexOf(a.vesselName || '—');
      const ib = state.adj.ships.indexOf(b.vesselName || '—');
      if (ia !== ib) return ia - ib;
      return String(a.vesselCode).localeCompare(String(b.vesselCode), undefined, { numeric: true });
    });
}
function adjToolbarHTML() {
  const view = state.adj.view === 'manifest' ? 'manifest' : 'classic';
  const viewToggle = state.adj.ships.length ? `<div class="adj-view-toggle" role="group" aria-label="Visualization">
        <button type="button" class="btn ghost${view === 'classic' ? ' on' : ''}" data-adjview="classic">List</button>
        <button type="button" class="btn ghost${view === 'manifest' ? ' on' : ''}" data-adjview="manifest">Manifest</button>
      </div>` : '';
  return `<div class="adj-toolbar">
    <button type="button" class="btn hot" data-adjvessels="1">Vessels</button>
    <div class="adj-view-col">
      ${viewToggle}
      <button type="button" class="btn ghost adj-prog-btn${state.adj.progOpen ? ' on' : ''}" data-adjprog="1">Program</button>
    </div>
    <span class="dnote">${state.adj.ships.length
      ? `${state.adj.ships.length} vessel${state.adj.ships.length === 1 ? '' : 's'}: ${state.adj.ships.map(esc).join(' · ')}`
      : `Pick 1–${ADJ_MAX_SHIPS} vessels. Two to four split the screen side by side.`}</span>
  </div>`;
}
function adjKindBucket(c) {
  const k = adjManifestKind(c);
  return (k === 'flat' || k === 'whiteFlesh') ? 'nectarines' : k;
}
function adjEmptyKind() {
  return { total: 0, pobre: 0, normal: 0, premium: 0, nectarines: 0, byShip: {} };
}
/** Fruit Color / LOF sea containers only (no air cargo). */
function adjProgramSeaList() {
  return (state.containers || []).filter(c => isOurOffice(c.client) && !isAir(c));
}
/** Maritime vessel names, ETA oldest → newest. */
function adjProgramSeaShips() {
  const by = new Map();
  for (const c of adjProgramSeaList()) {
    const name = c.vesselName || '—';
    if (!by.has(name)) by.set(name, { name, eta: null });
    const g = by.get(name);
    const e = etaEffectiveOf(c);
    if (isISO(e) && (!g.eta || e < g.eta)) g.eta = e;
  }
  return [...by.values()].sort((a, b) => {
    if (a.eta && b.eta) return a.eta.localeCompare(b.eta);
    if (a.eta) return -1;
    if (b.eta) return 1;
    return a.name.localeCompare(b.name);
  }).map(v => v.name);
}
function adjProgramRows() {
  const ships = adjProgramSeaShips();
  const byClient = new Map();
  const bump = (name, ship, bucket) => {
    if (!byClient.has(name)) {
      const row = adjEmptyKind();
      for (const s of ships) row.byShip[s] = 0;
      byClient.set(name, row);
    }
    const row = byClient.get(name);
    row.total++;
    row[bucket] = (row[bucket] || 0) + 1;
    row.byShip[ship] = (row.byShip[ship] || 0) + 1;
  };
  for (const c of adjProgramSeaList()) {
    const name = fcSub(c.client);
    if (!name) continue;
    bump(name, c.vesselName || '—', adjKindBucket(c));
  }
  const seen = new Set();
  const names = [];
  for (const p of PROGRAM) {
    if (seen.has(p.name)) continue;
    seen.add(p.name);
    names.push(p.name);
    if (!byClient.has(p.name)) {
      const row = adjEmptyKind();
      for (const s of ships) row.byShip[s] = 0;
      byClient.set(p.name, row);
    }
  }
  for (const n of [...byClient.keys()].sort()) {
    if (seen.has(n)) continue;
    seen.add(n);
    names.push(n);
  }
  const foot = adjEmptyKind();
  for (const s of ships) foot.byShip[s] = 0;
  for (const row of byClient.values()) {
    foot.total += row.total;
    foot.pobre += row.pobre;
    foot.normal += row.normal;
    foot.premium += row.premium;
    foot.nectarines += row.nectarines;
    for (const s of ships) foot.byShip[s] += row.byShip[s] || 0;
  }
  return { names, byClient, foot, ships };
}
function adjProgNum(n, cls) {
  if (!n) return `<td class="z${cls ? ' ' + cls : ''}">0</td>`;
  return `<td class="${cls || ''}"><b>${n}</b></td>`;
}
function adjProgramTableHTML() {
  if (!state.adj.progOpen) return '';
  const { names, byClient, foot, ships } = adjProgramRows();
  if (!ships.length) {
    return `<section class="adj-prog" aria-label="Program by client">
      <div class="adj-prog-h"><b>Program</b><small>No maritime Fruit Color / LOF containers yet.</small></div>
    </section>`;
  }
  const selected = new Set(state.adj.ships || []);
  const shipHead = ships.map(s => `<th class="adj-prog-ship${selected.has(s) ? ' sel' : ''}" title="${esc(s)}">${esc(s)}</th>`).join('');
  const rows = names.map(name => {
    const row = byClient.get(name) || adjEmptyKind();
    const shipCells = ships.map(s => adjProgNum(row.byShip[s] || 0)).join('');
    return `<tr>
      <th scope="row">${esc(name)}</th>
      ${shipCells}
      ${adjProgNum(row.total, 'tot')}
      ${adjProgNum(row.pobre, 'pobre')}
      ${adjProgNum(row.normal, 'normal')}
      ${adjProgNum(row.premium, 'premium')}
      ${adjProgNum(row.nectarines, 'nectarines')}
    </tr>`;
  }).join('');
  const footCells = ships.map(s => adjProgNum(foot.byShip[s] || 0)).join('');
  return `<section class="adj-prog" aria-label="Program by client">
    <div class="adj-prog-h">
      <b>Program</b>
      <small>All maritime vessels · no air cargo · Pobre / Normal / Premium / Nectarines · updates when you assign</small>
    </div>
    <div class="adj-prog-scroll">
      <table class="adj-prog-t">
        <thead>
          <tr>
            <th>Client</th>
            ${shipHead}
            <th>Total</th>
            <th class="pobre">Pobre</th>
            <th class="normal">Normal</th>
            <th class="premium">Premium</th>
            <th class="nectarines">Nectarines</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            ${footCells}
            ${adjProgNum(foot.total, 'tot')}
            ${adjProgNum(foot.pobre, 'pobre')}
            ${adjProgNum(foot.normal, 'normal')}
            ${adjProgNum(foot.premium, 'premium')}
            ${adjProgNum(foot.nectarines, 'nectarines')}
          </tr>
        </tfoot>
      </table>
    </div>
  </section>`;
}
function adjProgScrollSave() {
  const el = document.querySelector('.adj-prog-scroll');
  if (el) state.adj._progScroll = el.scrollTop;
}
function adjProgScrollRestore() {
  const el = document.querySelector('.adj-prog-scroll');
  if (el && state.adj._progScroll) el.scrollTop = state.adj._progScroll;
}
function adjManifestUnassignedHTML(list) {
  const byKind = { pobre: [], normal: [], premium: [], flat: [], whiteFlesh: [] };
  for (const c of list) byKind[adjManifestKind(c)].push(c);
  const unassigned = c => !fcSub(c.client);
  return ADJ_MANIFEST.map(m => {
    const onVessel = byKind[m.id] || [];
    if (!onVessel.length) return '';
    const xs = onVessel.filter(unassigned);
    return `<section class="adj-msec ${esc(m.cls)}">
      <div class="adj-msec-h"><b>${esc(m.title)}</b><small>${xs.length} unassigned · ${onVessel.length} on vessel</small></div>
      <div class="adj-mgrid">${xs.length ? xs.map(adjManifestCardHTML).join('') : '<div class="adj-mempty">All assigned</div>'}</div>
    </section>`;
  }).join('');
}
function adjManifestAssignedHTML(list) {
  const assigned = list.filter(c => fcSub(c.client));
  const byClient = new Map();
  for (const c of assigned) {
    const name = fcSub(c.client);
    if (!byClient.has(name)) byClient.set(name, []);
    byClient.get(name).push(c);
  }
  const sortManifest = arr => arr.slice().sort((a, b) => {
    const ka = ADJ_MANIFEST_ORDER[adjManifestKind(a)] ?? 9;
    const kb = ADJ_MANIFEST_ORDER[adjManifestKind(b)] ?? 9;
    if (ka !== kb) return ka - kb;
    return String(a.vesselCode).localeCompare(String(b.vesselCode), undefined, { numeric: true });
  });
  const clientBlocks = [...byClient.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, xs]) => {
    const sorted = sortManifest(xs);
    const counts = { premium: 0, normal: 0, pobre: 0, flat: 0, whiteFlesh: 0 };
    for (const c of sorted) counts[adjManifestKind(c)]++;
    return `<section class="adj-mclient">
      <div class="adj-mclient-h">
        <button type="button" class="adj-cli-name" data-adjclient="${esc(name)}" data-adjclientscope="all" title="Manifest totals · Containers / Aéreos">${esc(name)}</button>
        <small>${sorted.length} here ·
          <span class="adj-mdot premium"></span>${counts.premium}
          <span class="adj-mdot normal"></span>${counts.normal}
          <span class="adj-mdot pobre"></span>${counts.pobre}
          <span class="adj-mdot flat"></span>${counts.flat}
          <span class="adj-mdot whiteFlesh"></span>${counts.whiteFlesh}
        </small>
      </div>
      <div class="adj-mgrid adj-mgrid-assigned">${sorted.map(adjManifestCardHTML).join('')}</div>
    </section>`;
  }).join('');
  return clientBlocks || '<div class="dnote">Assign a client to move Cod Nave cards here.</div>';
}
function adjManifestPaneInner(list, compact) {
  const assignedN = list.filter(c => fcSub(c.client)).length;
  return `<div class="adj-manifest${compact ? ' adj-manifest-inpane' : ''}">
      <div class="adj-munassigned">
        <div class="adj-msec-h adj-msec-top"><b>Unassigned</b><small>${compact ? 'Click a Cod Nave' : 'Click a Cod Nave for details + assign client'}</small></div>
        <div class="adj-mcols">${adjManifestUnassignedHTML(list)}</div>
      </div>
      <section class="adj-mclient-wrap">
        <div class="adj-msec-h"><b>${compact ? 'Assigned' : 'Assigned by client'}</b><small>${assignedN}${compact ? '' : ' · Premium → Normal → Pobre → Flat → White Flesh'}</small></div>
        ${adjManifestAssignedHTML(list)}
      </section>
    </div>`;
}
function renderAdjManifest(list) {
  const n = (state.adj.ships || []).length;
  const split = n > 1;
  const catalog = adjVesselCatalog();
  let body;
  if (split) {
    body = `<div class="adj-split adj-split-${n}">
      ${state.adj.ships.map(ship => {
        const xs = list.filter(c => (c.vesselName || '—') === ship);
        const hit = catalog.find(v => v.name === ship);
        const eta = hit?.eta;
        const port = hit?.port || xs.find(x => x.port)?.port || '';
        return `<section class="adj-split-pane" data-adjship="${esc(ship)}">
          <div class="adj-split-head"><b>${esc(ship)}</b><small>ETA ${fmt(eta) || '—'} · ${esc(port || '—')}</small></div>
          ${adjManifestPaneInner(xs, true)}
        </section>`;
      }).join('')}
    </div>`;
  } else {
    const ship = state.adj.ships[0] || '';
    const hit = catalog.find(v => v.name === ship);
    const port = hit?.port || list.find(x => x.port)?.port || '';
    body = `<div class="adj-split-head"><b>${esc(ship)}</b><small>ETA ${fmt(hit?.eta) || '—'} · ${esc(port || '—')}</small></div>`
      + adjManifestPaneInner(list, false);
  }
  $('#adjBody').innerHTML = `${adjToolbarHTML()}${body}${adjProgramTableHTML()}`;
  adjProgScrollRestore();
  if (state.adj.manOpen && state.adj.key && list.some(x => x.key === state.adj.key)) {
    openAdjManDetail(state.adj.key);
  } else if (state.adj.manOpen) {
    closeAdjManDetail();
  }
}
function renderAdj() {
  adjProgScrollSave();
  // Office loads: Fruit Color and LOF / LOF - SUBCLIENT (same company)
  const allFc = state.containers.filter(c => isOurOffice(c.client));
  const catalog = adjVesselCatalog();
  const known = new Set(catalog.map(v => v.name));
  state.adj.ships = (state.adj.ships || []).filter(n => known.has(n));
  if (!state.adj.view) state.adj.view = 'classic';
  const toolbar = adjToolbarHTML();
  if (!allFc.length) {
    $('#adjBody').innerHTML = toolbar + `<div class="empty">No Fruit Color / LOF containers yet. Upload a Despachos file.</div>`;
    return;
  }
  if (!state.adj.ships.length) {
    $('#adjBody').innerHTML = toolbar
      + (state.adj.progOpen ? '' : `<div class="empty">Press <b>Vessels</b> and choose up to ${ADJ_MAX_SHIPS} ships (ETA oldest first).</div>`)
      + adjProgramTableHTML();
    adjProgScrollRestore();
    return;
  }
  const list = adjSelectedContainers();
  if (!list.some(c => c.key === state.adj.key)) { state.adj.key = null; state.adj.dig = null; }

  if (state.adj.view === 'manifest') {
    renderAdjManifest(list);
    return;
  }

  const nShips = state.adj.ships.length;
  const split = nShips > 1;
  if (!split) closeAdjManDetail();

  const qSide = String(state.adj.q || '').trim();
  const qU = U(qSide);
  const matchKeys = new Set(qU ? list.filter(x => adjContainerHay(x).includes(qU)).map(x => x.key) : list.map(x => x.key));
  const shown = qU ? list.filter(x => matchKeys.has(x.key)) : list;
  if (!split && !list.some(c => c.key === state.adj.key)) { state.adj.key = list[0]?.key; state.adj.dig = null; }
  if (qU && state.adj.key && !matchKeys.has(state.adj.key) && shown[0] && !split) {
    state.adj.key = shown[0].key;
    state.adj.dig = null;
  }
  const c = list.find(x => x.key === state.adj.key);
  const boxes = list.reduce((a, x) => a + (x.totalBoxes || 0), 0);
  const top = x => { const v = Object.entries(x.breakdown?.variety || {}).sort((a, b) => b[1] - a[1]); return v.length ? (v.length === 1 ? v[0][0] : `${v[0][0]} ${Math.round(v[0][1] / (x.totalBoxes || 1) * 100)}%`) : ''; };
  const itemHTML = x => `<button type="button" class="adj-item ${x.key === state.adj.key ? 'on' : ''} ${qU ? 'hit' : ''}" data-key="${esc(x.key)}">
        <span class="adj-top"><b>${esc(x.vesselCode)}</b><small>${fmtBoxes(x.totalBoxes || 0)}</small></span>
        <span class="adj-cont">${esc(x.containerNo)}</span>
        <span class="adj-dates">ETD ${fmt(x.etd) || '—'} · ETA ${fmt(etaEffectiveOf(x)) || '—'}</span>
        <span class="adj-var">${esc(top(x))}</span>
        ${fcSub(x.client) ? `<span class="adj-cli">→ ${esc(fcSub(x.client))}</span>` : ''}</button>`;
  const searchHint = qU
    ? (shown.length ? `${shown.length} container${shown.length === 1 ? '' : 's'} match “${esc(qSide)}”` : `No container matches “${esc(qSide)}”`)
    : `${list.length} containers · ${fmtBoxes(boxes)} boxes`;
  const searchBox = `<div class="adj-side-search">
          <input type="search" id="adjSideSearch" placeholder="Search containers…" value="${esc(qSide)}" aria-label="Search containers" autocomplete="off">
          <span class="adj-side-hint">${searchHint}</span>
        </div>`;

  if (split) {
    const panes = state.adj.ships.map(ship => {
      const xsAll = list.filter(x => (x.vesselName || '—') === ship);
      const xs = qU ? xsAll.filter(x => matchKeys.has(x.key)) : xsAll;
      if (!xsAll.length) return '';
        const shipHit = catalog.find(v => v.name === ship);
        const shipEta = shipHit?.eta;
        const shipBoxes = xsAll.reduce((a, x) => a + (x.totalBoxes || 0), 0);
        return `<section class="adj-split-pane" data-adjship="${esc(ship)}">
        <div class="adj-split-head"><b>${esc(ship)}</b><small>ETA ${fmt(shipEta) || '—'} · ${qU ? `${xs.length}/${xsAll.length}` : xsAll.length} cont. · ${fmtBoxes(shipBoxes)}</small></div>
        ${qU && !xs.length ? `<div class="dnote adj-side-empty">No match for “${esc(qSide)}”.</div>` : xs.map(itemHTML).join('')}
      </section>`;
    }).join('');
    $('#adjBody').innerHTML = `${toolbar}${searchBox}
      <div class="adj-split adj-split-${nShips}">${panes}</div>${adjProgramTableHTML()}`;
    adjProgScrollRestore();
    if (state.adj.manOpen && state.adj.key && list.some(x => x.key === state.adj.key)) {
      openAdjManDetail(state.adj.key);
    }
    return;
  }

  const sideBlocks = state.adj.ships.map(ship => {
    const xsAll = list.filter(x => (x.vesselName || '—') === ship);
    const xs = qU ? xsAll.filter(x => matchKeys.has(x.key)) : xsAll;
    if (!xsAll.length) return '';
    if (qU && !xs.length) return '';
    const shipEta = catalog.find(v => v.name === ship)?.eta;
    const shipBoxes = xsAll.reduce((a, x) => a + (x.totalBoxes || 0), 0);
    return `<div class="adj-ship-block">
      <div class="adj-ship-head">🚢 ${esc(ship)} · ETA ${fmt(shipEta) || '—'} · ${qU ? `${xs.length}/${xsAll.length}` : xsAll.length} cont. · ${fmtBoxes(shipBoxes)}</div>
      ${xs.map(itemHTML).join('')}
    </div>`;
  }).join('');
  $('#adjBody').innerHTML = `${toolbar}
    <div class="adj-main">
      <aside class="adj-side">
        <div class="adj-sl">${state.adj.ships.length} vessel · ${list.length} containers · ${fmtBoxes(boxes)} boxes</div>
        ${searchBox}
        ${sideBlocks || (qU ? `<div class="dnote adj-side-empty">No match for “${esc(qSide)}”.</div>` : '')}
      </aside>
      <section class="adj-content">${c ? adjDetailHTML(c) : ''}</section>
    </div>${adjProgramTableHTML()}`;
  adjProgScrollRestore();
}
// Note: containers already sold (Sales City filled) whose fruit looks like this one, and where they were sold.
// Similarity of each part = share of boxes both containers have in common (e.g. 60% 3J + 40% 2J vs 50% 3J + 50% 2J = 90%).
const SIM_DIMS = [['species', 'Species'], ['variety', 'Variety'], ['size', 'Sizes'], ['label', 'Label'], ['category', 'Category'], ['packType', 'Packing Type'], ['plant', 'Packing Name'], ['grower', 'Grower']];
function simPart(a, b) {
  const ta = Object.values(a || {}).reduce((x, y) => x + y, 0), tb = Object.values(b || {}).reduce((x, y) => x + y, 0);
  if (!ta || !tb) return null;
  let s = 0; for (const [k, n] of Object.entries(a)) if (b[k]) s += Math.min(n / ta, b[k] / tb);
  return Math.round(s * 100);
}
function similarNote(c) {
  if (!c.breakdown) return '';
  const list = state.containers.filter(o => o.key !== c.key && o.salesCity && o.breakdown).map(o => {
    const parts = SIM_DIMS.map(([k, t]) => ({ k, t, p: simPart(c.breakdown[k], o.breakdown[k]), names: Object.keys(o.breakdown[k] || {}) })).filter(x => x.p !== null);
    const total = parts.length ? Math.round(parts.reduce((a, x) => a + x.p, 0) / parts.length) : 0;
    return { o, parts, total };
  }).filter(x => x.total >= 50).sort((a, b) => b.total - a.total).slice(0, 2);
  const part = (x, k) => x.parts.find(p => p.k === k);
  const say = x => {
    const o = x.o, v = part(x, 'variety'), z = part(x, 'size'), l = part(x, 'label'), sp = part(x, 'species');
    const bits = [];
    if (v) bits.push(`variety ${v.names.join(', ')} (${v.p}% similar)`);
    if (z) bits.push(`sizes ${Object.entries(o.breakdown.size || {}).sort((a, b) => b[1] - a[1]).map(e => e[0]).join(', ')} (${z.p}% similar)`);
    if (l) bits.push(l.p === 100 ? 'same label' : `label ${l.names.join(', ')} (${l.p}% similar)`);
    if (sp) bits.push(sp.p === 100 ? 'same species' : `species ${sp.names.join(', ')}`);
    const when = isISO(o.salesStart) ? `on ${fmt(o.salesStart)}${isISO(o.salesEnd) && o.salesEnd !== o.salesStart ? ` (sold out ${fmt(o.salesEnd)})` : ''}` : 'date not registered';
    return `Client <b>${esc(o.client || '—')}</b>, with a container of ${bits.join(', ')}, sold it in <b>${esc(o.salesCity)}</b> ${when}. It arrived at ${esc(o.port || '—')}.`;
  };
  return `<div class="adj-note"><div class="adj-ch"><span>📝 Note · similar containers already sold</span><small>${list.length ? 'similarity = share of boxes in common' : ''}</small></div><div class="adj-cb">${list.length ? list.map(x => `
    <details class="adj-ni"><summary><span class="adj-sim">${x.total}%</span> ${say(x)}</summary>
      <div class="adj-nd"><span>Cod Nave <b>${esc(x.o.vesselCode)}</b> · ${esc(x.o.vesselName || '')} · ${esc(x.o.containerNo || '')}</span>
      ${x.parts.map(p => `<span>${p.t}: <b>${p.p}%</b> <small>(${esc(p.names.slice(0, 4).join(', '))}${p.names.length > 4 ? '…' : ''})</small></span>`).join('')}</div></details>`).join('')
    : '<div class="dnote">No similar container with a Sales City yet. When you register where the competition sold (Sales City in Containers), similar ones will show here.</div>'}</div></div>`;
}
// Note 2: last season (2025-2026) containers of any client with similar fruit (comparison files in Drive), with how they did
const sizeN = s => U(s).replace(/^0+(?=\d)/, '');
function lastSeasonNote(c) {
  if (!c.breakdown) return '';
  const sp = U(Object.entries(c.breakdown.species || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || c.species);
  const mine = { variety: c.breakdown.variety, category: c.breakdown.category, label: c.breakdown.label, size: Object.fromEntries(Object.entries(c.breakdown.size || {}).map(([k, v]) => [sizeN(k), v])) };
  const dims = [['variety', 'Variety'], ['size', 'Sizes'], ['category', 'Category'], ['label', 'Label']];
  const list = (state.history || []).filter(h => h.species === sp).map(h => {
    const parts = dims.map(([k, t]) => ({ k, t, p: simPart(mine[k], h.dist[k]), names: Object.entries(h.dist[k] || {}).sort((a, b) => b[1] - a[1]).map(e => e[0]) })).filter(x => x.p !== null);
    return { h, parts, total: parts.length ? Math.round(parts.reduce((a, x) => a + x.p, 0) / parts.length) : 0 };
  }).filter(x => x.total >= 50).sort((a, b) => b.total - a.total).slice(0, 2);
  const say = x => {
    const h = x.h, p = k => x.parts.find(y => y.k === k);
    const bits = x.parts.map(y => `${y.t.toLowerCase()} ${y.names.slice(0, 4).join(', ')}${y.names.length > 4 ? '…' : ''} (${y.p}% similar)`);
    const res = h.perf === null ? 'no result registered' : `${h.perf > 0 ? '<span class="up">performed WELL' : h.perf < 0 ? '<span class="down">performed BADLY' : '<span>performed AVERAGE'}: ${h.perf > 0 ? '+' : ''}${h.perf} ${h.unit}</span> ${h.species === 'CHERRIES' ? 'vs comparable (Gesex differential, ' + h.compPct + '% of kilos compared)' : 'vs season average FOB of the same fruit'}`;
    return `Last season, client <b>${esc(h.client)}${h.sub ? ' (' + esc(h.sub) + ')' : ''}</b>, with a container of ${bits.join(', ')}, sold it in <b>${esc(h.city || '—')}</b> (arrived ${h.ata ? fmt(h.ata) : '—'}): ${res}.`;
  };
  return `<div class="adj-note last"><div class="adj-ch"><span>📚 Note · last season (2025-2026) similar containers</span><small>${sp === 'CHERRIES' ? 'Comparativa_Cerezas_2025-2026' : 'Comparativa_Carozos_2025-2026'}</small></div><div class="adj-cb">${list.length ? list.map(x => `
    <details class="adj-ni"><summary><span class="adj-sim">${x.total}%</span> ${say(x)}</summary>
      <div class="adj-nd"><span>${esc(x.h.vessel)} · Cod Nave <b>${esc(x.h.code)}</b>${x.h.container ? ' · ' + esc(x.h.container) : ''} · ${fmtBoxes(x.h.kg)} kg</span>
      ${x.parts.map(p => `<span>${p.t}: <b>${p.p}%</b></span>`).join('')}</div></details>`).join('')
    : '<div class="dnote">No container of last season is 50% similar or more.</div>'}</div></div>`;
}
/** datetime-local value: YYYY-MM-DDTHH:mm */
function clearanceInputValue(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return m ? `${m[1]}T${m[2]}` : '';
}
/** Card label: dd-mm-yyyy HH:mm */
function fmtClearance(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}` : s;
}
async function adjAssign(name) {
  const c = state.containers.find(x => x.key === state.adj.key); if (!c) return;
  if (!state.edit) { toast('Turn on Edit mode in Settings to assign clients.', true); return; }
  // LOF = Fruit Color (China office). Assigned subclient → "LOF - SHUNFA" (counts in Cherry Program).
  const n = U(name).replace(/^(?:FRUIT\s*COLOU?R|LOF)\s*-?\s*/, '').trim();
  const client = n ? `LOF - ${n}` : 'FRUIT COLOR';
  if (await patchContainer(c, { client })) { toast(`${c.vesselCode}: Client is now ${client}.`); renderAdj(); renderContainers(); if (!$('#progPanel').hidden) renderProgram(); }
}
async function adjSaveClearance() {
  const c = state.containers.find(x => x.key === state.adj.key); if (!c) return;
  if (!state.edit) { toast('Turn on Edit mode in Settings to set clearance time.', true); return; }
  const clearanceTime = clearanceInputValue($('#adjClearance')?.value || '');
  if (await patchContainer(c, { clearanceTime })) {
    toast(clearanceTime ? `${c.vesselCode}: Clearance ${fmtClearance(clearanceTime)}.` : `${c.vesselCode}: Clearance time cleared.`);
    renderAdj();
  }
}

// ---------- V55 · Daily Market Prices (Market Report Diarios) ----------
state.mkt = {
  tab: 'chart',          // chart | labels | resume
  grain: 'week',         // week | day
  chart: 'line',         // line | bar | linevol (price line + volume bars)
  premium: false,
  compareMarkets: false, // chart: one series per market (SH / GZ / Changsha…)
  compareGesex: true,    // chart: Qilin and Qidu vs the Santina market average
  gesex: new Set(['Qilin', 'Qidu']),
  f: {
    variety: new Set(), packing: new Set(), calibre: new Set(), market: new Set(),
    transport: new Set(), origin: new Set(), species: new Set(),
  },
  data: null,
  loading: false,
  openWeek: null,        // week number open in label ranking dialog
  defaultsApplied: false,
  resumeDate: null,      // ISO day for Prices Resume
  weather: new Set(),    // Shanghai | Guangzhou | Changsha selected for chart overlay
  weatherData: null,
  weatherLoading: false,
  packAlerted: new Set(), // packings already toasted at ≥5 rows
  notes: [],              // { id, date, text } chart annotations
  notesOn: true,          // show note markers on Price chart
  notesLoaded: false,
  filtScrollLeft: 0,      // keep Market Prices filter bar scroll when clicking chips
};
const MKT_DEFAULT = {
  variety: 'SANTINA',
  packing: '2*2.5KG',
  calibres: ['2JD'], // rows 2J#2JD included via mktCalibreMatch (mix not shown as filter)
  market: 'Guangzhou',
  species: 'Cherries',
};
const MKT_TRANSPORT_OPTS = ['Maritime', 'Air'];
const MKT_ORIGIN_OPTS = ['Chile', 'Argentina'];
const MKT_SPECIES_OPTS = ['Cherries', 'Nectarines White flesh', 'Flat nectarines'];
/**
 * Calibre rules (Diarios):
 * - L = light. Plain J (no D/DD) is already light → 3JL ≡ 3J, 2JL ≡ 2J, JL ≡ J (no JL chip).
 * - Mixes with #: fold into both sides (after L→J). XL / XLD stay as-is (not light-J).
 */
const MKT_CAL_MIX_OF = {
  '2J#2JD': ['2J', '2JD'],
  '3J#3JD': ['3J', '3JD'],
  '3JL#3JD': ['3J', '3JD'],
  '4J#4JD': ['4J', '4JD'],
  '4JL#4JD': ['4J', '4JD'],
  'JD#JL': ['J', 'JD'],
};
const mktIsMixCal = c => String(c || '').includes('#');
/** Strip light L: 3JL→3J, 2JL→2J, JL→J. Leave JD/JDD/XL/XLD untouched. */
function mktCanonCal(c) {
  const s = String(c || '').toUpperCase().replace(/\s+/g, '');
  if (!s || /^X/i.test(s)) return s;
  if (mktIsMixCal(s)) return s.split('#').map(mktCanonCal).join('#');
  if (/^(\d*)JL$/i.test(s)) return s.replace(/L$/i, '');
  return s;
}
/** Size chips: hide # mixes and *JL (folded into *J). */
const mktHideCalChip = c => mktIsMixCal(c) || /^(\d*)JL$/i.test(String(c || '').trim());
/** Packing kg: "2*2.5KG"→5, "2.5KG"→2.5 (lightest → heaviest). */
function mktPackWeight(p) {
  const s = String(p || '').toUpperCase().replace(/\s+/g, '');
  let m = s.match(/^(\d+(?:\.\d+)?)\*(\d+(?:\.\d+)?)KG/);
  if (m) return Number(m[1]) * Number(m[2]);
  m = s.match(/^(\d+(?:\.\d+)?)KG/);
  if (m) return Number(m[1]);
  return 999;
}
function mktSortPackings(list) {
  return [...(list || [])].sort((a, b) => mktPackWeight(a) - mktPackWeight(b) || String(a).localeCompare(String(b)));
}
/** Size order: XL, XLD, J, JD, JDD, 2J, 2JD, 2JDD, 3J… (small → large; within size: light → D → DD). */
function mktCalSortKey(c) {
  const s = String(mktCanonCal(c) || c || '').toUpperCase().replace(/\s+/g, '');
  if (s === 'XL') return [0, 0, ''];
  if (s === 'XLD') return [0, 1, ''];
  const m = s.match(/^(\d*)J(DD|D)?$/i);
  if (m) {
    const num = m[1] ? Number(m[1]) : 1; // bare J / JD / JDD = size 1
    const color = m[2] === 'DD' ? 2 : m[2] === 'D' ? 1 : 0;
    return [num, color, ''];
  }
  return [98, 0, s];
}
function mktSortCalibres(list) {
  return [...(list || [])].sort((a, b) => {
    const ka = mktCalSortKey(a), kb = mktCalSortKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || String(ka[2] || a).localeCompare(String(kb[2] || b));
  });
}
const mktFilterCalibres = list => mktSortCalibres((list || []).filter(c => !mktHideCalChip(c)));
/** Row matches Size filter: 2J/2JD keep 2J#2JD; 3J keeps 3JL and 3JL#3JD; etc. */
function mktCalibreMatch(rowCal, set) {
  if (!set?.size) return true;
  const selected = new Set([...set].map(mktCanonCal));
  const row = mktCanonCal(rowCal);
  if (selected.has(row) || set.has(rowCal) || selected.has(String(rowCal || '').toUpperCase().replace(/\s+/g, ''))) return true;
  const parents = MKT_CAL_MIX_OF[rowCal] || MKT_CAL_MIX_OF[row];
  if (parents && parents.some(p => selected.has(mktCanonCal(p)))) return true;
  if (mktIsMixCal(rowCal) || mktIsMixCal(row)) {
    const parts = String(rowCal).split('#').map(p => mktCanonCal(p.trim())).filter(Boolean);
    if (parts.some(p => selected.has(p))) return true;
  }
  return false;
}
const isPhoneUi = () => document.body.classList.contains('phone');
/** First open: Santina · 2*2.5KG · 2JD / 2J#2JD · Guangzhou · last day. */
function mktApplyDefaults(opts, updatedTo) {
  if (state.mkt.defaultsApplied) return;
  state.mkt.defaultsApplied = true;
  const o = opts || {};
  const pick = (list, want) => (list || []).find(v => String(v).toUpperCase() === String(want).toUpperCase()) || want;
  const v = pick(o.varieties, MKT_DEFAULT.variety);
  const p = pick(o.packings, MKT_DEFAULT.packing);
  const m = pick(o.markets, MKT_DEFAULT.market);
  state.mkt.f.variety = new Set((o.varieties || []).includes(v) ? [v] : [MKT_DEFAULT.variety].filter(x => (o.varieties || []).includes(x)));
  if (!state.mkt.f.variety.size && (o.varieties || []).some(x => /santina/i.test(x))) {
    state.mkt.f.variety = new Set([(o.varieties || []).find(x => /santina/i.test(x))]);
  }
  state.mkt.f.packing = new Set((o.packings || []).includes(p) ? [p] : (o.packings || []).filter(x => /2\*2\.5/i.test(x)).slice(0, 1));
  state.mkt.f.calibre = new Set(MKT_DEFAULT.calibres.filter(c => (o.calibres || []).includes(c)));
  if (!state.mkt.f.calibre.size && (o.calibres || []).includes('2JD')) state.mkt.f.calibre = new Set(['2JD']);
  // drop leftover mix / JL chips from older sessions (use canonical *J)
  for (const c of [...state.mkt.f.calibre]) {
    if (mktHideCalChip(c)) {
      state.mkt.f.calibre.delete(c);
      const canon = mktCanonCal(c);
      if (canon && !mktIsMixCal(canon)) state.mkt.f.calibre.add(canon);
    }
  }
  state.mkt.f.market = new Set((o.markets || []).includes(m) ? [m] : ['Guangzhou'].filter(x => (o.markets || []).includes(x)));
  // Species default: Cherries. Transport / Origin start on All / Both.
  state.mkt.f.species = new Set([MKT_DEFAULT.species]);
  state.mkt.f.transport = new Set();
  state.mkt.f.origin = new Set();
  state.mkt.compareMarkets = false;
  state.mkt.compareGesex = true;
  state.mkt.gesex = new Set(['Qilin', 'Qidu']);
  state.mkt.resumeDate = updatedTo || state.mkt.resumeDate;
  if (isPhoneUi()) state.mkt.tab = 'resume';
}
const mktChartLabel = () => state.mkt.chart === 'bar' ? 'Bars + std. dev.'
  : state.mkt.chart === 'linevol' ? 'Price Line Chart + Volume' : 'Line chart';
const MKT_MARKET_COLORS = { Shanghai: '#29e0c4', Guangzhou: '#ff8a4c', Changsha: '#7aa2ff' };
const MKT_MARKET_ORDER = ['Shanghai', 'Guangzhou', 'Changsha'];
/** Markets present in current Daily Market Prices data, stable order. */
function mktKnownMarkets() {
  const fromOpts = state.mkt.data?.options?.markets || [];
  const fromStats = (state.mkt.data?.dayStats || []).map(s => s.market);
  const fromRows = (state.mkt.data?.rows || []).map(r => r.market);
  const have = new Set([...fromOpts, ...fromStats, ...fromRows].filter(m => m && m !== '—'));
  const ordered = MKT_MARKET_ORDER.filter(m => have.has(m));
  for (const m of [...have].sort()) if (!ordered.includes(m)) ordered.push(m);
  return ordered.length ? ordered : [...MKT_MARKET_ORDER];
}
/** Packings need ≥5 price rows (Diarios + Total Sales) to appear as filters / enter Diarios averages. */
const MKT_PACK_MIN = 5;
function mktPackingCounts() {
  const counts = {};
  for (const r of state.mkt.data?.rows || []) {
    const p = r.packing || '—';
    counts[p] = (counts[p] || 0) + 1;
  }
  // V126 · Total Sales packings count too (e.g. 5KG was stuck at 4 Diarios and never became a chip)
  try {
    for (const r of mktOwnSalesRows()) {
      const p = r.packing || '—';
      counts[p] = (counts[p] || 0) + 1;
    }
  } catch { /* own helper may not be ready on first parse */ }
  return counts;
}
function mktPackingEligible(p) {
  if ((mktPackingCounts()[p] || 0) >= MKT_PACK_MIN) return true;
  // Always keep a packing that exists in Total Sales so filters can select it
  try { return mktOwnSalesRows().some(r => r.packing === p); } catch { return false; }
}
const mktFilterPackings = list => {
  const base = new Set(list || []);
  try { for (const r of mktOwnSalesRows()) if (r.packing) base.add(r.packing); } catch { /* */ }
  return mktSortPackings([...base].filter(mktPackingEligible));
};
/** Toast once when a rare packing reaches 5+ rows (ask to keep as filter). */
function mktWarnPackingsReady() {
  if (!(state.mkt.packAlerted instanceof Set)) state.mkt.packAlerted = new Set();
  const main = new Set(['2.5KG', '2*2.5KG', '2KG', '5KG', '2*2.2KG', '2.2KG']);
  for (const [p, n] of Object.entries(mktPackingCounts())) {
    if (n < MKT_PACK_MIN || main.has(p) || state.mkt.packAlerted.has(p)) continue;
    state.mkt.packAlerted.add(p);
    toast(`Packing "${p}" now has ${n} price rows (≥${MKT_PACK_MIN}). Include it as a filter?`);
  }
}
function mktPackingMatch(rowPack, set) {
  if (!set?.size) return true;
  const row = String(rowPack || '').trim().toUpperCase();
  for (const p of set) {
    if (String(p || '').trim().toUpperCase() === row) return true;
  }
  return false;
}
function mktPass(r) {
  const f = state.mkt.f;
  if (!state.mkt.premium && r.quality === 'Premium') return false;
  if (!state.mkt.premium && r.quality !== 'Normal') return false;
  // Rare packings (<5 rows in Diarios) stay out — Total Sales rows always pass packing eligibility
  if (!r.fromOwnSales && !mktPackingEligible(r.packing)) return false;
  // Compare: Qilin / Qidu from Total Sales, only in the Diarios cities, vs the market line.
  if (r.fromOwnSales && state.mkt.compareGesex && state.mkt.tab === 'chart') {
    if (!['Shanghai', 'Guangzhou', 'Changsha'].includes(r.market)) return false;
    const g = mktGesexName(r.label);
    if (!g || (state.mkt.gesex.size && !state.mkt.gesex.has(g))) return false;
  }
  for (const [k, set] of Object.entries(f)) {
    if (k === 'market' && state.mkt.compareMarkets && state.mkt.tab === 'chart') continue; // compare mode uses both markets
    if (!set || !set.size) continue;
    if (k === 'calibre') { if (!mktCalibreMatch(r.calibre, set)) return false; continue; }
    if (k === 'packing') { if (!mktPackingMatch(r.packing, set)) return false; continue; }
    if (!set.has(r[k])) return false;
  }
  return true;
}

// ---------- V125 · Total Sales → Daily Market Prices (our declared prices) ----------
const MKT_OWN_COLOR = '#ffd23f';
/** Mirror of marketPrices.normPack for netWeight / packType from Tracking / Total Sales.
 *  Packing Type with MALETA (or 2in1) = 2*2.5KG — wins over bare "5 kg" net weight. */
function mktNormPackSale(p) {
  const raw = String(p || '');
  // Maleta / 2in1 → 2*2.5KG; Granel → 5KG (before extracting embedded "5KG" from packType text)
  if (/maleta|2\s*in\s*1|2in1/i.test(raw)) return '2*2.5KG';
  if (/granel/i.test(raw)) return '5KG';
  let s = U(raw).replace(/\s+/g, '');
  s = s.replace(/×/g, '*');
  if (/^4\.?4KG/.test(s) || /4\.4KG\(2IN1\)/.test(s)) return '4.4KG (2in1)';
  if (/^2\*2\.5KG|^2X2\.5KG|^2IN1$/.test(s)) return '2*2.5KG';
  if (/2IN1.*5KG|2\*2\.5/.test(s)) return '2*2.5KG';
  if (/^2\.5KG/.test(s)) return '2.5KG';
  if (/^2\.2KG/.test(s)) return '2.2KG';
  if (/^2KG/.test(s)) return '2KG';
  if (/^5KG/.test(s)) return '5KG';
  if (/^4KG/.test(s)) return '4KG';
  if (/^1KG/.test(s)) return '1KG';
  if (/^2IN1/.test(s)) return '2*2.5KG';
  // packType / netWeight text e.g. "2 X 2.5 KG"
  const embedded = s.match(/(\d+\*\d+(?:\.\d+)?KG|\d+X\d+(?:\.\d+)?KG|\d+(?:\.\d+)?KG)/);
  if (embedded) return mktNormPackSale(embedded[1]);
  return U(raw).replace(/\s+/g, ' ') || '—';
}
/** Packing for market charts:
 *  Packing Type MALETA / 2in1 → 2*2.5KG; GRANEL → 5KG (caja única). Wins over Net Weight alone. */
function mktPackingFromSale(s) {
  const pt = String(s.packType || '');
  if (/maleta|2\s*in\s*1|2in1/i.test(pt)) return '2*2.5KG';
  if (/granel/i.test(pt)) return '5KG';
  let packing = mktNormPackSale(s.netWeight);
  if (!packing || packing === '—' || !/KG/i.test(packing)) {
    packing = mktNormPackSale(s.packType) || packing;
  }
  return packing;
}
function mktNormCalSale(c) {
  return U(c).replace(/\s+/g, '').replace(/^0+(?=\d)/, '') || '—';
}
function mktMarketSale(t) {
  const u = U(t);
  if (/SHANGHAI|\bSH\b/.test(u)) return 'Shanghai';
  if (/GUANGZHOU|GUANG\s*ZHOU|\bGZ\b/.test(u)) return 'Guangzhou';
  if (/CHANG\s*H?SHA|CHANG\s*SHA|长沙|\bCS\b/.test(u)) return 'Changsha';
  return U(t) || '—';
}
function mktSpeciesSale(sp) {
  const s = String(sp || '');
  if (/flat\s*nectarin|nectarina\s*plana|platerina|paraguayo/i.test(s)) return 'Flat nectarines';
  if (/nectarin|white\s*flesh|carne\s*blanca|durazn/i.test(s)) return 'Nectarines White flesh';
  if (/cerez|cherr/i.test(s)) return 'Cherries';
  return 'Cherries';
}
/** Total Sales label → Qilin / Qidu. Other labels stay off the Compare lines. */
function mktGesexName(label) {
  const u = U(label).trim();
  if (u === 'QILIN') return 'Qilin';
  if (u === 'QIDU') return 'Qidu';
  return '';
}
function mktTransportSale(t) {
  const s = String(t || '').trim();
  if (/^A$/i.test(s) || /air/i.test(s)) return 'Air';
  if (/^M$/i.test(s) || /marit|ocean|sea/i.test(s)) return 'Maritime';
  return 'Air';
}
/** One Total Sales row → Diarios-shaped market row (fromOwnSales). */
function saleToMktRow(s) {
  const price = priceNum(s.price);
  if (price == null || !isISO(s.date)) return null;
  const market = mktMarketSale(s.market);
  if (!market || market === '—') return null;
  const packing = mktPackingFromSale(s);
  const calibre = mktNormCalSale(s.size);
  const label = U(s.label);
  const variety = U(s.variety);
  if (!variety || !calibre || calibre === '—') return null;
  if (!packing || packing === '—') return null;
  const wk = isoWeek(s.date);
  return {
    date: s.date,
    week: wk?.w || null,
    market,
    exporter: weChatClient(s.client) || U(s.client) || 'KUAI',
    label: label || '',
    variety,
    quality: 'Normal',
    packing,
    calibre,
    price,
    moved: null,
    volTotal: null,
    transport: mktTransportSale(s.transport),
    origin: 'Chile',
    species: mktSpeciesSale(s.species),
    source: 'kuai-total-sales',
    fromOwnSales: true,
    client: s.client || '',
    vesselCode: s.vesselCode || '',
    office: isOurOffice(s.client),
  };
}
/** Hint when Total Sales exist but current chips hide them (e.g. Packing 2*2.5KG vs our 5KG). */
function mktOwnFilterHint() {
  let all = [];
  try { all = mktOwnSalesRows(); } catch { return ''; }
  if (!all.length) return '';
  const shown = all.filter(mktPass).length;
  const hidden = all.length - shown;
  if (!hidden) return '';
  const packs = [...new Set(all.map(r => r.packing))].join(', ');
  const mkts = [...new Set(all.map(r => r.market))].join(', ');
  return ` ${hidden} our sales hidden by filters (ours are mostly ${packs || '—'} · ${mkts || '—'} — set Packing / Market / Size to match or All).`;
}
function mktOwnSalesRows() {
  try {
    return allSales().map(saleToMktRow).filter(r =>
      r && r.variety === 'SANTINA'
      && (r.packing === '2.5KG' || r.packing === '2*2.5KG')
      && mktGesexName(r.label));
  } catch { return []; }
}
/** Diarios + Total Sales (raw, before filters). */
function mktAllRawRows() {
  return [...(state.mkt.data?.rows || []), ...mktOwnSalesRows()];
}
function mktFilteredRows() {
  return mktAllRawRows().filter(mktPass);
}
/** Merge Total Sales dimensions into filter option lists. */
function mktOptionsWithOwn(opts) {
  const o = { ...(opts || {}) };
  const own = mktOwnSalesRows();
  if (!own.length) return o;
  const merge = (key, pick) => {
    const set = new Set(o[key] || []);
    for (const r of own) { const v = pick(r); if (v && v !== '—') set.add(v); }
    o[key] = [...set].sort((a, b) => String(a).localeCompare(String(b)));
  };
  merge('varieties', r => r.variety);
  merge('packings', r => r.packing);
  merge('calibres', r => r.calibre);
  merge('markets', r => r.market);
  merge('labels', r => r.label);
  merge('transports', r => r.transport);
  merge('origins', r => r.origin);
  merge('species', r => r.species);
  return o;
}
function mktAttachOwnToRanks(ranks, ownRows) {
  const byLab = new Map();
  for (const r of mktLabelRows(ownRows)) {
    const k = r.label;
    if (!byLab.has(k)) byLab.set(k, []);
    byLab.get(k).push(r.price);
  }
  const seen = new Set();
  for (const r of ranks) {
    const prices = byLab.get(r.label);
    if (prices?.length) {
      const s = mktAvgStd(prices);
      r.hasOwn = true;
      r.ownAvg = s.avg;
      r.ownN = s.n;
      seen.add(r.label);
    }
  }
  for (const [lab, prices] of byLab) {
    if (seen.has(lab)) continue;
    const s = mktAvgStd(prices);
    const sample = ownRows.find(r => (r.label || r.variety) === lab) || {};
    ranks.push({
      label: lab, avg: s.avg, std: s.std, n: s.n,
      hasOwn: true, ownOnly: true, ownAvg: s.avg, ownN: s.n,
      varieties: [...new Set(ownRows.filter(r => r.label === lab).map(r => r.variety))],
      packings: [...new Set(ownRows.filter(r => r.label === lab).map(r => r.packing))],
      calibres: [...new Set(ownRows.filter(r => r.label === lab).map(r => r.calibre))],
      markets: [...new Set(ownRows.filter(r => r.label === lab).map(r => r.market))],
    });
  }
  return ranks;
}
function mktOwnBadge(r) {
  if (!r?.hasOwn) return '';
  const tip = r.ownOnly
    ? `Our Total Sales only · ¥${r.ownAvg ?? r.avg} (n=${r.ownN || r.n || 0})`
    : `Our Total Sales · ¥${r.ownAvg} (n=${r.ownN || 0})`;
  return ` <span class="mkt-own-badge" title="${esc(tip)}">★</span>${r.ownAvg != null && !r.ownOnly ? ` <small class="mkt-own-avg">ours ¥${r.ownAvg}</small>` : ''}`;
}
function mktAvgStd(vals) {
  if (!vals.length) return { avg: null, std: 0, n: 0 };
  const n = vals.length, avg = vals.reduce((a, b) => a + b, 0) / n;
  const std = n > 1 ? Math.sqrt(vals.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1)) : 0;
  return { avg: Math.round(avg * 10) / 10, std: Math.round(std * 10) / 10, n };
}
function mktBucketKey(r) {
  return state.mkt.grain === 'day' ? r.date : `W${r.week}`;
}
function mktSortKeys(keys) {
  return keys.sort((a, b) => {
    if (state.mkt.grain === 'day') return a.localeCompare(b);
    return Number(String(a).replace(/\D/g, '')) - Number(String(b).replace(/\D/g, ''));
  });
}
function mktSeries(rows) {
  const map = new Map(); // key -> prices[]
  for (const r of rows) {
    const key = mktBucketKey(r);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r.price);
  }
  return mktSortKeys([...map.keys()]).map(k => ({ key: k, ...mktAvgStd(map.get(k)) }));
}
function mktAlignSeriesPoints(keys, points) {
  const by = new Map((points || []).map(p => [p.key, p]));
  return keys.map(k => by.get(k) || { key: k, avg: null, std: 0, n: 0 });
}
/** Diarios series (+ Compare markets), plus gold "Our sales" when Total Sales match filters. */
function mktChartSeries(rows) {
  const marketRows = (rows || []).filter(r => !r.fromOwnSales);
  const ownRows = (rows || []).filter(r => r.fromOwnSales);
  let lines;
  if (!state.mkt.compareMarkets) {
    lines = [{ name: state.mkt.compareGesex ? 'Market average' : 'Market (Diarios)', color: '#29e0c4', points: mktSeries(marketRows) }];
  } else {
    const markets = mktKnownMarkets();
    const keys0 = mktSortKeys([...new Set(marketRows.map(mktBucketKey).filter(Boolean))]);
    lines = markets.map(name => {
      const byKey = new Map();
      for (const r of marketRows) {
        if (r.market !== name) continue;
        const k = mktBucketKey(r);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(r.price);
      }
      return {
        name,
        color: MKT_MARKET_COLORS[name] || '#29e0c4',
        points: keys0.map(k => ({ key: k, ...mktAvgStd(byKey.get(k) || []) })),
      };
    }).filter(s => s.points.some(p => p.avg != null));
    if (!lines.length) lines = [{ name: 'Market (Diarios)', color: '#29e0c4', points: mktSeries(marketRows) }];
  }
  if (state.mkt.compareGesex && state.mkt.tab === 'chart') {
    const spec = [['Qilin', '#ffd23f'], ['Qidu', '#ff5d8f']];
    const parts = spec
      .filter(([name]) => !state.mkt.gesex.size || state.mkt.gesex.has(name))
      .map(([name, color]) => ({
        name, color, own: true,
        points: mktSeries(ownRows.filter(r => mktGesexName(r.label) === name)),
      }))
      .filter(s => s.points.some(p => p.avg != null));
    const keys = mktSortKeys([...new Set([
      ...lines.flatMap(l => (l.points || []).map(p => p.key)),
      ...parts.flatMap(l => l.points.map(p => p.key)),
    ].filter(Boolean))]);
    if (keys.length) {
      lines = lines.map(l => ({ ...l, points: mktAlignSeriesPoints(keys, l.points) }));
      for (const p of parts) lines.push({ ...p, points: mktAlignSeriesPoints(keys, p.points) });
    }
  } else if (ownRows.length) {
    const ownPts = mktSeries(ownRows);
    const keys = mktSortKeys([...new Set([
      ...lines.flatMap(l => (l.points || []).map(p => p.key)),
      ...ownPts.map(p => p.key),
    ].filter(Boolean))]);
    lines = lines.map(l => ({ ...l, points: mktAlignSeriesPoints(keys, l.points) }));
    lines.push({ name: 'Our sales', color: MKT_OWN_COLOR, own: true, points: mktAlignSeriesPoints(keys, ownPts) });
  }
  return lines;
}
/** Volume bars only when Variety / Packing / Size are All. Market may be All, SH, GZ, Changsha or Compare both. */
function mktVolumeAllowed() {
  const f = state.mkt.f;
  return !(f.variety?.size || f.packing?.size || f.calibre?.size);
}
/**
 * Volume from Diarios comments (dayStats). Hidden if variety/packing/size filter is on.
 * Market All → sum all markets; one market → that market; Compare both → side-by-side parts.
 * Changsha volume uses NEW arrivals only (新), never old stock (旧).
 */
function mktVolumeSeries(rows) {
  if (!mktVolumeAllowed()) return [];
  const stats = state.mkt.data?.dayStats || [];
  const byDM = new Map(stats.map(s => [`${s.date}|${s.market}`, s]));
  let keys = mktSortKeys([...new Set(rows.map(mktBucketKey).filter(Boolean))]);
  if (!keys.length) {
    keys = mktSortKeys([...new Set(stats.map(s => (state.mkt.grain === 'day' ? s.date : `W${s.week || ''}`)).filter(Boolean))]);
    if (state.mkt.grain === 'week') {
      const isoWeek = iso => {
        const d = new Date(iso + 'T12:00:00');
        if (isNaN(d)) return null;
        const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
        const day = t.getUTCDay() || 7;
        t.setUTCDate(t.getUTCDate() + 4 - day);
        const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
        return Math.ceil((((t - y) / 86400000) + 1) / 7);
      };
      keys = mktSortKeys([...new Set(stats.map(s => {
        const w = s.week || isoWeek(s.date);
        return w ? `W${w}` : '';
      }).filter(Boolean))]);
    }
  }
  const datesFor = key => {
    if (state.mkt.grain === 'day') return [key];
    const fromRows = [...new Set(rows.filter(r => mktBucketKey(r) === key).map(r => r.date))];
    if (fromRows.length) return fromRows;
    const w = Number(String(key).replace(/\D/g, ''));
    return [...new Set(stats.filter(s => {
      const d = new Date(s.date + 'T12:00:00');
      const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      const day = t.getUTCDay() || 7;
      t.setUTCDate(t.getUTCDate() + 4 - day);
      const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
      return Math.ceil((((t - y) / 86400000) + 1) / 7) === w;
    }).map(s => s.date))];
  };
  const marketsWanted = () => {
    if (state.mkt.compareMarkets) return mktKnownMarkets();
    const set = state.mkt.f.market;
    if (set && set.size) return [...set];
    return mktKnownMarkets();
  };
  const sumMarkets = (dates, markets) => {
    let vol = 0, mov = 0, pctSum = 0, pctN = 0;
    for (const d of dates) for (const m of markets) {
      const x = byDM.get(`${d}|${m}`);
      if (!x) continue;
      if (x.vol != null) vol += x.vol;
      if (x.moved != null) mov += x.moved;
      else if (x.vol != null && x.soldPct != null) mov += x.vol * x.soldPct / 100;
      if (x.soldPct != null) { pctSum += x.soldPct; pctN++; }
    }
    const pct = pctN ? Math.round((pctSum / pctN) * 10) / 10
      : (vol > 0 && mov > 0 ? Math.round((mov / vol) * 1000) / 10 : null);
    return { vol: Math.round(vol * 10) / 10, mov: Math.round(mov * 10) / 10, pct };
  };
  if (state.mkt.compareMarkets) {
    return keys.map(key => {
      const dates = datesFor(key);
      const parts = mktKnownMarkets().map(m => ({
        market: m,
        color: MKT_MARKET_COLORS[m] || '#29e0c4',
        ...sumMarkets(dates, [m]),
      }));
      return { key, parts };
    });
  }
  return keys.map(key => ({ key, ...sumMarkets(datesFor(key), marketsWanted()) }));
}
function mktVarietySummary() {
  const set = state.mkt.f.variety;
  if (!set.size) return 'All';
  const arr = [...set];
  return arr.length <= 2 ? arr.join(', ') : `${arr.slice(0, 2).join(', ')} +${arr.length - 2}`;
}
function mktFilterBar(opts, { phone } = {}) {
  const chips = (k, t, vals) => {
    const set = state.mkt.f[k];
    const allOn = !set.size;
    return `<div class="mkt-fg"><b>${t}</b><div class="chips">
      <button type="button" class="chip ${allOn ? 'on' : ''}" data-mktf="${k}" data-mktv="*">All</button>
      ${(vals || []).map(v => `<button type="button" class="chip ${!allOn && set.has(v) ? 'on' : ''}" data-mktf="${k}" data-mktv="${esc(v)}">${esc(v)}</button>`).join('')}
    </div></div>`;
  };
  const compact = (k, t, vals) => {
    const set = state.mkt.f[k];
    const allOn = !set.size;
    // Phone Resume: chips for packing/size so multi-select updates the average. Other phone tabs: single select.
    const resumeMulti = phone && state.mkt.tab === 'resume' && (k === 'calibre' || k === 'packing');
    if (phone && k !== 'calibre' && !resumeMulti) {
      const cur = allOn ? '*' : [...set][0] || '*';
      return `<label class="mkt-fg mkt-sel"><b>${t}</b>
        <select data-mktf="${k}" aria-label="${t}">
          <option value="*" ${cur === '*' ? 'selected' : ''}>All</option>
          ${(vals || []).map(v => `<option value="${esc(v)}" ${!allOn && set.has(v) ? 'selected' : ''}>${esc(v)}</option>`).join('')}
        </select></label>`;
    }
    return chips(k, t, vals);
  };
  const markets = opts.markets || [];
  const mset = state.mkt.f.market;
  const showCompare = state.mkt.tab === 'chart' && markets.length >= 2 && !phone;
  const marketAll = !mset.size && !(showCompare && state.mkt.compareMarkets);
  const weatherCities = ['Shanghai', 'Guangzhou', 'Changsha'];
  const wset = state.mkt.weather;
  const weatherChips = state.mkt.tab === 'chart' && !phone ? `<div class="mkt-fg"><b>Weather</b><div class="chips">
      <button type="button" class="chip ${!wset.size ? 'on' : ''}" data-mktwx="*">Off</button>
      ${weatherCities.map(v => `<button type="button" class="chip ${wset.has(v) ? 'on' : ''}" data-mktwx="${esc(v)}">${esc(v)}</button>`).join('')}
      <button type="button" class="chip ${wset.size === 3 ? 'on' : ''}" data-mktwx="all" title="Overlay temperature for SH / GZ / Changsha">All cities</button>
    </div></div>` : '';
  const notesBlock = state.mkt.tab === 'chart' && !phone ? `<div class="mkt-fg mkt-notes-fg"><b>Notes</b><div class="chips mkt-notes-bar">
      <button type="button" class="btn ghost" data-mktnoteadd="1">Add note</button>
      <label class="mkt-notes-sw" title="Show notes on the chart">
        <input type="checkbox" data-mktnoteson="1" ${state.mkt.notesOn ? 'checked' : ''} aria-label="Show notes on chart">
        <span>${state.mkt.notesOn ? 'Active' : 'Inactive'}</span>
      </label>
      ${state.mkt.notes.length ? `<small class="mkt-note">${state.mkt.notes.length} note${state.mkt.notes.length === 1 ? '' : 's'}</small>` : ''}
    </div></div>` : '';
  const gesexOn = state.mkt.compareGesex && state.mkt.tab === 'chart';
  const gesexSet = state.mkt.gesex || new Set();
  const gesexChip = name => `<button type="button" class="chip ${gesexOn && gesexSet.has(name) ? 'on' : ''}" data-mktgesex="${name}">${name}</button>`;
  const gesexBlock = state.mkt.tab === 'chart' ? `<div class="mkt-fg"><b>GESEX</b><div class="chips">
      ${gesexChip('Qilin')}
      ${gesexChip('Qidu')}
      <button type="button" class="chip mkt-compare ${gesexOn ? 'on' : ''}" data-mktgesexcompare="1" title="Qilin and Qidu, each as its own line, against the average market price">Compare</button>
    </div></div>` : '';
  // Resume: market chips (multi-select) so 2–3 cities can sit side by side. Phone chart tab stays single-select.
  const marketChips = (phone && state.mkt.tab !== 'resume')
    ? `<label class="mkt-fg mkt-sel"><b>Market</b>
        <select data-mktf="market" aria-label="Market">
          <option value="*" ${marketAll ? 'selected' : ''}>All</option>
          ${markets.map(v => `<option value="${esc(v)}" ${!marketAll && mset.has(v) ? 'selected' : ''}>${esc(v)}</option>`).join('')}
        </select></label>`
    : `<div class="mkt-fg"><b>Market</b><div class="chips">
      <button type="button" class="chip ${marketAll ? 'on' : ''}" data-mktf="market" data-mktv="*">All</button>
      ${markets.map(v => `<button type="button" class="chip ${!(showCompare && state.mkt.compareMarkets) && !marketAll && mset.has(v) ? 'on' : ''}" data-mktf="market" data-mktv="${esc(v)}">${esc(v)}</button>`).join('')}
      ${showCompare ? `<button type="button" class="chip mkt-compare ${state.mkt.compareMarkets ? 'on' : ''}" data-mktcompare="1" title="One series per market on the chart (Shanghai / Guangzhou / Changsha…)">Compare all</button>` : ''}
    </div></div>`;
  const varietyBlock = phone
    ? compact('variety', 'Variety', opts.varieties)
    : `<div class="mkt-fg"><b>Variety</b>
      <button type="button" class="btn ghost mkt-pick" data-mktmenu="variety">View varieties · ${esc(mktVarietySummary())}</button>
    </div>`;
  const speciesOpts = opts.species?.length ? opts.species : MKT_SPECIES_OPTS;
  const transportOpts = opts.transports?.length ? opts.transports : MKT_TRANSPORT_OPTS;
  const originOpts = opts.origins?.length ? opts.origins : MKT_ORIGIN_OPTS;
  const speciesBlock = compact('species', 'Species', speciesOpts);
  const transportBlock = compact('transport', 'Transport', transportOpts);
  // Origin: Chile / Argentina / Both — Price chart only
  const oset = state.mkt.f.origin;
  const originAll = !oset.size;
  const originBlock = state.mkt.tab === 'chart'
    ? (phone
      ? `<label class="mkt-fg mkt-sel"><b>Origin</b>
          <select data-mktf="origin" aria-label="Origin">
            <option value="*" ${originAll ? 'selected' : ''}>Both</option>
            ${originOpts.map(v => `<option value="${esc(v)}" ${!originAll && oset.has(v) ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select></label>`
      : `<div class="mkt-fg"><b>Origin</b><div class="chips">
          <button type="button" class="chip ${originAll ? 'on' : ''}" data-mktf="origin" data-mktv="*">Both</button>
          ${originOpts.map(v => `<button type="button" class="chip ${!originAll && oset.has(v) ? 'on' : ''}" data-mktf="origin" data-mktv="${esc(v)}">${esc(v)}</button>`).join('')}
        </div></div>`)
    : '';
  const sizeBlock = compact('calibre', 'Size', mktFilterCalibres(opts.calibres));
  const moreArrow = phone ? '' : `<button type="button" class="mkt-filt-arrow" data-mktfiltscroll="1" title="Show Market, Weather, Notes" aria-label="More filters">›</button>`;
  if (phone) {
    return `<div class="mkt-filters mkt-filters-phone">
      ${speciesBlock}
      ${transportBlock}
      ${originBlock}
      ${varietyBlock}
      ${compact('packing', 'Packing', mktFilterPackings(opts.packings))}
      ${gesexBlock}
      ${sizeBlock}
      ${marketChips}
      ${weatherChips}
      ${notesBlock}
    </div>`;
  }
  // One horizontal row: Size then › scrolls to Market / Weather / Notes (no second filter row)
  return `<div class="mkt-filters-row">
    <div class="mkt-filters-scroll" data-mktfiltscrollbox="1">
      <div class="mkt-filters">
        ${speciesBlock}
        ${transportBlock}
        ${originBlock}
        ${varietyBlock}
        ${compact('packing', 'Packing', mktFilterPackings(opts.packings))}
        ${gesexBlock}
        ${sizeBlock}
        ${moreArrow}
        ${marketChips}
        ${weatherChips}
        ${notesBlock}
      </div>
    </div>
  </div>`;
}
async function loadMktNotes() {
  if (REMOTE) {
    if (!state.mkt.notesLoaded && Array.isArray(state.mkt._snapNotes)) {
      state.mkt.notes = state.mkt._snapNotes;
      state.mkt.notesLoaded = true;
    }
    return;
  }
  try {
    const r = await api('/api/market-notes');
    state.mkt.notes = r.notes || [];
    state.mkt.notesLoaded = true;
  } catch (e) {
    console.warn('[mkt notes]', e.message);
  }
}
function mktNoteBucket(note) {
  if (state.mkt.grain === 'day') return note.date;
  const w = isISO(note.date) ? isoWeek(note.date).w : null;
  return w != null ? `W${w}` : note.date;
}
/** Note markets for the Add-note selector. All = every market now and any added later. */
function mktNoteMarketOptions() {
  const cities = mktKnownMarkets();
  return ['*', ...cities];
}
function mktNoteMarketLabel(m) {
  return !m || m === '*' || m === 'All' ? 'All' : m;
}
/** All notes show everywhere; city notes show on that city, All filter, or Compare. */
function mktNoteVisible(note) {
  const m = note.market || '*';
  if (m === '*' || m === 'All') return true;
  if (state.mkt.compareMarkets) return true;
  const f = state.mkt.f.market;
  if (!f.size) return true;
  return f.has(m);
}
function mktNoteDefaultMarket() {
  const f = state.mkt.f.market;
  if (f.size === 1) return [...f][0];
  return '*';
}
function openMktNoteDialog() {
  closeMktMenus();
  document.querySelectorAll('.mkt-note-dlg').forEach(el => el.remove());
  const sel = mktNoteDefaultMarket();
  const opts = mktNoteMarketOptions().map(m => {
    const val = m === '*' ? '*' : m;
    const label = mktNoteMarketLabel(m);
    return `<option value="${esc(val)}" ${sel === val ? 'selected' : ''}>${esc(label)}</option>`;
  }).join('');
  const box = document.createElement('div');
  box.className = 'mkt-dlg mkt-note-dlg';
  box.innerHTML = `<div class="mkt-dlg-card mkt-note-card">
    <div class="mkt-dlg-head"><b>Add note</b>
      <button type="button" class="x" data-mktnotedismiss="1" aria-label="Close">×</button></div>
    <label class="mkt-note-field"><span>Date</span>
      <input type="date" id="mktNoteDate" value="${esc(todayISO())}" required></label>
    <label class="mkt-note-field"><span>Market</span>
      <select id="mktNoteMarket" aria-label="Market for this note">${opts}</select></label>
    <label class="mkt-note-field"><span>Note</span>
      <textarea id="mktNoteText" rows="5" placeholder="Write the note for this date…" required></textarea></label>
    <div class="op-foot">
      <button type="button" class="btn ghost" data-mktnotedismiss="1">Cancel</button>
      <button type="button" class="btn hot" data-mktnotesave="1">Save note</button>
    </div>
  </div>`;
  document.body.appendChild(box);
  $('#mktNoteText')?.focus();
}
async function saveMktNoteFromDialog() {
  const date = $('#mktNoteDate')?.value;
  const text = ($('#mktNoteText')?.value || '').trim();
  let market = ($('#mktNoteMarket')?.value || '*').trim();
  if (market === 'All') market = '*';
  if (!date || !text) { toast('Choose a date and write a note.', true); return; }
  if (REMOTE || state.viewOnly || !state.edit) { toast('Turn on Edit mode on the PC to add notes.', true); return; }
  try {
    const note = await api('/api/market-notes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, text, market }),
    });
    state.mkt.notes.push(note);
    state.mkt.notesOn = true;
    document.querySelectorAll('.mkt-note-dlg').forEach(el => el.remove());
    toast(`Note saved for ${fmt(date)} · ${mktNoteMarketLabel(note.market)}.`);
    renderMarketPrices();
  } catch (e) { toast('Could not save note: ' + e.message, true); }
}
function mktDrawNoteMark(ctx, x, y) {
  // Distinctive bookmark / flag marker for chart notes
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = '#ffd23f';
  ctx.strokeStyle = '#1a1a12';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-5, -10); ctx.lineTo(6, -10); ctx.lineTo(6, 2); ctx.lineTo(0, -2); ctx.lineTo(-5, 2);
  ctx.closePath();
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#1a1a12';
  ctx.beginPath(); ctx.arc(0.5, -6, 1.4, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}
/** Shared-label highlight colors across Resume market columns (same label → same tint). */
const MKT_RESUME_MATCH_COLORS = [
  'rgba(255, 210, 63, 0.38)',
  'rgba(95, 168, 255, 0.38)',
  'rgba(255, 138, 76, 0.38)',
  'rgba(201, 160, 255, 0.38)',
  'rgba(41, 224, 196, 0.38)',
  'rgba(255, 120, 160, 0.38)',
  'rgba(180, 220, 80, 0.38)',
  'rgba(120, 200, 200, 0.38)',
];
function mktResumeLabKey(lab) {
  return String(lab || '—').trim().toUpperCase();
}
function mktResumeLabRows(rows) {
  const byLab = new Map();
  for (const r of rows) {
    const lab = r.label || r.exporter || '—';
    if (!byLab.has(lab)) byLab.set(lab, { market: [], own: [] });
    (r.fromOwnSales ? byLab.get(lab).own : byLab.get(lab).market).push(r.price);
  }
  return [...byLab.entries()].map(([lab, g]) => {
    const marketStats = mktAvgStd(g.market);
    const ownStats = mktAvgStd(g.own);
    const hasOwn = g.own.length > 0;
    const ownOnly = hasOwn && !g.market.length;
    const stats = ownOnly ? ownStats : marketStats;
    return {
      lab,
      ...stats,
      hasOwn,
      ownOnly,
      ownAvg: ownStats.avg,
      ownN: ownStats.n,
    };
  }).sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0) || a.lab.localeCompare(b.lab));
}
/** Labels present in 2+ markets → color index for cross-column highlighting. */
function mktResumeMatchMap(marketBlocks) {
  const counts = new Map();
  for (const block of marketBlocks) {
    const seen = new Set();
    for (const r of block.labRows) {
      const k = mktResumeLabKey(r.lab);
      if (seen.has(k)) continue;
      seen.add(k);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const shared = [...counts.entries()].filter(([, n]) => n >= 2).map(([k]) => k).sort();
  const map = new Map();
  shared.forEach((k, i) => map.set(k, i % MKT_RESUME_MATCH_COLORS.length));
  return map;
}
function mktResumeTableHtml(dayRows, labRows, { narrow, matchMap } = {}) {
  if (!labRows.length) return '<div class="empty">No prices.</div>';
  const showSizes = !narrow;
  return `<div class="mkt-table-wrap mkt-resume-table${narrow ? ' mkt-resume-narrow' : ''}">
    <table class="mkt-table"><thead><tr>
      <th class="rank">#</th><th>Label</th><th class="num">Avg ¥</th><th class="num">n</th>
      ${showSizes ? '<th>Sizes</th>' : ''}
    </tr></thead>
    <tbody>${labRows.map((r, i) => {
      const sizes = showSizes
        ? [...new Set(dayRows.filter(x => (x.label || x.exporter || '—') === r.lab).map(x => x.calibre))].join(', ')
        : '';
      const mi = matchMap?.get(mktResumeLabKey(r.lab));
      const bg = mi != null ? MKT_RESUME_MATCH_COLORS[mi] : '';
      const trStyle = bg ? ` style="background:${bg}"` : '';
      const ownCls = r.hasOwn ? ' class="mkt-own-row"' : '';
      return `<tr${ownCls}${trStyle}><td class="rank">${i + 1}</td><td><b>${esc(r.lab)}</b>${mktOwnBadge(r)}</td>
        <td class="num">¥${r.avg ?? '—'}${r.std ? ` <small>±${r.std}</small>` : ''}</td>
        <td class="num">${r.n}</td>${showSizes ? `<td>${esc(sizes)}</td>` : ''}</tr>`;
    }).join('')}</tbody></table>
  </div>`;
}
function mktResumeAvgCard(title, stats, { total, note, own } = {}) {
  const nPrices = stats.nPrices != null ? stats.nPrices : stats.n;
  return `<div class="mkt-card${total ? ' mkt-card-total' : ''}${own ? ' mkt-card-own' : ''}">
    <b>${esc(title)}</b>
    <em>${stats.avg != null ? `¥${stats.avg}` : '—'}</em>
    <small>${nPrices != null ? `${nPrices} price${nPrices === 1 ? '' : 's'}` : ''}${stats.std ? ` · ±${stats.std}` : ''}${note ? ` · ${esc(note)}` : ''}</small>
  </div>`;
}
/** Prices Resume: cards for the selected day + current filters. */
function mktResumeHtml(allRows) {
  const dates = [...new Set(mktAllRawRows().map(r => r.date).filter(Boolean))].sort().reverse();
  if (!state.mkt.resumeDate || !dates.includes(state.mkt.resumeDate)) {
    state.mkt.resumeDate = dates[0] || state.mkt.data?.updatedTo || todayISO();
  }
  const day = state.mkt.resumeDate;
  // Always re-apply active filters (variety / packing / size / market) so averages move when chips change
  const dayRows = (allRows || []).filter(r => r.date === day && mktPass(r));
  const marketDay = dayRows.filter(r => !r.fromOwnSales);
  const ownDay = dayRows.filter(r => r.fromOwnSales);
  const mset = state.mkt.f.market;
  // 2+ markets selected → side-by-side narrow columns; else one combined board
  const multiMkts = mset.size >= 2
    ? MKT_MARKET_ORDER.filter(m => mset.has(m)).concat([...mset].filter(m => !MKT_MARKET_ORDER.includes(m)).sort())
    : null;
  const filtHint = [
    state.mkt.f.variety.size ? [...state.mkt.f.variety].join(', ') : 'All varieties',
    state.mkt.f.packing.size ? [...state.mkt.f.packing].join(', ') : 'All packing',
    state.mkt.f.calibre.size ? [...state.mkt.f.calibre].join(', ') : 'All sizes',
    mset.size ? [...mset].join(', ') : 'All markets',
  ].join(' · ');
  const ownCard = ownDay.length
    ? mktResumeAvgCard('Our sales (Total Sales)', mktAvgStd(ownDay.map(r => r.price)), { own: true, note: 'declared by clients' })
    : '';

  let avgBlock = '';
  let tablesBlock = '';
  if (!dayRows.length) {
    avgBlock = `<div class="mkt-cards">${mktResumeAvgCard('Average opening price', { avg: null, n: 0, std: 0 }, { note: 'no rows for these filters' })}</div>`;
    tablesBlock = '<div class="empty">No prices for this date with the current filters.</div>';
  } else if (multiMkts) {
    const blocks = multiMkts.map(market => {
      const rows = dayRows.filter(r => r.market === market);
      const labRows = mktResumeLabRows(rows);
      const stats = mktAvgStd(rows.filter(r => !r.fromOwnSales).map(r => r.price));
      return { market, rows, labRows, stats };
    });
    const matchMap = mktResumeMatchMap(blocks);
    // Total = Diarios only across selected cities (Our sales shown in gold card)
    const totalStats = mktAvgStd(marketDay.map(r => r.price));
    const cityAvgs = blocks.map(b => b.stats.avg).filter(a => a != null);
    const meanCities = cityAvgs.length
      ? Math.round((cityAvgs.reduce((a, b) => a + b, 0) / cityAvgs.length) * 10) / 10
      : null;
    const cityNote = meanCities != null
      ? `Diarios · city avgs mean ¥${meanCities}`
      : 'Diarios filtered prices';
    avgBlock = `<div class="mkt-cards mkt-cards-total">${mktResumeAvgCard('Total average opening price', totalStats, { total: true, note: cityNote })}</div>
      <div class="mkt-cards mkt-cards-cities n${blocks.length}">${blocks.map(b => mktResumeAvgCard(`${b.market} · average opening price`, b.stats)).join('')}${ownCard}</div>`;
    tablesBlock = `<div class="mkt-resume-cols n${blocks.length}">${blocks.map(b => `
      <div class="mkt-resume-col">
        <div class="mkt-resume-col-head">${esc(b.market)} <small class="mkt-note">${b.stats.n || 0} Diarios · ${b.rows.filter(r => r.fromOwnSales).length} ours</small></div>
        ${mktResumeTableHtml(b.rows, b.labRows, { narrow: true, matchMap })}
      </div>`).join('')}</div>`;
  } else {
    const stats = mktAvgStd(marketDay.map(r => r.price));
    const labRows = mktResumeLabRows(dayRows);
    const title = mset.size === 1
      ? `${[...mset][0]} · average opening price`
      : 'Average opening price (Diarios)';
    avgBlock = `<div class="mkt-cards">${mktResumeAvgCard(title, stats, { note: 'Diarios' })}${ownCard}</div>`;
    tablesBlock = mktResumeTableHtml(dayRows, labRows, { narrow: false });
  }

  return `<div class="mkt-resume">
    <div class="mkt-resume-date">
      <label><b>Date</b>
        <input type="date" id="mktResumeDate" value="${esc(day)}" max="${esc(dates[0] || day)}" aria-label="Resume date">
      </label>
      <span class="mkt-note">${esc(filtHint)} · <b>${marketDay.length}</b> Diarios · <b>${ownDay.length}</b> our sales</span>
    </div>
    ${avgBlock}
    ${tablesBlock}
  </div>`;
}
async function mktEnsureWeather(keys) {
  const cities = [...state.mkt.weather];
  if (!cities.length || state.mkt.grain !== 'day') return null;
  const days = keys.filter(isISO).sort();
  if (!days.length) return null;
  const start = days[0], end = days[days.length - 1];
  const sig = `${start}|${end}|${cities.slice().sort().join(',')}`;
  if (state.mkt.weatherData?.sig === sig) return state.mkt.weatherData;
  state.mkt.weatherLoading = true;
  try {
    const q = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&cities=${encodeURIComponent(cities.join(','))}`;
    const data = await api('/api/market-weather?' + q);
    state.mkt.weatherData = { ...data, sig };
    return state.mkt.weatherData;
  } catch (e) {
    console.warn('[mkt weather]', e.message);
    return null;
  } finally {
    state.mkt.weatherLoading = false;
  }
}
function closeMktMenus() {
  document.querySelectorAll('.mkt-pop').forEach(el => el.remove());
}
function placeMktPop(anchor, html) {
  closeMktMenus();
  const box = document.createElement('div');
  box.className = 'mkt-pop opbox';
  box.innerHTML = html;
  document.body.appendChild(box);
  const r = anchor.getBoundingClientRect();
  const w = box.offsetWidth, h = box.offsetHeight;
  let left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
  let top = r.bottom + 6;
  if (top + h > innerHeight - 8) top = Math.max(8, r.top - 6 - h);
  box.style.left = left + 'px';
  box.style.top = top + 'px';
  return box;
}
function openMktVarietyMenu(anchor) {
  const vals = mktOptionsWithOwn(state.mkt.data?.options || {}).varieties || [];
  const set = state.mkt.f.variety;
  const box = placeMktPop(anchor, `<div class="op-head">Varieties</div>
    <div class="mkt-pop-act"><button type="button" class="btn ghost" data-mktf="variety" data-mktv="*">All</button></div>
    <div class="mkt-pop-list chips">${vals.map(v => `<button type="button" class="chip ${set.has(v) ? 'on' : ''}" data-mktf="variety" data-mktv="${esc(v)}">${esc(v)}</button>`).join('')}</div>
    <div class="op-foot"><button type="button" class="btn hot" data-mktmenudone="1">Done</button></div>`);
  return box;
}
function openMktViewMenu(anchor) {
  return placeMktPop(anchor, `<div class="op-head">View</div>
    <div class="chips mkt-pop-list">
      <button type="button" class="chip ${state.mkt.grain === 'week' ? 'on' : ''}" data-mktgrain="week">By week</button>
      <button type="button" class="chip ${state.mkt.grain === 'day' ? 'on' : ''}" data-mktgrain="day">By day</button>
    </div>`);
}
function openMktChartMenu(anchor) {
  return placeMktPop(anchor, `<div class="op-head">Chart type</div>
    <div class="chips mkt-pop-list">
      <button type="button" class="chip ${state.mkt.chart === 'line' ? 'on' : ''}" data-mktchart="line">Line chart</button>
      <button type="button" class="chip ${state.mkt.chart === 'bar' ? 'on' : ''}" data-mktchart="bar">Bars + std. dev.</button>
      <button type="button" class="chip ${state.mkt.chart === 'linevol' ? 'on' : ''}" data-mktchart="linevol">Price Line Chart + Volume</button>
    </div>`);
}
function mktRankingTableHtml(ranks) {
  if (!ranks?.length) return '<div class="empty">No label rows for these filters.</div>';
  return `<table class="mkt-table"><thead><tr>
      <th class="rank">#</th><th>Label</th><th class="num">Avg ¥</th><th class="num">n</th><th>Varieties</th><th>Packing</th><th>Sizes</th>
    </tr></thead><tbody>${ranks.map((r, i) => `<tr${r.hasOwn ? ' class="mkt-own-row"' : ''}>
      <td class="rank">${i + 1}</td><td><b>${esc(r.label)}</b>${mktOwnBadge(r)} <small>${esc((r.markets || []).join(', '))}</small></td>
      <td class="num">¥${r.avg ?? '—'}${r.std ? ` <small>±${r.std}</small>` : ''}</td>
      <td class="num">${r.n}</td>
      <td>${esc((r.varieties || []).slice(0, 4).join(', '))}</td>
      <td>${esc((r.packings || []).slice(0, 4).join(', '))}</td>
      <td>${esc((r.calibres || []).slice(0, 6).join(', '))}</td>
    </tr>`).join('')}</tbody></table>`;
}
/** Overall week table: avg place / days / top-3 (consistency podium). */
function mktConsistencyTableHtml(ranks) {
  if (!ranks?.length) return '<div class="empty">No label rows for these filters.</div>';
  return `<table class="mkt-table"><thead><tr>
      <th class="rank">#</th><th>Label</th><th class="num">Avg place</th><th class="num">Days</th><th class="num">Top 3</th><th class="num">Avg ¥</th><th>Varieties</th><th>Packing</th><th>Sizes</th>
    </tr></thead><tbody>${ranks.map((r, i) => `<tr${r.hasOwn ? ' class="mkt-own-row"' : ''}>
      <td class="rank">${i + 1}</td><td><b>${esc(r.label)}</b>${mktOwnBadge(r)} <small>${esc((r.markets || []).join(', '))}</small></td>
      <td class="num">${r.avgPlace}</td>
      <td class="num">${r.days}</td>
      <td class="num">${r.top3}</td>
      <td class="num">¥${r.avg ?? '—'}${r.std ? ` <small>±${r.std}</small>` : ''}</td>
      <td>${esc((r.varieties || []).slice(0, 4).join(', '))}</td>
      <td>${esc((r.packings || []).slice(0, 4).join(', '))}</td>
      <td>${esc((r.calibres || []).slice(0, 6).join(', '))}</td>
    </tr>`).join('')}</tbody></table>`;
}
/** Per-day label rankings inside one week (filtered rows). */
function mktWeekDayRankings(rows, week) {
  const use = mktLabelRows(rows).filter(r => String(r.week) === String(week) && r.date);
  const byDate = new Map();
  for (const r of use) {
    if (!byDate.has(r.date)) byDate.set(r.date, new Map());
    mktPushLabel(byDate.get(r.date), r);
  }
  return [...byDate.keys()].sort().map(date => ({
    date,
    ranks: mktRankFromMap(byDate.get(date)),
  }));
}
/** Week podium from daily places — lower avg place wins (only days the label quoted). */
function mktWeekConsistencyRanking(dayBlocks) {
  const byLabel = new Map();
  for (const day of dayBlocks || []) {
    (day.ranks || []).forEach((r, i) => {
      const place = i + 1;
      if (!byLabel.has(r.label)) {
        byLabel.set(r.label, {
          label: r.label,
          places: [],
          dayAvgs: [],
          top3: 0,
          varieties: new Set(),
          packings: new Set(),
          calibres: new Set(),
          markets: new Set(),
          n: 0,
        });
      }
      const o = byLabel.get(r.label);
      o.places.push(place);
      if (r.avg != null) o.dayAvgs.push(r.avg);
      if (place <= 3) o.top3 += 1;
      o.n += r.n || 0;
      for (const v of r.varieties || []) o.varieties.add(v);
      for (const v of r.packings || []) o.packings.add(v);
      for (const v of r.calibres || []) o.calibres.add(v);
      for (const v of r.markets || []) o.markets.add(v);
    });
  }
  return [...byLabel.values()].map(o => {
    const avgPlace = o.places.reduce((a, b) => a + b, 0) / o.places.length;
    const priceStats = mktAvgStd(o.dayAvgs);
    return {
      label: o.label,
      avgPlace: Math.round(avgPlace * 100) / 100,
      days: o.places.length,
      top3: o.top3,
      avg: priceStats.avg,
      std: priceStats.std,
      n: o.n,
      varieties: [...o.varieties],
      packings: [...o.packings],
      calibres: [...o.calibres],
      markets: [...o.markets],
    };
  }).sort((a, b) =>
    (a.avgPlace - b.avgPlace)
    || (b.top3 - a.top3)
    || ((b.avg ?? 0) - (a.avg ?? 0))
    || a.label.localeCompare(b.label)
  );
}
function openMktWeekRanking(week) {
  closeMktMenus();
  const rows = mktFilteredRows();
  const own = rows.filter(r => r.fromOwnSales);
  const days = mktWeekDayRankings(rows.filter(r => !r.fromOwnSales), week).map(d => ({
    ...d,
    ranks: mktAttachOwnToRanks(d.ranks, own.filter(r => r.date === d.date)),
  }));
  const overall = mktAttachOwnToRanks(mktWeekConsistencyRanking(days), own.filter(r => String(r.week) === String(week)));
  const daySections = days.length
    ? days.map(d => `<section class="mkt-week-day">
        <h4 class="mkt-week-day-h">${esc(fmt(d.date) || d.date)}</h4>
        <div class="mkt-table-wrap">${mktRankingTableHtml(d.ranks)}</div>
      </section>`).join('')
    : '<div class="empty">No days with label prices for this week.</div>';
  const box = document.createElement('div');
  box.className = 'mkt-dlg';
  box.innerHTML = `<div class="mkt-dlg-card mkt-dlg-week">
    <div class="mkt-dlg-head"><b>Week ${esc(String(week))} · label ranking</b>
      <button type="button" class="x" data-mktmenudone="1" aria-label="Close">×</button></div>
    <p class="mkt-note">Overall = consistency of daily places (lower avg place wins). ★ = our Total Sales. Same filters as above.</p>
    <div class="mkt-dlg-body">
      <section class="mkt-week-overall">
        <h4 class="mkt-week-day-h">Overall (week)</h4>
        <div class="mkt-table-wrap">${mktConsistencyTableHtml(overall)}</div>
      </section>
      ${daySections}
    </div>
  </div>`;
  document.body.appendChild(box);
  state.mkt.openWeek = week;
  return box;
}
function openMktOverallRanking() {
  closeMktMenus();
  const rows = mktFilteredRows();
  const ranks = mktOverallLabelRanking(rows);
  const box = document.createElement('div');
  box.className = 'mkt-dlg';
  box.innerHTML = `<div class="mkt-dlg-card">
    <div class="mkt-dlg-head"><b>Overall · label ranking (all weeks)</b>
      <button type="button" class="x" data-mktmenudone="1" aria-label="Close">×</button></div>
    <p class="mkt-note">Diarios averages · ★ = our Total Sales (declared prices). Same filters as above.</p>
    <div class="mkt-table-wrap mkt-dlg-body">${mktRankingTableHtml(ranks)}</div>
  </div>`;
  document.body.appendChild(box);
  state.mkt.openWeek = 'overall';
  return box;
}
function mktTipEl(wrap) {
  let tip = wrap?.querySelector('.mkt-tip');
  if (!tip && wrap) {
    tip = document.createElement('div');
    tip.className = 'mkt-tip';
    tip.hidden = true;
    wrap.appendChild(tip);
  }
  return tip;
}
function mktPointLabel(key) {
  if (state.mkt.grain === 'day') return fmt(key) || String(key);
  return String(key).startsWith('W') ? `Week ${String(key).replace(/\D/g, '')}` : String(key);
}
/** Labels (and avg ¥) that make up a chart point, with current filters. */
function mktLabelsForHit(h) {
  const ownHit = !!(h.own || h.name === 'Our sales');
  const marketAvgNames = new Set(['All markets', 'All', 'Market (Diarios)', 'Our sales']);
  const rows = mktFilteredRows().filter(r => {
    if (mktBucketKey(r) !== h.key) return false;
    if (ownHit) return !!r.fromOwnSales;
    if (r.fromOwnSales) return false;
    if (h.name && !marketAvgNames.has(h.name) && r.market !== h.name) return false;
    return true;
  });
  const by = new Map();
  for (const r of rows) {
    const lab = ownHit
      ? `${(r.label || r.exporter || '—').trim() || '—'} · ${weChatClient(r.client) || r.client || '—'}`
      : ((r.label || r.exporter || '—').trim() || '—');
    if (!by.has(lab)) by.set(lab, []);
    by.get(lab).push(r.price);
  }
  return [...by.entries()].map(([label, prices]) => ({ label, ...mktAvgStd(prices), own: ownHit }))
    .sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0) || a.label.localeCompare(b.label));
}
function mktHitAt(canvas, x, y) {
  const hits = canvas._mktHits || [];
  let best = null, bestD = Infinity;
  // Chart notes first
  for (const h of hits) {
    if (h.kind !== 'note') continue;
    const d = Math.hypot(x - h.cx, y - h.cy);
    if (d < 16 && d < bestD) { bestD = d; best = h; }
  }
  if (best) return best;
  // Rain markers
  bestD = Infinity;
  for (const h of hits) {
    if (h.kind !== 'rain') continue;
    const d = Math.hypot(x - h.cx, y - h.cy);
    if (d < 14 && d < bestD) { bestD = d; best = h; }
  }
  if (best) return best;
  bestD = Infinity;
  for (const h of hits) {
    if (h.kind !== 'bar' && h.kind !== 'vol') continue;
    if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue;
    const d = Math.abs(x - (h.x0 + h.x1) / 2);
    if (d < bestD) { bestD = d; best = h; }
  }
  if (!best) {
    bestD = 18;
    for (const h of hits) {
      if (h.kind !== 'point' && h.kind !== 'wtemp') continue;
      const d = Math.hypot(x - h.cx, y - h.cy);
      if (d < bestD) { bestD = d; best = h; }
    }
  }
  if (!best && state.mkt.grain === 'day') {
    bestD = Infinity;
    for (const h of hits) {
      if (h.kind !== 'axis') continue;
      if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue;
      const d = Math.abs(x - (h.x0 + h.x1) / 2);
      if (d < bestD) { bestD = d; best = h; }
    }
  }
  return best;
}
function mktPlaceTip(tip, canvas, clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = clientX - r.left + 14, top = clientY - r.top - th - 10;
  if (left + tw > r.width - 6) left = clientX - r.left - tw - 14;
  if (top < 4) top = clientY - r.top + 16;
  tip.style.left = Math.max(4, left) + 'px';
  tip.style.top = Math.max(4, top) + 'px';
}
function mktVolTipHtml(best) {
  const mkt = best.market ? `<b style="color:${best.color || '#ccc'}">${esc(best.market)}</b> · ` : '';
  const vol = best.vol != null ? best.vol : '—';
  let mov = best.mov;
  if (mov == null && best.vol != null && best.pct != null) mov = Math.round(best.vol * best.pct / 100 * 10) / 10;
  const soldLine = mov != null && best.pct != null
    ? `<div><b>${mov}p</b> sold = <b>${best.pct}%</b></div>`
    : mov != null ? `<div><b>${mov}p</b> sold</div>`
      : best.pct != null ? `<div>sold = <b>${best.pct}%</b></div>`
        : '';
  return `<div class="mkt-tip-k">${esc(mktPointLabel(best.key))}</div>
    <div>${mkt}<b>${vol}</b> pallets arrived</div>${soldLine}`;
}
function mktWeatherTipHtml(best) {
  const win = best.city === 'Changsha' ? 'sale hours 16:00–24:00' : 'sale hours 04:00–10:00';
  return `<div class="mkt-tip-k">${esc(mktPointLabel(best.key))} · ${esc(best.city)}</div>
    <div><b>${best.temp != null ? best.temp + '°C' : '—'}</b> avg during ${win}</div>
    ${best.rain ? `<div class="mkt-tip-rain">Rain in sale window: <b>${best.rainMm} mm</b></div>` : `<div><small>No rain in sale window</small></div>`}
    <div><small>Open-Meteo · Asia/Shanghai</small></div>`;
}
function mktNoteTipHtml(best, { pinned } = {}) {
  const notes = best.notes || [];
  const body = notes.map(n => `<div class="mkt-tip-note"><b>${esc(fmt(n.date))}</b>
    <small class="mkt-tip-mkt">${esc(mktNoteMarketLabel(n.market))}</small>
    <div>${esc(n.text)}</div>
    ${pinned && state.edit ? `<button type="button" class="btn ghost" data-mktnotedel="${n.id}">Delete</button>` : ''}
  </div>`).join('');
  return `<div class="mkt-tip-k">Note · ${esc(mktPointLabel(best.key))}</div>${body || '<small>No note text.</small>'}`;
}
function mktPriceTipHtml(best, hits, { withLabels } = {}) {
  const same = hits.filter(h => h.i === best.i && (h.kind === 'bar' || h.kind === 'point') && h.avg != null);
  const rowsHtml = (same.length > 1 ? same : [best]).map(h => {
    const std = h.std > 0 ? ` <span class="mkt-tip-std">±${h.std}</span>` : '';
    const n = h.n ? ` <small>· n=${h.n}</small>` : '';
    const name = h.name && h.name !== 'All markets' && h.name !== 'All' ? `<b style="color:${h.color}">${esc(h.name)}</b> · ` : '';
    return `<div>${name}¥${h.avg}${std}${n}</div>`;
  }).join('');
  let labelsHtml = '';
  if (withLabels) {
    const labs = mktLabelsForHit(best);
    const head = (best.own || best.name === 'Our sales') ? 'Our Total Sales in this point' : 'Labels in this average';
    labelsHtml = labs.length
      ? `<div class="mkt-tip-labs"><b>${head}</b>${labs.map(l => {
        const std = l.std > 0 ? ` <span class="mkt-tip-std">±${l.std}</span>` : '';
        const star = l.own ? '<span class="mkt-own-badge">★</span> ' : '';
        return `<div>${star}<b>${esc(l.label)}</b> · ¥${l.avg}${std} <small>· n=${l.n}</small></div>`;
      }).join('')}</div>`
      : `<div class="mkt-tip-labs"><small>No labels for this point.</small></div>`;
  } else if (best.kind === 'point') {
    labelsHtml = `<div class="mkt-tip-hint"><small>Click point to see labels</small></div>`;
  }
  return `<div class="mkt-tip-k">${esc(mktPointLabel(best.key))}</div>${rowsHtml}${labelsHtml}`;
}
function bindMktChartHover(canvas) {
  if (!canvas || canvas._mktHoverBound) return;
  canvas._mktHoverBound = true;
  const hide = () => {
    if (canvas._mktTipPinned) return;
    const tip = mktTipEl(canvas.parentElement);
    if (tip) tip.hidden = true;
    canvas.style.cursor = '';
  };
  canvas.addEventListener('mouseleave', hide);
  canvas.addEventListener('mousemove', e => {
    if (canvas._mktTipPinned) return;
    const tip = mktTipEl(canvas.parentElement);
    if (!tip) { hide(); return; }
    const r = canvas.getBoundingClientRect();
    const best = mktHitAt(canvas, e.clientX - r.left, e.clientY - r.top);
    if (!best) { hide(); return; }
    if (best.kind === 'axis') {
      tip.innerHTML = `<div class="mkt-tip-k">${esc(mktPointLabel(best.key))}</div>
        <div>Week <b>${best.week != null ? best.week : '—'}</b></div>`;
      tip.hidden = false;
      canvas.style.cursor = 'default';
    } else if (best.kind === 'vol') {
      tip.innerHTML = mktVolTipHtml(best);
      tip.hidden = false;
      canvas.style.cursor = 'pointer';
    } else if (best.kind === 'note') {
      tip.innerHTML = mktNoteTipHtml(best);
      tip.hidden = false;
      canvas.style.cursor = 'pointer';
    } else if (best.kind === 'rain' || best.kind === 'wtemp') {
      tip.innerHTML = mktWeatherTipHtml(best);
      tip.hidden = false;
      canvas.style.cursor = 'pointer';
    } else {
      tip.innerHTML = mktPriceTipHtml(best, canvas._mktHits || []);
      tip.hidden = false;
      canvas.style.cursor = best.kind === 'point' ? 'pointer' : 'crosshair';
    }
    mktPlaceTip(tip, canvas, e.clientX, e.clientY);
  });
  canvas.addEventListener('click', e => {
    const tip = mktTipEl(canvas.parentElement);
    if (!tip) return;
    const r = canvas.getBoundingClientRect();
    const best = mktHitAt(canvas, e.clientX - r.left, e.clientY - r.top);
    if (best && best.kind === 'note') {
      canvas._mktTipPinned = true;
      tip.classList.add('pinned');
      tip.innerHTML = mktNoteTipHtml(best, { pinned: true })
        + `<div class="mkt-tip-foot"><button type="button" class="btn ghost mkt-tip-x" data-mktunpin="1">Close</button></div>`;
      tip.hidden = false;
      mktPlaceTip(tip, canvas, e.clientX, e.clientY);
      tip.querySelector('[data-mktunpin]')?.addEventListener('click', ev => {
        ev.stopPropagation();
        canvas._mktTipPinned = false;
        tip.classList.remove('pinned');
        tip.hidden = true;
      }, { once: true });
      tip.querySelector('[data-mktnotedel]')?.addEventListener('click', async ev => {
        ev.stopPropagation();
        const id = +ev.currentTarget.dataset.mktnotedel;
        if (!state.edit) { toast('Turn on Edit mode to delete notes.', true); return; }
        try {
          await api('/api/market-notes/' + id, { method: 'DELETE' });
          state.mkt.notes = state.mkt.notes.filter(n => n.id !== id);
          canvas._mktTipPinned = false;
          tip.classList.remove('pinned');
          tip.hidden = true;
          renderMarketPrices();
          toast('Note deleted.');
        } catch (e) { toast(e.message, true); }
      }, { once: true });
      return;
    }
    // Rain / weather point → pin tip with mm + temperature
    if (best && (best.kind === 'rain' || best.kind === 'wtemp')) {
      canvas._mktTipPinned = true;
      tip.classList.add('pinned');
      tip.innerHTML = mktWeatherTipHtml(best)
        + `<div class="mkt-tip-foot"><button type="button" class="btn ghost mkt-tip-x" data-mktunpin="1">Close</button></div>`;
      tip.hidden = false;
      mktPlaceTip(tip, canvas, e.clientX, e.clientY);
      tip.querySelector('[data-mktunpin]')?.addEventListener('click', ev => {
        ev.stopPropagation();
        canvas._mktTipPinned = false;
        tip.classList.remove('pinned');
        tip.hidden = true;
      }, { once: true });
      return;
    }
    // Click a line point → pin tip with labels that compose the average
    if (best && best.kind === 'point') {
      canvas._mktTipPinned = true;
      tip.classList.add('pinned');
      tip.innerHTML = mktPriceTipHtml(best, canvas._mktHits || [], { withLabels: true })
        + `<div class="mkt-tip-foot"><button type="button" class="btn ghost mkt-tip-x" data-mktunpin="1">Close</button></div>`;
      tip.hidden = false;
      mktPlaceTip(tip, canvas, e.clientX, e.clientY);
      tip.querySelector('[data-mktunpin]')?.addEventListener('click', ev => {
        ev.stopPropagation();
        canvas._mktTipPinned = false;
        tip.classList.remove('pinned');
        tip.hidden = true;
      }, { once: true });
      return;
    }
    // Click elsewhere unpins
    if (canvas._mktTipPinned) {
      canvas._mktTipPinned = false;
      tip.classList.remove('pinned');
      tip.hidden = true;
    }
  });
}
function drawMktChart(canvas, seriesList, volSeries, weatherData) {
  if (!canvas) return;
  const lines = Array.isArray(seriesList) && seriesList[0]?.points
    ? seriesList
    : [{ name: 'All', color: '#29e0c4', points: seriesList || [] }];
  const showVol = state.mkt.chart === 'linevol' && mktVolumeAllowed();
  const vols = showVol ? (volSeries || []) : [];
  const wxCities = [...state.mkt.weather].filter(c => weatherData?.cities?.[c]);
  const showWx = state.mkt.grain === 'day' && wxCities.length > 0;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 800, h = canvas.clientHeight || 420;
  canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const showNotes = !!state.mkt.notesOn;
  const noteList = state.mkt.notes || [];
  const pad = { l: 56, r: (showVol || showWx) ? 52 : 20, t: 28, b: lines.length > 1 || showVol || showWx || showNotes ? 72 : 56 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--panel').trim() || '#0c1418';
  ctx.fillRect(0, 0, w, h);
  const keys = lines[0]?.points?.map(p => p.key) || [];
  const allPts = lines.flatMap(l => l.points || []);
  const hits = [];
  canvas._mktHits = hits;
  if (!keys.length || allPts.every(s => s.avg == null)) {
    ctx.fillStyle = '#8b97a3'; ctx.font = '14px sans-serif';
    ctx.fillText('No prices for the selected filters.', pad.l, pad.t + 24);
    const tip = mktTipEl(canvas.parentElement); if (tip) tip.hidden = true;
    return;
  }
  const avgs = allPts.map(s => s.avg).filter(n => n != null);
  const tops = allPts.map(s => (s.avg != null ? s.avg + (state.mkt.chart === 'bar' ? s.std : 0) : null)).filter(n => n != null);
  const bots = allPts.map(s => (s.avg != null ? s.avg - (state.mkt.chart === 'bar' ? s.std : 0) : null)).filter(n => n != null);
  let ymin = Math.min(...bots, ...avgs), ymax = Math.max(...tops, ...avgs);
  if (ymin === ymax) { ymin -= 10; ymax += 10; }
  const padY = (ymax - ymin) * 0.08; ymin -= padY; ymax += padY;
  const n = keys.length;
  const xAt = i => pad.l + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
  const yAt = v => pad.t + ih - ((v - ymin) / (ymax - ymin)) * ih;
  const volNums = vols.flatMap(v => v.parts ? v.parts.map(p => p.vol || 0) : [v.vol || 0]);
  const vmax = Math.max(1, ...volNums);
  const yVol = v => pad.t + ih - ((v || 0) / vmax) * ih;
  ctx.strokeStyle = 'rgba(140,160,180,.2)'; ctx.lineWidth = 1;
  ctx.fillStyle = '#8b97a3'; ctx.font = '11px ui-monospace, monospace';
  for (let g = 0; g <= 5; g++) {
    const v = ymin + (ymax - ymin) * (g / 5);
    const y = yAt(v);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + iw, y); ctx.stroke();
    ctx.fillText(`¥${Math.round(v)}`, 8, y + 4);
  }
  // Temperature scale (right axis) when weather overlay is on and volume is off
  let tmin = 0, tmax = 30, yTemp = () => pad.t;
  if (showWx) {
    const temps = wxCities.flatMap(city => keys.map(k => weatherData.cities[city]?.days?.[k]?.temp).filter(t => t != null));
    if (temps.length) {
      tmin = Math.min(...temps); tmax = Math.max(...temps);
      if (tmin === tmax) { tmin -= 2; tmax += 2; }
      const padT = (tmax - tmin) * 0.12 || 2; tmin -= padT; tmax += padT;
    }
    yTemp = v => pad.t + ih - ((v - tmin) / (tmax - tmin || 1)) * ih;
    if (!showVol) {
      ctx.fillStyle = '#8b97a3'; ctx.textAlign = 'right';
      for (let g = 0; g <= 4; g++) {
        const v = tmin + (tmax - tmin) * (g / 4);
        ctx.fillText(`${Math.round(v)}°`, w - 8, yTemp(v) + 4);
      }
      ctx.textAlign = 'left';
    }
  }
  if (showVol) {
    ctx.fillStyle = '#8b97a3'; ctx.textAlign = 'right';
    for (let g = 0; g <= 4; g++) {
      const v = vmax * (g / 4);
      ctx.fillText(`${Math.round(v)}P`, w - 8, yVol(v) + 4);
    }
    ctx.textAlign = 'left';
  }
  const groupW = n ? iw / Math.max(n, 1) : iw;
  const barN = lines.length;
  // Volume bars behind price lines (linevol)
  if (showVol && vols.length) {
    const base = pad.t + ih;
    const volByKey = new Map(vols.map(v => [v.key, v]));
    const paintVolBar = (x, bw, vol, pct, hitExtra) => {
      if (!(vol > 0)) return;
      const yTop = yVol(vol);
      ctx.fillStyle = hitExtra.fill || 'rgba(120, 150, 180, 0.28)';
      ctx.fillRect(x, yTop, bw, base - yTop);
      if (pct != null && pct > 0) {
        const soldH = (base - yTop) * Math.min(1, pct / 100);
        ctx.fillStyle = 'rgba(255, 138, 76, 0.72)';
        ctx.fillRect(x, base - soldH, bw, soldH);
      }
      ctx.strokeStyle = hitExtra.stroke || 'rgba(180, 200, 220, 0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, yTop + 0.5, bw - 1, base - yTop - 1);
      hits.push({
        kind: 'vol', i: hitExtra.i, key: hitExtra.key, market: hitExtra.market, color: hitExtra.color,
        vol, mov: hitExtra.mov, pct,
        x0: x, x1: x + bw, y0: yTop, y1: base, cx: x + bw / 2, cy: yTop + (base - yTop) / 2,
      });
    };
    keys.forEach((key, i) => {
      const v = volByKey.get(key);
      if (!v) return;
      const cx = xAt(i);
      if (v.parts?.length) {
        const slot = Math.max(18, Math.min(52, groupW * 0.7));
        const bw = Math.max(7, (slot / v.parts.length) * 0.82);
        v.parts.forEach((p, pi) => {
          const x = cx - slot / 2 + pi * (slot / v.parts.length) + (slot / v.parts.length - bw) / 2;
          const fill = p.market === 'Guangzhou' ? 'rgba(255, 138, 76, 0.22)' : 'rgba(41, 224, 196, 0.22)';
          const stroke = p.market === 'Guangzhou' ? 'rgba(255, 138, 76, 0.55)' : 'rgba(41, 224, 196, 0.55)';
          paintVolBar(x, bw, p.vol, p.pct, {
            i, key, market: p.market, color: p.color, mov: p.mov, fill, stroke,
          });
        });
        return;
      }
      if (!(v.vol > 0)) return;
      const bw = Math.max(10, Math.min(36, groupW * 0.55));
      paintVolBar(cx - bw / 2, bw, v.vol, v.pct, { i, key, mov: v.mov });
    });
  }
  if (state.mkt.chart === 'bar') {
    const slot = Math.max(8, Math.min(40, groupW * 0.7));
    const bw = Math.max(4, (slot / barN) * 0.85);
    const plotTop = pad.t, plotBot = pad.t + ih;
    lines.forEach((line, li) => {
      line.points.forEach((s, i) => {
        if (s.avg == null) return;
        const cx = xAt(i);
        const x = cx - slot / 2 + li * (slot / barN) + (slot / barN - bw) / 2;
        const y = yAt(s.avg), y0 = yAt(ymin);
        ctx.fillStyle = line.own ? line.color : (line.color + 'cc');
        ctx.fillRect(x, y, bw, y0 - y);
        if (line.own) {
          ctx.strokeStyle = '#fff8'; ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, Math.max(0, y0 - y - 1));
        }
        // Hit zone = full column height so any pointer position on/above the bar shows its tooltip
        const hitPad = Math.max(2, (slot / barN - bw) / 2 + 2);
        hits.push({
          kind: 'bar', i, key: s.key, name: line.name, color: line.color, own: !!line.own,
          avg: s.avg, std: s.std || 0, n: s.n || 0,
          x0: x - hitPad, x1: x + bw + hitPad, y0: plotTop, y1: plotBot,
          cx: x + bw / 2, cy: (Math.min(y, y0) + Math.max(y, y0)) / 2,
        });
        if (s.std > 0 && !line.own) {
          const mx = x + bw / 2;
          const y1 = yAt(s.avg - s.std), y2 = yAt(s.avg + s.std);
          ctx.strokeStyle = '#ff6b57'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(mx, y1); ctx.lineTo(mx, y2); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(mx - 4, y1); ctx.lineTo(mx + 4, y1); ctx.moveTo(mx - 4, y2); ctx.lineTo(mx + 4, y2); ctx.stroke();
        }
      });
    });
  } else {
    // line or linevol — price lines on top (Our sales = thicker gold + diamond markers)
    lines.forEach(line => {
      ctx.strokeStyle = line.color; ctx.lineWidth = line.own ? 3.2 : 2.5; ctx.beginPath();
      let started = false;
      line.points.forEach((s, i) => {
        if (s.avg == null) return;
        const x = xAt(i), y = yAt(s.avg);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      });
      ctx.stroke();
      line.points.forEach((s, i) => {
        if (s.avg == null) return;
        const x = xAt(i), y = yAt(s.avg);
        if (line.own) {
          const d = 6;
          ctx.fillStyle = line.color;
          ctx.strokeStyle = '#1a1200';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(x, y - d); ctx.lineTo(x + d, y); ctx.lineTo(x, y + d); ctx.lineTo(x - d, y);
          ctx.closePath(); ctx.fill(); ctx.stroke();
        } else {
          ctx.fillStyle = line.color; ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
        }
        hits.push({ kind: 'point', i, key: s.key, name: line.name, color: line.color, own: !!line.own, avg: s.avg, std: s.std || 0, n: s.n || 0, cx: x, cy: y });
      });
    });
  }
  ctx.fillStyle = '#8b97a3'; ctx.font = '11px ui-monospace, monospace'; ctx.textAlign = 'center';
  const step = Math.max(1, Math.ceil(n / 12));
  const axisY0 = pad.t + ih;
  keys.forEach((key, i) => {
    if (i % step && i !== n - 1) return;
    const label = state.mkt.grain === 'day' ? String(key).slice(5) : key;
    ctx.fillText(label, xAt(i), h - (lines.length > 1 || showVol ? 34 : 18));
  });
  // Per-day: invisible hit zones on the X axis so hovering a date shows its week
  if (state.mkt.grain === 'day') {
    keys.forEach((key, i) => {
      const half = Math.max(10, groupW / 2);
      const cx = xAt(i);
      const wk = isISO(key) ? isoWeek(key).w : null;
      hits.push({
        kind: 'axis', i, key, week: wk,
        x0: cx - half, x1: cx + half, y0: axisY0, y1: h,
        cx, cy: (axisY0 + h) / 2,
      });
    });
  }
  ctx.textAlign = 'left';
  ctx.fillStyle = '#c5d0da'; ctx.font = '12px sans-serif';
  const title = state.mkt.grain === 'day' ? 'Daily average opening price (RMB)' : 'Weekly average opening price (RMB)';
  ctx.fillText(state.mkt.compareMarkets ? `${title} · all markets` : title, pad.l, 16);
  if (showVol) {
    ctx.fillStyle = '#8b97a3'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('Pallets →', w - 8, 16);
    ctx.textAlign = 'left';
  }
  let lx = pad.l;
  const ly = h - 14;
  if (lines.length > 1) {
    lines.forEach(line => {
      if (line.own) {
        ctx.fillStyle = line.color;
        ctx.beginPath();
        ctx.moveTo(lx + 6, ly - 10); ctx.lineTo(lx + 12, ly - 4); ctx.lineTo(lx + 6, ly + 2); ctx.lineTo(lx, ly - 4);
        ctx.closePath(); ctx.fill();
      } else {
        ctx.fillStyle = line.color;
        ctx.fillRect(lx, ly - 8, 12, 12);
      }
      ctx.fillStyle = '#c5d0da';
      ctx.fillText(line.name, lx + 16, ly + 2);
      lx += ctx.measureText(line.name).width + 36;
    });
  }
  if (showVol) {
    ctx.fillStyle = 'rgba(120, 150, 180, 0.45)';
    ctx.fillRect(lx, ly - 8, 12, 12);
    ctx.fillStyle = 'rgba(255, 138, 76, 0.85)';
    ctx.fillRect(lx, ly - 2, 12, 6);
    ctx.fillStyle = '#c5d0da';
    ctx.fillText(state.mkt.compareMarkets ? 'Volume (avg) · fill = % sold' : 'Volume · fill = % sold', lx + 16, ly + 2);
    lx += ctx.measureText(state.mkt.compareMarkets ? 'Volume (avg) · fill = % sold' : 'Volume · fill = % sold').width + 36;
  }
  // Weather: temperature lines + rain markers on sale-hour rain days
  if (showWx) {
    const WX_LINE = { Shanghai: '#5fd4ff', Guangzhou: '#ffb347', Changsha: '#c9a0ff' };
    wxCities.forEach(city => {
      const color = WX_LINE[city] || '#a0c4ff';
      const daysMap = weatherData.cities[city]?.days || {};
      ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.setLineDash([4, 3]); ctx.beginPath();
      let started = false;
      keys.forEach((key, i) => {
        const d = daysMap[key]; if (d?.temp == null) return;
        const x = xAt(i), y = yTemp(d.temp);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      });
      ctx.stroke(); ctx.setLineDash([]);
      keys.forEach((key, i) => {
        const d = daysMap[key]; if (!d || d.temp == null) return;
        const x = xAt(i), y = yTemp(d.temp);
        hits.push({ kind: 'wtemp', i, key, city, color, temp: d.temp, rain: !!d.rain, rainMm: d.rainMm || 0, cx: x, cy: y });
        if (d.rain) {
          ctx.fillStyle = '#5fa8ff';
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 1.2;
          const s = 6;
          ctx.beginPath();
          ctx.moveTo(x, y - s); ctx.lineTo(x + s, y); ctx.lineTo(x, y + s); ctx.lineTo(x - s, y);
          ctx.closePath(); ctx.fill(); ctx.stroke();
          hits.push({ kind: 'rain', i, key, city, color: '#5fa8ff', temp: d.saleTemp ?? d.temp, rain: true, rainMm: d.rainMm || 0, cx: x, cy: y });
        }
      });
      ctx.fillStyle = color;
      ctx.fillRect(lx, ly - 8, 12, 3);
      ctx.fillStyle = '#c5d0da';
      ctx.fillText(`${city} °C`, lx + 16, ly + 2);
      lx += ctx.measureText(`${city} °C`).width + 36;
    });
    ctx.fillStyle = '#5fa8ff';
    ctx.beginPath();
    ctx.moveTo(lx + 6, ly - 10); ctx.lineTo(lx + 12, ly - 4); ctx.lineTo(lx + 6, ly + 2); ctx.lineTo(lx, ly - 4);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#c5d0da';
    ctx.fillText('Rain (sale hours)', lx + 16, ly + 2);
    lx += ctx.measureText('Rain (sale hours)').width + 36;
  }
  // Chart notes (bookmark markers) — only when Notes toggle is Active
  if (showNotes) {
    const byKey = new Map();
    for (const n of noteList) {
      if (!mktNoteVisible(n)) continue;
      const k = mktNoteBucket(n);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(n);
    }
    keys.forEach((key, i) => {
      const list = byKey.get(key);
      if (!list?.length) return;
      const x = xAt(i);
      const y = pad.t + 18;
      mktDrawNoteMark(ctx, x, y);
      hits.push({ kind: 'note', i, key, notes: list, cx: x, cy: y });
    });
    mktDrawNoteMark(ctx, lx + 6, ly - 2);
    ctx.fillStyle = '#c5d0da';
    ctx.font = '12px sans-serif';
    ctx.fillText('= Notes', lx + 18, ly + 2);
  }
  bindMktChartHover(canvas);
}
function mktLabelRows(rows) {
  const labeled = rows.filter(r => r.label);
  return labeled.length >= 5 ? labeled : rows.map(r => ({ ...r, label: r.label || r.variety }));
}
function mktRankFromMap(map) {
  return [...map.values()].map(o => {
    const s = mktAvgStd(o.prices);
    return { ...o, ...s, varieties: [...o.varieties], packings: [...o.packings], calibres: [...o.calibres], markets: [...o.markets] };
  }).sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0));
}
function mktLabelBucket() {
  return { prices: [], varieties: new Set(), packings: new Set(), calibres: new Set(), markets: new Set() };
}
function mktPushLabel(map, r) {
  const k = r.label;
  if (!map.has(k)) map.set(k, { label: k, ...mktLabelBucket() });
  const o = map.get(k);
  o.prices.push(r.price);
  o.varieties.add(r.variety); o.packings.add(r.packing); o.calibres.add(r.calibre); o.markets.add(r.market);
}
function mktLabelRanking(rows) {
  const market = (rows || []).filter(r => !r.fromOwnSales);
  const own = (rows || []).filter(r => r.fromOwnSales);
  const use = mktLabelRows(market);
  const byWeek = new Map();
  for (const r of use) {
    const w = r.week; if (!w) continue;
    if (!byWeek.has(w)) byWeek.set(w, new Map());
    mktPushLabel(byWeek.get(w), r);
  }
  const weeks = new Set([...byWeek.keys(), ...own.map(r => r.week).filter(Boolean)]);
  return [...weeks].sort((a, b) => b - a).map(w => {
    const ranks = mktRankFromMap(byWeek.get(w) || new Map());
    return { week: w, ranks: mktAttachOwnToRanks(ranks, own.filter(r => String(r.week) === String(w))) };
  });
}
/** Average across all weeks for the active filters (Diarios ranks + ★ our sales). */
function mktOverallLabelRanking(rows) {
  const market = (rows || []).filter(r => !r.fromOwnSales);
  const own = (rows || []).filter(r => r.fromOwnSales);
  const map = new Map();
  for (const r of mktLabelRows(market)) mktPushLabel(map, r);
  return mktAttachOwnToRanks(mktRankFromMap(map), own);
}
function mktPruneFilters(opts) {
  const map = {
    variety: opts.varieties || [],
    packing: mktFilterPackings(opts.packings),
    calibre: mktFilterCalibres(opts.calibres),
    market: opts.markets || [],
    transport: opts.transports?.length ? opts.transports : MKT_TRANSPORT_OPTS,
    origin: opts.origins?.length ? opts.origins : MKT_ORIGIN_OPTS,
    species: opts.species?.length ? opts.species : MKT_SPECIES_OPTS,
  };
  for (const [k, live] of Object.entries(map)) {
    const set = state.mkt.f[k];
    if (!set || !set.size) continue;
    const ok = new Set(live);
    for (const v of [...set]) {
      if (k === 'calibre' && mktHideCalChip(v)) { set.delete(v); const canon = mktCanonCal(v); if (canon && ok.has(canon)) set.add(canon); continue; }
      if (!ok.has(v)) set.delete(v);
    }
  }
  if (!(opts.hasPremium || state.mkt.data?.hasPremium)) state.mkt.premium = false;
}
function mktSaveFiltScroll() {
  const box = document.querySelector('[data-mktfiltscrollbox]');
  if (box) state.mkt.filtScrollLeft = box.scrollLeft;
}
function mktRestoreFiltScroll() {
  const left = state.mkt.filtScrollLeft || 0;
  const apply = () => {
    const box = document.querySelector('[data-mktfiltscrollbox]');
    if (box) box.scrollLeft = left;
  };
  apply();
  requestAnimationFrame(apply);
}
document.addEventListener('scroll', e => {
  if (e.target && e.target.getAttribute?.('data-mktfiltscrollbox') != null) mktSaveFiltScroll();
}, true);
async function renderMarketPrices(force) {
  const body = $('#mktBody'); if (!body) return;
  mktSaveFiltScroll();
  closeMktMenus();
  document.querySelectorAll('.mkt-dlg').forEach(el => el.remove());
  state.mkt.openWeek = null;
  // Phone (github.io): use snapshot copy — same Prices Resume as the web, no Drive API
  if (REMOTE) {
    if (!state.mkt.data) {
      try { state.mkt.data = JSON.parse(localStorage.getItem('kt-mkt')); } catch { }
    }
    if (!state.mkt.data?.rows) {
      body.innerHTML = '<div class="empty">No market prices in this phone link yet. On the PC open Settings → Save &amp; publish, then reload here.</div>';
      return;
    }
    if (force) toast('Phone uses the last publish. On the PC: Save (or wait for 2am/6am/7pm China) to refresh the phone.');
  } else if (!state.mkt.data || force) {
    body.innerHTML = '<div class="empty">Loading market prices from Diarios…</div>';
    state.mkt.loading = true;
    try {
      state.mkt.data = await api(force ? '/api/market-prices?force=1' : '/api/market-prices');
      try { localStorage.setItem('kt-mkt', JSON.stringify(state.mkt.data)); } catch { }
    } catch (e) {
      if (!state.mkt.data) {
        try { state.mkt.data = JSON.parse(localStorage.getItem('kt-mkt')); } catch { }
      }
      if (!state.mkt.data?.rows) {
        body.innerHTML = `<div class="empty">Could not load market prices. ${esc(e.message)}</div>`;
        state.mkt.loading = false; return;
      }
      toast('Using last saved market prices (offline / server busy).', true);
    }
    state.mkt.loading = false;
  }
  const data = state.mkt.data;
  if (!state.mkt.notesLoaded) await loadMktNotes();
  const opts = mktOptionsWithOwn(data.options || {});
  mktApplyDefaults(opts, data.updatedTo);
  mktPruneFilters(opts);
  mktWarnPackingsReady();
  const phone = isPhoneUi();
  if (phone) state.mkt.tab = 'resume';
  const ownAll = mktOwnSalesRows();
  const upd = $('#mktUpdated');
  if (upd) {
    const ownN = ownAll.length;
    upd.textContent = data.updatedTo
      ? `Data through ${fmt(data.updatedTo)} · ${data.count} Diarios · ${ownN} our sales`
      : (ownN ? `${ownN} our sales (no Diarios yet)` : 'No daily files found');
  }
  const rows = mktFilteredRows();
  const marketN = rows.filter(r => !r.fromOwnSales).length;
  const ownN = rows.filter(r => r.fromOwnSales).length;
  const chartSeries = mktChartSeries(rows);
  const hasPremium = !!(data.options?.hasPremium || data.hasPremium);
  const tabs = phone ? '' : `<div class="mkt-tabs">
    <button type="button" class="chip ${state.mkt.tab === 'chart' ? 'on' : ''}" data-mkttab="chart">Price chart</button>
    <button type="button" class="chip ${state.mkt.tab === 'labels' ? 'on' : ''}" data-mkttab="labels">Prices by Label</button>
    <button type="button" class="chip ${state.mkt.tab === 'resume' ? 'on' : ''}" data-mkttab="resume">Prices Resume</button>
  </div>`;
  const premiumBtn = hasPremium
    ? `<button type="button" class="btn ${state.mkt.premium ? 'hot' : 'ghost'}" data-mktpremium="1">${state.mkt.premium ? 'Premium quality ON' : 'Add premium quality to analysis'}</button>`
    : '';
  const refreshBtn = phone ? '' : `<button type="button" class="btn ghost" data-mktrefresh="1">Refresh from Drive</button>`;
  const chartSub = state.mkt.tab === 'chart' ? `<div class="mkt-tools">
    <button type="button" class="btn ghost" data-mktmenu="view">View · ${state.mkt.grain === 'week' ? 'by week' : 'by day'}</button>
    <button type="button" class="btn ghost" data-mktmenu="chart">Chart type · ${mktChartLabel()}</button>
    ${premiumBtn}
    ${refreshBtn}
  </div>` : `<div class="mkt-tools">
    ${phone ? '<b class="mkt-phone-title">Prices Resume</b>' : ''}
    ${refreshBtn}
  </div>`;
  const filters = mktFilterBar(opts, { phone });

  if (state.mkt.tab === 'resume') {
    const hint = mktOwnFilterHint().trim();
    body.innerHTML = `${tabs}${chartSub}${filters}${mktResumeHtml(rows)}${hint ? `<p class="mkt-note">${esc(hint)}</p>` : ''}`;
    mktRestoreFiltScroll();
    return;
  }

  if (state.mkt.tab === 'labels') {
    const ranks = mktLabelRanking(rows);
    const weeks = `<div class="mkt-week-btns">
      <b>Rankings</b>
      <div class="chips">
        <button type="button" class="chip hot" data-mktoverall="1">Overall (all weeks)</button>
        ${ranks.map(b => `<button type="button" class="chip" data-mktweek="${b.week}">Week ${b.week}</button>`).join('')}
      </div>
      <p class="mkt-note">Diarios rankings · ★ = our Total Sales. Overall averages Diarios prices; week buttons open daily rankings + consistency podium.${esc(mktOwnFilterHint())}</p>
    </div>`;
    body.innerHTML = `${tabs}${chartSub}${filters}${weeks}`;
    mktRestoreFiltScroll();
    return;
  }

  const nKeys = chartSeries[0]?.points?.length || 0;
  const volOn = state.mkt.chart === 'linevol' && mktVolumeAllowed();
  const volSeries = volOn ? mktVolumeSeries(rows.filter(r => !r.fromOwnSales)) : null;
  const keys = chartSeries[0]?.points?.map(p => p.key) || [];
  const needWx = state.mkt.weather.size > 0 && state.mkt.grain === 'day';
  const volNote = state.mkt.chart !== 'linevol' ? ''
    : !mktVolumeAllowed() ? ' Volume hidden — set Variety, Packing and Size to All (Market may stay All / one city / Compare all).'
    : state.mkt.compareMarkets ? ' Side-by-side bars = each market volume (SH / GZ / Changsha…); orange fill = % sold.'
    : ' Bars = pallets opened that day (from Diarios comments); orange fill = % sold.';
  const wxNote = needWx
    ? (state.mkt.grain !== 'day' ? ' Weather overlay needs View · by day.'
      : ' Dashed lines = °C (sale hours). Diamonds = rain in sale window (GZ/SH 4–10am, Changsha 4pm–midnight). Click a diamond for mm + °C.')
    : '';
  const ownNote = state.mkt.compareGesex
    ? ' Teal = market average. Gold = Qilin. Pink = Qidu.'
    : (ownN ? ` Gold ◆ = our Total Sales (${ownN}).` : '');
  const ownHint = mktOwnFilterHint();
  body.innerHTML = `${tabs}${chartSub}${filters}
    <div class="mkt-chart-wrap"><canvas id="mktCanvas" aria-label="Market prices chart"></canvas></div>
    <p class="mkt-note">${nKeys} ${state.mkt.grain === 'day' ? 'days' : 'weeks'}${state.mkt.compareMarkets ? ` · ${mktKnownMarkets().length} markets` : ''} · ${marketN} Diarios · ${ownN} our sales.${ownNote}${ownHint}${volNote}${wxNote}</p>`;
  mktRestoreFiltScroll();
  requestAnimationFrame(async () => {
    const wx = needWx ? await mktEnsureWeather(keys) : null;
    drawMktChart($('#mktCanvas'), chartSeries, volSeries, wx);
  });
}

// ---------- Comparison (Total Sales) ----------
// Filters built from the Despachos (market, species, variety, envase code, category, vessel) and a table:
// sizes down, one Cod Nave / container per column (Fruit Color first) with its boxes and the average of its Opening Prices.
const kgOf = w => { const n = String(w || '').replace(/,/g, '.').match(/\d+(\.\d+)?/g); return n ? n.map(Number).reduce((a, b) => a * b, 1) : null; };
const NO_COL = 'Empty field';      // a container with no value for a filter (not in its Despachos)
const CMP_FILTERS = [['market', 'Market'], ['client', 'Client'], ['species', 'Species'], ['variety', 'Variety'], ['envase', 'Cod Envase Operacional'], ['category', 'Category'], ['label', 'Label'], ['vessel', 'Vessel'], ['size', 'Size']];
state.cmp = { f: {}, pinSz: new Set(), search: {} }; // f: values left out; pinSz: size pin; search: Vessel (etc.) text filter
const topBd = (c, k) => {
  const e = Object.entries((c.breakdown || {})[k] || {}).sort((a, b) => b[1] - a[1])[0];
  return e ? String(e[0]).trim() : '';
};
/** QIDU / QILIN → CAT 1 when Category is missing from Despachos. */
const catFromLabel = label => /^QI(DU|LIN)$/i.test(String(label || '').trim()) ? 'CAT 1' : '';
/** Cherries: "5.0 kg" → "5 kg". */
const nwNorm = (w, species) => {
  let s = String(w || '').trim();
  if (!s) return '';
  if (/cherr/i.test(String(species || ''))) s = s.replace(/\b(\d+)\.0(\s*kg)\b/gi, '$1$2');
  return s;
};
/** Packing Type for one fruit line from combos (v2|species|variety|nw|pack|label|size|cat) — not container-wide top. */
function packFromCombo(c, species, variety, label, size, netWeight) {
  const wantSp = U(species), wantVa = U(variety), wantLb = U(label), wantSz = U(size);
  const wantKg = kgOf(netWeight);
  let best = '', bestBoxes = -1;
  for (const [k, boxes] of Object.entries(c.combos || {})) {
    if (!k.startsWith('v2|')) continue;
    const [, sp, va, nw, pt, lb, sz] = k.split('|');
    if (!pt || U(sp) !== wantSp || U(va) !== wantVa || U(lb) !== wantLb || U(sz) !== wantSz) continue;
    if (wantKg != null && nw && kgOf(nw) != null && kgOf(nw) !== wantKg) continue;
    const n = Number(boxes) || 0;
    if (n >= bestBoxes) { bestBoxes = n; best = pt; }
  }
  return U(best);
}
/** Category from the matching combo when Despachos left Category empty on the cmp key. */
function catFromCombo(c, species, variety, label, size, netWeight) {
  const wantSp = U(species), wantVa = U(variety), wantLb = U(label), wantSz = U(size);
  const wantKg = kgOf(netWeight);
  for (const [k] of Object.entries(c.combos || {})) {
    if (!k.startsWith('v2|')) continue;
    const [, sp, va, nw, , lb, sz, cat] = k.split('|');
    if (U(sp) !== wantSp || U(va) !== wantVa || U(lb) !== wantLb || U(sz) !== wantSz) continue;
    if (wantKg != null && nw && kgOf(nw) != null && kgOf(nw) !== wantKg) continue;
    if (String(cat || '').trim()) return U(cat);
  }
  return '';
}
// every Despachos line of a container: { market, species, variety, envase, category, label, size, netWeight, packType, vessel, boxes }
const _cmpLinesCache = new WeakMap();
function cmpLines(c) {
  const hit = _cmpLinesCache.get(c);
  if (hit && hit.cmp === c.cmp && hit.combos === c.combos && hit.client === c.client && hit.vesselName === c.vesselName && hit.man === c.man) return hit.rows;
  const vessel = U(c.vesselName);
  const manCat = U(manVal(c, 'category')), manMarket = U(manVal(c, 'market'));
  const manPack = U(manVal(c, 'packType')), manEnv = U(manVal(c, 'packaging'));
  const bdPack = U(topBd(c, 'packType')), bdCat = U(topBd(c, 'category'));
  const fillCat = (cat, label, species, variety, size, netWeight) =>
    U(cat) || catFromCombo(c, species, variety, label, size, netWeight) || manCat || bdCat || catFromLabel(label) || '';
  // Prefer per-line combo pack (fixes empty cmp packType wrongly filled with container topBd = Granel)
  const fillPack = (pack, species, variety, label, size, netWeight) =>
    packFromCombo(c, species, variety, label, size, netWeight) || U(pack) || manPack || bdPack || '';
  const rows = (c.cmp && Object.keys(c.cmp).length)
    ? Object.entries(c.cmp).map(([k, boxes]) => {
      const [, market, species, variety, envase, category, label, size, netWeight, packType] = k.split('|');
      return {
        market: U(market) || manMarket || NO_COL, species: U(species), variety: U(variety),
        envase: U(envase) || manEnv || NO_COL,
        category: fillCat(category, label, species, variety, size, netWeight),
        label: U(label), size: U(size), netWeight: nwNorm(netWeight, species || c.species),
        packType: fillPack(packType, species, variety, label, size, netWeight), vessel,
        client: U(c.client) || NO_COL, boxes,
      };
    })
    : Object.entries(c.combos || {}).filter(([k]) => k.startsWith('v2|')).map(([k, boxes]) => {
      const [, species, variety, netWeight, packType, label, size, category] = k.split('|');
      return {
        market: manMarket || NO_COL, species: U(species), variety: U(variety),
        envase: manEnv || NO_COL, category: fillCat(category, label, species, variety, size, netWeight),
        label: U(label), size: U(size), netWeight: nwNorm(netWeight, species || c.species),
        packType: fillPack(packType, species, variety, label, size, netWeight), vessel,
        client: U(c.client) || NO_COL, boxes,
      };
    });
  _cmpLinesCache.set(c, { cmp: c.cmp, combos: c.combos, client: c.client, vesselName: c.vesselName, man: c.man, rows });
  return rows;
}
/** Match Opening Prices to Despachos line: size/species/variety/label required; Category/Pack only when both sides have them. */
function cmpPriceHitsLine(l, p, c) {
  if (l.size !== U(p.size) || l.species !== U(p.species || c.species) || l.variety !== U(p.variety) || l.label !== U(p.label)) return false;
  if (p.category && l.category && l.category !== U(p.category)) return false;
  if (p.packType && l.packType && l.packType !== U(p.packType)) return false;
  if (p.netWeight && l.netWeight && kgOf(l.netWeight) !== kgOf(p.netWeight)) return false;
  return true;
}
function cmpPriceFilterVal(p, c, k) {
  if (k === 'market') return U(c.salesCity) || NO_COL;
  if (k === 'client') return U(c.client) || NO_COL;
  if (k === 'species') return U(p.species || c.species) || NO_COL;
  if (k === 'variety') return U(p.variety) || NO_COL;
  if (k === 'category') return U(p.category) || NO_COL;
  if (k === 'label') return U(p.label) || NO_COL;
  if (k === 'vessel') return U(c.vesselName) || NO_COL;
  if (k === 'size') return U(p.size) || NO_COL;
  return NO_COL;
}
function pricePassesCmpFilters(p, c) {
  return CMP_FILTERS.every(([k]) => !(state.cmp.f[k] || new Set()).has(cmpPriceFilterVal(p, c, k)));
}
function cmpFiltersHtml(conts, all) {
  return CMP_FILTERS.map(([k, t]) => {
    const raw = k === 'client'
      ? conts.map(x => U(x.c.client) || NO_COL)
      : all.map(l => l[k]);
    const vals = [...new Set(raw)].sort((a, b) => (a === NO_COL) - (b === NO_COL) || (k === 'size' ? bySize(a, b) : a.localeCompare(b)));
    const off = state.cmp.f[k] || new Set();
    const on = vals.filter(v => !off.has(v));
    const sum = on.length === vals.length ? 'All' : on.length ? on.join(', ') : 'None';
    const open = state.cmp.open === k;
    const qSearch = String(state.cmp.search?.[k] || '');
    const searchable = k === 'vessel' || k === 'client';
    return `<div class="cf-g ${open ? 'open' : ''} ${on.length === vals.length ? '' : 'set'}"><button type="button" class="cf-h" data-cfopen="${k}" title="${esc(t + ': ' + sum)}"><b>${t}</b><span class="cf-sum">${esc(sum)}</span><i>${open ? '▴' : '▾'}</i></button>
      ${open ? `<div class="cf-pop">${searchable ? `<input class="cf-search" type="search" placeholder="Search ${k}…" data-cfsearch="${k}" value="${esc(qSearch)}" aria-label="Search ${k}">` : ''}
      <div class="cf-act"><button type="button" class="cf-all" data-cfall="${k}">All</button><button type="button" class="cf-all" data-cfnone="${k}">None</button></div>
      <div class="chips">${vals.map(v => {
        const hide = searchable && qSearch && !U(v).includes(U(qSearch));
        return `<button type="button" class="chip ${off.has(v) ? '' : 'on'} ${v === NO_COL ? 'nocol' : ''}" data-cf="${k}" data-cv="${esc(v)}"${hide ? ' hidden' : ''}>${esc(v)}</button>`;
      }).join('')}</div></div>` : ''}</div>`;
  }).join('');
}
function cmpFocusOpenSearch() {
  if (state.cmp.open === 'vessel' || state.cmp.open === 'client') {
    const inp = document.querySelector(`.cf-search[data-cfsearch="${state.cmp.open}"]`);
    if (inp) {
      const len = inp.value.length;
      inp.focus();
      try { inp.setSelectionRange(len, len); } catch { /* ignore */ }
    }
  }
}
function cmpBoxWavg(list) {
  let s = 0, b = 0, n = 0, sn = 0;
  for (const x of list) { sn += x.n; n++; if (x.boxes > 0) { s += x.n * x.boxes; b += x.boxes; } }
  if (b > 0) return Math.round(s / b * 10) / 10;
  return n ? Math.round(sn / n * 10) / 10 : null;
}
function cmpRankRow(o, z) {
  const ol = o.pr.get(z) || [];
  const oa = o._avg?.has(z) ? o._avg.get(z) : cmpBoxWavg(ol);
  if (oa === null) return null;
  return {
    key: o.c.key, client: o.c.client || '—', vesselCode: o.c.vesselCode, containerNo: o.c.containerNo || '—',
    ours: !!o.ours, lof: isLofClient(o.c.client), avg: oa,
    boxesSold: ol.reduce((s, p) => s + (p.boxes > 0 ? p.boxes : 0), 0),
    sizeBoxes: o.bySz.get(z) || 0,
    salesCity: String(o.c.salesCity || '').trim(),
    packingName: packingNameOfFruit(o.c, { size: z }),
    dates: [...new Set(ol.map(p => p.d).filter(isISO))].sort(),
  };
}
function cmpWavgCol(o, sizes) {
  let s = 0, b = 0;
  for (const z of sizes) {
    const n = o.bySz.get(z) || 0;
    const a = o._avg?.has(z) ? o._avg.get(z) : cmpBoxWavg(o.pr.get(z) || []);
    if (a !== null && n) { s += a * n; b += n; }
  }
  return b ? { a: Math.round(s / b * 10) / 10, b } : null;
}
/** Ranking + Packing Name only when a price is clicked — not while painting the table. */
function cmpBuildPriceDetail(detailKey) {
  if (!detailKey) return null;
  if (!state.cmp.priceDetail) state.cmp.priceDetail = new Map();
  const cached = state.cmp.priceDetail.get(detailKey);
  if (cached) return cached;
  const cols = state.cmp.cols;
  const sizes = state.cmp.sizes || [];
  if (!cols) return null;
  const sep = detailKey.indexOf('||');
  if (sep < 0) return null;
  const key = detailKey.slice(0, sep);
  const z = detailKey.slice(sep + 2);
  const x = cols.find(o => o.c.key === key);
  if (!x) return null;
  const byVc = (p, q) => String(p.vesselCode).localeCompare(String(q.vesselCode), undefined, { numeric: true });
  if (z === '__TOTAL__') {
    const w = x._w || cmpWavgCol(x, sizes);
    if (!w) return null;
    const rankedT = cols.map(o => {
      const ow = o._w || cmpWavgCol(o, sizes);
      if (!ow) return null;
      const days = sizes.flatMap(sz => (o.pr.get(sz) || []).map(p => p.d)).filter(isISO);
      return {
        key: o.c.key, client: o.c.client || '—', vesselCode: o.c.vesselCode, containerNo: o.c.containerNo || '—',
        ours: !!o.ours, lof: isLofClient(o.c.client), avg: ow.a, boxesSold: ow.b, sizeBoxes: o.total,
        salesCity: String(o.c.salesCity || '').trim(),
        packingName: packingNameOfFruit(o.c, {}),
        dates: [...new Set(days)].sort(),
      };
    }).filter(Boolean).sort((p, q) => q.avg - p.avg || byVc(p, q));
    const peersT = rankedT.filter(r => r.key !== x.c.key);
    const detail = {
      key: x.c.key, vesselCode: x.c.vesselCode, containerNo: x.c.containerNo || '—', client: x.c.client || '—',
      size: 'TOTAL (filtered sizes)', avg: w.a, boxesSold: w.b, sizeBoxes: x.total,
      containerPct: pctSold(x.c) || '—', sizeSoldPct: null,
      days: sizes.flatMap(sz => (x.pr.get(sz) || []).map(p => ({ d: p.d, n: p.n, boxes: p.boxes, txt: `${sz} · ${p.txt}` }))),
      rank: rankedT.findIndex(r => r.key === x.c.key) + 1, rankOf: rankedT.length, ranked: rankedT, peers: peersT, flag: '',
    };
    state.cmp.priceDetail.set(detailKey, detail);
    return detail;
  }
  const l = x.pr.get(z) || [];
  const a = x._avg?.has(z) ? x._avg.get(z) : cmpBoxWavg(l);
  if (a === null) return null;
  const ranked = cols.map(o => cmpRankRow(o, z)).filter(Boolean).sort((p, q) => q.avg - p.avg || byVc(p, q));
  const rank = ranked.findIndex(r => r.key === x.c.key) + 1;
  const peers = ranked.filter(r => r.key !== x.c.key);
  const b = x.bySz.get(z) || 0;
  const boxesSold = l.reduce((s, p) => s + (p.boxes > 0 ? p.boxes : 0), 0);
  const pctSize = b > 0 && boxesSold > 0 ? Math.round(boxesSold / b * 1000) / 10 : null;
  let flag = '';
  if (isOurOffice(x.c.client)) {
    const beaters = ranked.filter(r => r.key !== x.c.key && r.avg > a);
    if (beaters.some(t => !t.ours)) flag = 'low';
    else if (beaters.some(t => t.ours)) flag = 'low-lof';
  }
  const detail = {
    key: x.c.key, vesselCode: x.c.vesselCode, containerNo: x.c.containerNo || '—', client: x.c.client || '—',
    size: z, avg: a, boxesSold, sizeBoxes: b,
    containerPct: pctSold(x.c) || '—', sizeSoldPct: pctSize,
    days: l.map(p => ({ d: p.d, n: p.n, boxes: p.boxes, txt: p.txt })),
    rank: rank || null, rankOf: ranked.length, ranked, peers, flag,
  };
  state.cmp.priceDetail.set(detailKey, detail);
  return detail;
}
function renderComparativa(opts = {}) {
  if (opts.filtersOnly && state.cmp.work) {
    const cf = document.querySelector('#cmpBody .cf');
    if (cf) {
      cf.innerHTML = cmpFiltersHtml(state.cmp.work.conts, state.cmp.work.all);
      placeCfPop();
      cmpFocusOpenSearch();
      return;
    }
  }
  const conts = state.containers.map(c => ({
    c,
    lines: cmpLines(c).map(l => {
      l.client = U(c.client) || NO_COL;
      for (const [k] of CMP_FILTERS) if (!l[k]) l[k] = NO_COL;
      return l;
    }),
  })).filter(x => x.lines.length || pricedDaysOf(x.c).length);
  if (!conts.length) { $('#cmpBody').innerHTML = '<div class="empty">Upload a Despachos to compare.</div>'; return; }
  const all = conts.flatMap(x => x.lines);
  const pass = l => CMP_FILTERS.every(([k]) => !(state.cmp.f[k] || new Set()).has(l[k]));
  const filters = cmpFiltersHtml(conts, all);
  // containers with boxes for the selected filters: Fruit Color first, then the other clients
  const cols = conts.map(({ c, lines }) => {
    const sel = lines.filter(pass);
    const bySz = new Map(); for (const l of sel) bySz.set(l.size, (bySz.get(l.size) || 0) + l.boxes);
    // Opening Prices of every day entered in Tracking for fruit that passes the filters, by size
    const pr = new Map();
    const days = Object.keys(c.prices || {}).filter(d => c.prices[d]).sort();
    const selBySz = new Map();
    for (const l of sel) {
      const sz = U(l.size);
      if (!selBySz.has(sz)) selBySz.set(sz, []);
      selBySz.get(sz).push(l);
    }
    for (const d of (days.length ? days : (c.openingPrices ? [c.salesStart] : []))) for (const p of priceList(c, d)) {
      const n = priceNum(p.price); if (n === null) continue;
      const z = U(p.size); if (!z) continue;
      const cand = selBySz.get(z) || [];
      const hit = cand.some(l => cmpPriceHitsLine(l, p, c));
      if (!hit && !pricePassesCmpFilters(p, c)) continue;
      if (!pr.has(z)) pr.set(z, []);
      const bx = boxesOfPrice(c, d, p);
      pr.get(z).push({ d, n, boxes: bx, txt: [p.variety, p.netWeight, p.label, p.category, bx ? `${bx}bx` : '', p.price].filter(Boolean).join(' ') });
    }
    return { c, fc: isOurOffice(c.client), ours: isOurOffice(c.client), bySz, pr, total: sel.reduce((a, l) => a + l.boxes, 0), all: lines.reduce((a, l) => a + l.boxes, 0) };
  }).filter(x => x.total > 0 || x.pr.size)
    .sort((a, b) => b.ours - a.ours || b.fc - a.fc || String(a.c.vesselCode).localeCompare(String(b.c.vesselCode), undefined, { numeric: true }) || String(a.c.containerNo).localeCompare(String(b.c.containerNo)));
  // V53 · show every size that has boxes or Opening Prices so Cod Nave can be compared side by side
  const allSizes = [...new Set(cols.flatMap(x => [...x.bySz.keys(), ...x.pr.keys()]))].filter(Boolean);
  const sizes = allSizes.slice().sort(bySize);
  const pricedSz = sizes.filter(z => cols.some(x => (x.pr.get(z) || []).length)).length;
  const noPriceSz = sizes.length - pricedSz;
  // === VBETA · box-weighted average (fallback to simple avg if no boxes) ===
  const soldPctFor = (x, z) => {
    const l = x.pr.get(z) || [];
    const sold = l.reduce((a, p) => a + (p.boxes > 0 ? p.boxes : 0), 0);
    const total = x.bySz.get(z) || 0;
    return total > 0 && sold > 0 ? Math.round(sold / total * 1000) / 10 : null;
  };
  const rangeOf = avgs => {
    const nums = avgs.filter(n => n !== null && n !== undefined);
    if (nums.length < 2) return null;
    const min = Math.min(...nums), max = Math.max(...nums);
    return max > min ? { min, max } : null;
  };
  const heatOf = (a, range) => {
    if (a === null || !range) return { cls: '', style: '' };
    const t = (a - range.min) / (range.max - range.min);
    if (t >= 0.5) {
      const i = (t - 0.5) * 2;
      return { cls: 'hi', style: `background:rgba(60,240,141,${(0.12 + 0.58 * i).toFixed(3)});color:${i > 0.45 ? '#0b2a17' : 'inherit'}` };
    }
    const i = (0.5 - t) * 2;
    return { cls: 'lo', style: `background:rgba(184,51,31,${(0.12 + 0.55 * i).toFixed(3)});color:${i > 0.4 ? '#fff' : 'inherit'}` };
  };
  for (const x of cols) x._avg = new Map();
  const avgOf = (x, z) => {
    if (x._avg.has(z)) return x._avg.get(z);
    const l = x.pr.get(z) || [];
    const a = l.length ? cmpBoxWavg(l) : null;
    x._avg.set(z, a);
    return a;
  };
  const rangeBySize = new Map();
  const bestBySz = new Map();
  for (const z of sizes) {
    let bestExt = -Infinity, bestOff = -Infinity;
    const avgs = [];
    for (const x of cols) {
      const a = avgOf(x, z);
      avgs.push(a);
      if (a === null) continue;
      if (x.ours) { if (a > bestOff) bestOff = a; }
      else { if (a > bestExt) bestExt = a; }
    }
    const r = rangeOf(avgs);
    if (r) rangeBySize.set(z, r);
    bestBySz.set(z, { bestExt, bestOff });
  }
  const wavg = x => cmpWavgCol(x, sizes);
  for (const x of cols) x._w = wavg(x);
  const totalRange = rangeOf(cols.map(x => x._w?.a ?? null));
  const loseFlag = (x, z, a) => {
    if (!isOurOffice(x.c.client) || a === null) return '';
    const inf = bestBySz.get(z);
    if (!inf) return '';
    if (inf.bestExt > a) return 'low';
    if (inf.bestOff > a) return 'low-lof';
    return '';
  };
  state.cmp.priceDetail = new Map();
  state.cmp.cols = cols;
  state.cmp.sizes = sizes;
  state.cmp.work = { conts, all };
  let lowsExt = 0, lowsLof = 0;
  const cell = (x, z) => {
    const b = x.bySz.get(z) || 0, l = x.pr.get(z) || [];
    const a = avgOf(x, z);
    const pctSize = soldPctFor(x, z);
    const flag = loseFlag(x, z, a);
    if (flag === 'low') lowsExt++;
    if (flag === 'low-lof') lowsLof++;
    const heat = heatOf(a, rangeBySize.get(z));
    const detailKey = `${x.c.key}||${z}`;
    const mark = flag === 'low' ? '▼ ' : flag === 'low-lof' ? '▾ ' : '';
    const style = flag === 'low-lof'
      ? 'background:rgba(232,140,40,0.55);color:#1a1000'
      : (heat.style || '');
    const heatCls = flag === 'low-lof' ? '' : heat.cls;
    return `<td class="b g ${x.fc || x.ours ? 'fc' : ''}">${b ? fmtBoxes(b) : ''}</td><td class="p ${a !== null ? 'has-price' : ''} ${x.fc || x.ours ? 'fc' : ''} ${flag} ${heatCls}"${style ? ` style="${style}"` : ''}${a !== null ? ` data-cmpprice="${esc(detailKey)}"` : ''}>${a !== null ? `${mark}¥${a}${l.length > 1 || (l[0]?.boxes > 0) ? `<small>w.avg${pctSize != null && pctSize < 100 ? ` · ${pctSize}% sold` : ''}</small>` : ''}${flag === 'low' ? `<small>below non-LOF</small>` : flag === 'low-lof' ? `<small>below other LOF</small>` : ''}` : ''}</td>`;
  };
  const table = !cols.length ? '<p class="dnote">No boxes for the selected filters.</p>' : `<div class="cg-wrap"><table class="cg-t">
    <thead><tr><th rowspan="2" class="sz">Size</th>${cols.map(x => `<th colspan="2" class="g ${x.fc ? 'fc' : ''}"><b>${esc(x.c.vesselCode)}</b> · ${esc(x.c.containerNo || '—')}<small>${esc(x.c.client || '—')}</small>${String(x.c.salesCity || '').trim() ? `<small>${esc(String(x.c.salesCity).trim())}</small>` : ''}<small>${esc(x.c.vesselName || '')}</small></th>`).join('')}</tr>
    <tr>${cols.map(x => `<th class="sub g ${x.fc ? 'fc' : ''}">Boxes</th><th class="sub ${x.fc ? 'fc' : ''}">Opening Prices</th>`).join('')}</tr></thead>
    <tbody>${sizes.map(z => `<tr class="${state.cmp.pinSz?.has(z) ? 'pin' : ''}" data-sz="${esc(z)}"><td class="sz" title="Click size to pin / unpin this row">${esc(z)}</td>${cols.map(x => cell(x, z)).join('')}</tr>`).join('')}</tbody>
    <tfoot><tr><td class="sz">Total</td>${cols.map(x => {
      const w = x._w; const heat = heatOf(w?.a ?? null, totalRange);
      const tKey = w ? `${x.c.key}||__TOTAL__` : '';
      return `<td class="b g ${x.fc ? 'fc' : ''}">${fmtBoxes(x.total)}</td><td class="p ${w ? 'has-price' : ''} ${x.fc ? 'fc' : ''} ${heat.cls}"${heat.style ? ` style="${heat.style}"` : ''}${w ? ` data-cmpprice="${esc(tKey)}"` : ''}>${w ? `¥${w.a}` : ''}</td>`;
    }).join('')}</tr></tfoot></table></div>`;
  const lowNotes = [
    lowsExt ? `▼ ${lowsExt} LOF / Fruit Color price${lowsExt === 1 ? '' : 's'} below a non-LOF client (red).` : '',
    lowsLof ? `▾ ${lowsLof} LOF / Fruit Color price${lowsLof === 1 ? '' : 's'} below another LOF / office client (orange).` : '',
  ].filter(Boolean).join(' ');
  $('#cmpBody').innerHTML = `<div class="cf">${filters}</div>
    <p class="dnote">${cols.length} container${cols.length === 1 ? '' : 's'} · ${fmtBoxes(cols.reduce((a, x) => a + x.total, 0))} boxes (Despachos). Opening Prices = <b>box-weighted</b> average (all days) for fruit that passes the filters. <b>Click a price</b> for details (up to <b>2</b> at once). Orange = LOF below other LOF; red = LOF below non-LOF.${noPriceSz ? ` ${noPriceSz} size${noPriceSz === 1 ? '' : 's'} still without Opening Prices.` : pricedSz ? '' : ' No Opening Prices yet for this filter — boxes only.'}</p>
    ${lowNotes ? `<p class="cmp-low">${lowNotes}</p>` : ''}
    ${table}`;
  // Keep open price cards across filter re-renders only if keys still exist (re-bind after render)
  placeCfPop();
  placeAllCmpPricePops();
  cmpFocusOpenSearch();
}
/** Up to 2 Comparison price cards open at once (order = open order). */
if (!state.cmp.openPrices) state.cmp.openPrices = []; // [{ key, detailKey, detail }]
function cmpPricePopHost() {
  let host = $('#cmpPricePops');
  if (!host) {
    host = document.createElement('div');
    host.id = 'cmpPricePops';
    document.body.appendChild(host);
  }
  return host;
}
function cmpPricePopEl(key) {
  return [...document.querySelectorAll('.cmp-price-pop')].find(el => el.dataset.cmpkey === key);
}
function closeCmpPricePop(key) {
  if (key == null) {
    state.cmp.openPrices = [];
    cmpPricePopHost().innerHTML = '';
    return;
  }
  state.cmp.openPrices = (state.cmp.openPrices || []).filter(p => p.key !== key);
  cmpPricePopEl(key)?.remove();
}
/** Grow the pop until ranking / packing names fit; wrap only if the viewport is too narrow. */
function fitCmpPricePopWidth(el, maxW, minW = 380) {
  if (!el) return minW;
  const lines = [...el.querySelectorAll('.cmp-price-rank li, .cmp-price-peers li')];
  for (const li of lines) {
    li.style.whiteSpace = 'nowrap';
    li.style.overflow = 'visible';
    li.style.textOverflow = 'clip';
  }
  el.style.maxWidth = maxW + 'px';
  el.style.width = minW + 'px';
  let need = minW;
  const pad = 40;
  for (const n of el.querySelectorAll('.cmp-price-rank li, .cmp-price-peers li, .cmp-price-card h3, .cmp-price-card p')) {
    need = Math.max(need, Math.ceil(n.scrollWidth) + pad);
  }
  const w = Math.min(maxW, Math.max(minW, need));
  el.style.width = w + 'px';
  if (need > maxW + 1) {
    for (const li of lines) li.style.whiteSpace = 'normal';
  }
  return w;
}
/** Pin the card to the viewport so the whole ranking / day list can scroll. */
function placeCmpPricePop(el, anchor) {
  if (!el) return;
  const m = 8;
  const maxW = innerWidth - m * 2;
  const maxH = innerHeight - m * 2;
  el.style.maxHeight = maxH + 'px';
  const w = fitCmpPricePopWidth(el, maxW);
  const r = anchor?.getBoundingClientRect?.() || { left: m, top: m };
  el.style.left = Math.max(m, Math.min(r.left, innerWidth - w - m)) + 'px';
  el.style.top = m + 'px';
}
function placeAllCmpPricePops() {
  const opens = state.cmp.openPrices || [];
  if (opens.length === 2) {
    const m = 8, gap = 10;
    const maxEach = Math.floor((innerWidth - m * 2 - gap) / 2);
    const maxH = innerHeight - m * 2;
    const widths = opens.map(p => {
      const el = cmpPricePopEl(p.key);
      if (!el) return 0;
      el.style.maxHeight = maxH + 'px';
      return fitCmpPricePopWidth(el, maxEach);
    });
    opens.forEach((p, i) => {
      const el = cmpPricePopEl(p.key);
      if (!el) return;
      el.style.left = (m + (i === 0 ? 0 : widths[0] + gap)) + 'px';
      el.style.top = m + 'px';
    });
    return;
  }
  for (const p of opens) {
    const el = cmpPricePopEl(p.key);
    if (!el) continue;
    const cell = [...document.querySelectorAll('td.p[data-cmpprice]')].find(td => td.dataset.cmpprice === p.detailKey);
    placeCmpPricePop(el, cell);
  }
}
function cmpRankMeta(r) {
  const ds = [...new Set((r.dates || []).filter(isISO))].sort();
  let dateLab = '';
  if (ds.length === 1) dateLab = fmt(ds[0]);
  else if (ds.length === 2) dateLab = `${fmt(ds[0])}, ${fmt(ds[1])}`;
  else if (ds.length > 2) dateLab = `${fmt(ds[0])}–${fmt(ds[ds.length - 1])}`;
  const bits = [dateLab, String(r.salesCity || '').trim(), String(r.packingName || '').trim()].filter(Boolean);
  return bits.length ? `<small class="cmp-rank-meta">${esc(bits.join(' · '))}</small>` : '';
}
function renderCmpPriceCard(detail) {
  const ord = n => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
  const daysHtml = (detail.days || []).length
    ? `<table class="cmp-price-days"><thead><tr><th>Date</th><th>Price</th><th>Boxes</th><th>Detail</th></tr></thead><tbody>${
      detail.days.slice().sort((a, b) => String(a.d).localeCompare(String(b.d))).map(p =>
        `<tr><td>${esc(fmt(p.d))}</td><td class="num">¥${esc(String(p.n))}</td><td class="num">${p.boxes > 0 ? fmtBoxes(p.boxes) : '—'}</td><td>${esc(p.txt || '')}</td></tr>`
      ).join('')
    }</tbody></table>`
    : '<p class="dnote">No day breakdown.</p>';
  const peersHtml = (detail.peers || []).length
    ? `<ul class="cmp-price-peers">${detail.peers.map(p =>
      `<li><b>${esc(p.client)}</b> · ${esc(p.vesselCode)} · ${esc(p.containerNo)} · ¥${p.avg}${p.lof || p.ours ? ' <small>(LOF/office)</small>' : ''} · ${fmtBoxes(p.boxesSold)} bx sold${cmpRankMeta(p)}</li>`
    ).join('')}</ul>`
    : '<p class="dnote">No other clients with this size under the current filters.</p>';
  const rankHtml = detail.rank && detail.rankOf
    ? `<p><b>Ranking:</b> ${ord(detail.rank)} of ${detail.rankOf} (highest price = 1st) for size ${esc(detail.size)}.</p>
       <ol class="cmp-price-rank">${(detail.ranked || []).map(r =>
         `<li class="${r.key === detail.key ? 'me' : ''}">${esc(r.client)} · ${esc(r.vesselCode)} · ¥${r.avg}${cmpRankMeta(r)}</li>`
       ).join('')}</ol>`
    : '';
  return `<div class="cmp-price-card">
    <button type="button" class="x" data-cmppriceclose aria-label="Close">×</button>
    <h3>¥${esc(String(detail.avg))} · ${esc(detail.client)} · ${esc(detail.vesselCode)}</h3>
    <p class="dnote">${esc(detail.containerNo)} · Size <b>${esc(detail.size)}</b>${detail.flag === 'low' ? ' · <span class="cmp-flag-red">below non-LOF</span>' : detail.flag === 'low-lof' ? ' · <span class="cmp-flag-orange">below other LOF</span>' : ''}</p>
    <p><b>Boxes sold at this price:</b> ${fmtBoxes(detail.boxesSold)}${detail.sizeBoxes ? ` <small>(of ${fmtBoxes(detail.sizeBoxes)} boxes of this size in filters)</small>` : ''}</p>
    <p><b>Percentage of container sold:</b> ${esc(String(detail.containerPct || '—'))}</p>
    <h4>Other clients (same filters / size)</h4>
    ${peersHtml}
    <h4>Price ranking</h4>
    ${rankHtml || '<p class="dnote">Only this container has a price for this size.</p>'}
    <h4>Dates that compose this price</h4>
    ${daysHtml}
  </div>`;
}
function openCmpPricePop(detail, anchor, detailKey) {
  if (!detail) return;
  const key = detailKey || `${detail.key}||${detail.size}`;
  if (!state.cmp.openPrices) state.cmp.openPrices = [];
  // Toggle off if same price clicked again
  if (state.cmp.openPrices.some(p => p.key === key)) {
    closeCmpPricePop(key);
    placeAllCmpPricePops();
    return;
  }
  // Max 2: drop the oldest
  while (state.cmp.openPrices.length >= 2) {
    closeCmpPricePop(state.cmp.openPrices[0].key);
  }
  state.cmp.openPrices.push({ key, detailKey: key, detail });
  const el = document.createElement('div');
  el.className = 'cmp-price-pop';
  el.dataset.cmpkey = key;
  el.innerHTML = renderCmpPriceCard(detail);
  cmpPricePopHost().appendChild(el);
  if (state.cmp.openPrices.length === 1) placeCmpPricePop(el, anchor);
  else placeAllCmpPricePops();
}
// keep the open filter box fully on screen and above everything (flips up / left when there is no room)
function placeCfPop() {
  const pop = document.querySelector('.cf-pop'); if (!pop) return;
  const r = pop.parentElement.querySelector('.cf-h').getBoundingClientRect(), m = 8;
  pop.style.maxHeight = ''; pop.style.left = '0px'; pop.style.top = '0px';
  const w = pop.offsetWidth; let h = pop.offsetHeight;
  const below = innerHeight - r.bottom - m - 4, above = r.top - m - 4;
  let top;
  if (h <= below) top = r.bottom + 4;
  else if (h <= above) top = r.top - 4 - h;
  else if (below >= above) { pop.style.maxHeight = below + 'px'; top = r.bottom + 4; }
  else { pop.style.maxHeight = above + 'px'; h = pop.offsetHeight; top = r.top - 4 - h; }
  pop.style.top = Math.max(m, top) + 'px';
  pop.style.left = Math.max(m, Math.min(r.left, innerWidth - w - m)) + 'px';
}
addEventListener('resize', () => { placeCfPop(); placeAllCmpPricePops(); });
addEventListener('scroll', e => {
  if (e.target && e.target.closest && e.target.closest('.cmp-price-pop')) return;
  placeCfPop();
  placeAllCmpPricePops();
}, true);

// V170 · Comparison Vessel filter: type to narrow the chip list
document.addEventListener('input', e => {
  const inp = e.target.closest('[data-cfsearch]');
  if (inp) {
    const k = inp.dataset.cfsearch;
    if (!state.cmp.search) state.cmp.search = {};
    state.cmp.search[k] = inp.value;
    const q = U(inp.value);
    inp.closest('.cf-pop')?.querySelectorAll('.chip[data-cv]').forEach(ch => {
      ch.hidden = !!(q && !U(ch.dataset.cv || '').includes(q));
    });
    return;
  }
  // V171 · Load Allocation: search containers on the left after vessels are picked
  if (e.target.id === 'adjSideSearch') {
    const sideScroll = document.querySelector('.adj-side')?.scrollTop || 0;
    state.adj.q = e.target.value || '';
    renderAdj();
    const side = document.querySelector('.adj-side');
    if (side) side.scrollTop = sideScroll;
    const again = $('#adjSideSearch');
    if (again) {
      again.focus();
      const len = again.value.length;
      try { again.setSelectionRange(len, len); } catch { /* ignore */ }
    }
  }
});

// ---------- wiring ----------
document.addEventListener('click', e => {
  // Season switcher (above Containers by species)
  if (e.target.id === 'seasonBtn' || e.target.closest('#seasonBtn')) {
    const menu = $('#seasonMenu');
    if (menu) {
      menu.hidden = !menu.hidden;
      $('#seasonBtn')?.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
    }
    return;
  }
  const sOpt = e.target.closest('[data-season]');
  if (sOpt) { setSeason(sOpt.dataset.season); return; }
  if (!e.target.closest('.season-wrap')) {
    const menu = $('#seasonMenu');
    if (menu && !menu.hidden) { menu.hidden = true; $('#seasonBtn')?.setAttribute('aria-expanded', 'false'); }
  }
  const volsp = e.target.closest('[data-volsp]');
  if (volsp) { state.volSpecies = volsp.dataset.volsp; renderVolumes(); return; }
  const voltt = e.target.closest('[data-voltt]');
  if (voltt) { state.volTransport = voltt.dataset.voltt; renderVolumes(); return; }
  const progkind = e.target.closest('[data-progkind]');
  if (progkind) { state.progKind = progkind.dataset.progkind; renderProgram(); return; }
  // V143 · Flat/WF: no click-to-mark Enviado — cells fill from LOF in Tracking
  const progPay = e.target.closest('[data-progpay]');
  if (progPay) {
    openProgPaymentDlg(progPay.dataset.progpay, progPay.dataset.progfield || 'payment');
    return;
  }
  const pgPayClose = e.target.closest('[data-pgpayclose]');
  if (pgPayClose) { document.querySelectorAll('.pg-pay-dlg').forEach(el => el.remove()); return; }
  const pgPaySave = e.target.closest('[data-pgpaysave]');
  if (pgPaySave) {
    const kind = pgPaySave.dataset.pgpaysave;
    const field = pgPaySave.dataset.progfield || 'payment';
    const text = $('#pgPayText')?.value ?? '';
    const patch = { kind };
    if (field === 'details') patch.details = text;
    else patch.payment = text;
    saveProgPlansPatch(patch).then(() => {
      document.querySelectorAll('.pg-pay-dlg').forEach(el => el.remove());
      toast(field === 'details' || kind === 'cherry' ? 'Detalles saved.' : 'Payment conditions saved.');
      renderProgram();
    }).catch(err => toast(err.message, true));
    return;
  }

  const t = e.target.closest('.sidetab'); if (t) { const p = $('#' + t.dataset.panel); p.hidden ? openPanel(t.dataset.panel) : closePanels(); return; }
  if (e.target.closest('.sp-close')) { closePanels(); return; }
  if (e.target.closest('[data-adjvessels]')) { openAdjVesselPicker(); return; }
  const adjView = e.target.closest('[data-adjview]');
  if (adjView) {
    state.adj.view = adjView.dataset.adjview === 'manifest' ? 'manifest' : 'classic';
    state.adj.dig = null;
    if (state.adj.view !== 'manifest') closeAdjManDetail();
    renderAdj();
    return;
  }
  if (e.target.closest('[data-adjprog]')) {
    state.adj.progOpen = !state.adj.progOpen;
    renderAdj();
    return;
  }
  const mcard = e.target.closest('[data-adjmkey]');
  if (mcard) {
    state.adj.dig = null;
    openAdjManDetail(mcard.dataset.adjmkey);
    document.querySelectorAll('.adj-mcard.on').forEach(el => el.classList.remove('on'));
    mcard.classList.add('on');
    return;
  }
  const it = e.target.closest('.adj-item');
  if (it) {
    const splitList = (state.adj.ships || []).length > 1 && state.adj.view !== 'manifest';
    if (splitList) {
      state.adj.key = it.dataset.key;
      state.adj.dig = null;
      document.querySelectorAll('.adj-item.on').forEach(el => el.classList.remove('on'));
      it.classList.add('on');
      openAdjManDetail(it.dataset.key);
      return;
    }
    // V170 · keep left list scroll where it was (do not jump to top)
    const sideScroll = document.querySelector('.adj-side')?.scrollTop || 0;
    state.adj.key = it.dataset.key; state.adj.dig = null;
    renderAdj();
    const side = document.querySelector('.adj-side');
    if (side) side.scrollTop = sideScroll;
    return;
  }
  if (e.target.closest('[data-adjdigclose]')) { state.adj.dig = null; renderAdj(); return; }
  const digBtn = e.target.closest('[data-adjdim]');
  if (digBtn) {
    const dim = digBtn.dataset.adjdim, value = digBtn.dataset.adjval;
    state.adj.dig = state.adj.dig && state.adj.dig.dim === dim && state.adj.dig.value === value ? null : { dim, value };
    renderAdj(); return;
  }
  if (e.target.id === 'adjClear') { adjAssign(''); return; }
  if (e.target.id === 'adjClearanceSave') { adjSaveClearance(); return; }
  // V226/V227 · Comparison: click price → up to 2 detail panels (× closes one; click same price toggles)
  const cmpClose = e.target.closest('[data-cmppriceclose]');
  if (cmpClose) {
    e.preventDefault();
    const pop = cmpClose.closest('.cmp-price-pop');
    closeCmpPricePop(pop?.dataset.cmpkey);
    placeAllCmpPricePops();
    return;
  }
  const cgPrice = e.target.closest('td.p[data-cmpprice]');
  if (cgPrice) {
    e.preventDefault();
    const detailKey = cgPrice.dataset.cmpprice;
    const detail = cmpBuildPriceDetail(detailKey);
    openCmpPricePop(detail, cgPrice, detailKey);
    return;
  }
  // V160 · Comparison: click Size (calibre) to pin / unpin the row
  const cgsz = e.target.closest('.cg-t tbody td.sz');
  if (cgsz) {
    const tr = cgsz.closest('tr');
    const z = tr?.dataset.sz || cgsz.textContent.trim();
    if (!state.cmp.pinSz) state.cmp.pinSz = new Set();
    if (state.cmp.pinSz.has(z)) state.cmp.pinSz.delete(z); else state.cmp.pinSz.add(z);
    tr?.classList.toggle('pin', state.cmp.pinSz.has(z));
    return;
  }
  const cf = e.target.closest('[data-cf]'); if (cf) { const o = state.cmp.f[cf.dataset.cf] || (state.cmp.f[cf.dataset.cf] = new Set()); o.has(cf.dataset.cv) ? o.delete(cf.dataset.cv) : o.add(cf.dataset.cv); renderComparativa(); return; }
  const ca = e.target.closest('[data-cfall]'); if (ca) { state.cmp.f[ca.dataset.cfall] = new Set(); renderComparativa(); return; }
  const cn = e.target.closest('[data-cfnone]'); if (cn) { state.cmp.f[cn.dataset.cfnone] = new Set([...cn.closest('.cf-g').querySelectorAll('[data-cv]')].map(x => x.dataset.cv)); renderComparativa(); return; }
  const co = e.target.closest('[data-cfopen]'); if (co) { state.cmp.open = state.cmp.open === co.dataset.cfopen ? null : co.dataset.cfopen; renderComparativa({ filtersOnly: true }); return; }
  if (state.cmp.open && !e.target.closest('.cf-pop') && e.target.closest('#cmpPanel')) { state.cmp.open = null; renderComparativa({ filtersOnly: true }); }
  if (e.target.id === 'tCompare') { openPanel('cmpPanel'); }
  if (e.target.closest('[data-mktmenudone]')) {
    closeMktMenus();
    document.querySelectorAll('.mkt-dlg').forEach(el => el.remove());
    state.mkt.openWeek = null;
    if (e.target.closest('.mkt-pop') || e.target.closest('.mkt-dlg')) renderMarketPrices();
    return;
  }
  const mkttab = e.target.closest('[data-mkttab]'); if (mkttab) { state.mkt.tab = mkttab.dataset.mkttab; renderMarketPrices(); return; }
  const mktwx = e.target.closest('[data-mktwx]');
  if (mktwx) {
    const v = mktwx.dataset.mktwx;
    if (v === '*') state.mkt.weather.clear();
    else if (v === 'all') state.mkt.weather = new Set(['Shanghai', 'Guangzhou', 'Changsha']);
    else {
      if (state.mkt.weather.has(v)) state.mkt.weather.delete(v);
      else state.mkt.weather.add(v);
    }
    if (state.mkt.weather.size && state.mkt.grain !== 'day') state.mkt.grain = 'day';
    state.mkt.weatherData = null;
    renderMarketPrices(); return;
  }
  if (e.target.closest('[data-mktnoteadd]')) {
    if (!state.edit) { toast('Turn on Edit mode in Settings to add notes.'); return; }
    openMktNoteDialog(); return;
  }
  if (e.target.closest('[data-mktnotedismiss]')) {
    document.querySelectorAll('.mkt-note-dlg').forEach(el => el.remove()); return;
  }
  if (e.target.closest('[data-mktnotesave]')) { saveMktNoteFromDialog(); return; }
  if (e.target.classList.contains('mkt-note-dlg')) {
    e.target.remove(); return;
  }
  const mktmenu = e.target.closest('[data-mktmenu]');
  if (mktmenu) {
    const kind = mktmenu.dataset.mktmenu;
    if (kind === 'variety') openMktVarietyMenu(mktmenu);
    else if (kind === 'view') openMktViewMenu(mktmenu);
    else if (kind === 'chart') openMktChartMenu(mktmenu);
    return;
  }
  const mktweek = e.target.closest('[data-mktweek]');
  if (mktweek) { openMktWeekRanking(mktweek.dataset.mktweek); return; }
  if (e.target.closest('[data-mktoverall]')) { openMktOverallRanking(); return; }
  const mktgrain = e.target.closest('[data-mktgrain]');
  if (mktgrain) { state.mkt.grain = mktgrain.dataset.mktgrain; closeMktMenus(); renderMarketPrices(); return; }
  const mktchart = e.target.closest('[data-mktchart]');
  if (mktchart) { state.mkt.chart = mktchart.dataset.mktchart; closeMktMenus(); renderMarketPrices(); return; }
  if (e.target.closest('[data-mktpremium]')) { state.mkt.premium = !state.mkt.premium; renderMarketPrices(); return; }
  if (e.target.closest('[data-mktrefresh]')) { state.mkt.data = null; renderMarketPrices(true); return; }
  const filtScroll = e.target.closest('[data-mktfiltscroll]');
  if (filtScroll) {
    const box = filtScroll.closest('.mkt-filters-row')?.querySelector('[data-mktfiltscrollbox]')
      || document.querySelector('[data-mktfiltscrollbox]');
    if (box) {
      const step = Math.max(220, Math.round(box.clientWidth * 0.55));
      const atEnd = box.scrollLeft + box.clientWidth >= box.scrollWidth - 8;
      box.scrollBy({ left: atEnd ? -box.scrollLeft : step, behavior: 'smooth' });
      setTimeout(mktSaveFiltScroll, 350);
    }
    return;
  }
  if (e.target.closest('[data-mktcompare]')) {
    state.mkt.compareMarkets = !state.mkt.compareMarkets;
    if (state.mkt.compareMarkets) {
      state.mkt.f.market.clear();
      state.mkt.compareGesex = false;
    }
    renderMarketPrices(); return;
  }
  if (e.target.closest('[data-mktgesexcompare]')) {
    state.mkt.compareGesex = !state.mkt.compareGesex;
    if (state.mkt.compareGesex) {
      if (!state.mkt.gesex.size) state.mkt.gesex = new Set(['Qilin', 'Qidu']);
      state.mkt.compareMarkets = false;
    }
    renderMarketPrices(); return;
  }
  const gesexBtn = e.target.closest('[data-mktgesex]');
  if (gesexBtn && !gesexBtn.closest('[data-mktgesexcompare]')) {
    const name = gesexBtn.dataset.mktgesex;
    if (!state.mkt.compareGesex) {
      state.mkt.compareGesex = true;
      state.mkt.compareMarkets = false;
      state.mkt.gesex = new Set([name]);
    } else if (state.mkt.gesex.has(name)) state.mkt.gesex.delete(name);
    else state.mkt.gesex.add(name);
    renderMarketPrices(); return;
  }
  const mktf = e.target.closest('[data-mktf]');
  if (mktf && mktf.tagName !== 'SELECT') {
    const k = mktf.dataset.mktf, v = mktf.dataset.mktv;
    const set = state.mkt.f[k] || (state.mkt.f[k] = new Set());
    if (k === 'market') state.mkt.compareMarkets = false;
    if (v === '*') set.clear();
    else if (set.has(v)) set.delete(v);
    else set.add(v);
    if (k === 'calibre') {
      for (const c of [...set]) {
        if (!mktHideCalChip(c)) continue;
        set.delete(c);
        const canon = mktCanonCal(c);
        if (canon && !mktIsMixCal(canon)) set.add(canon);
      }
    }
    // keep variety popup open and refresh its chips; other filters re-render panel
    if (k === 'variety' && e.target.closest('.mkt-pop')) {
      const pop = e.target.closest('.mkt-pop');
      pop.querySelectorAll('[data-mktf="variety"]').forEach(btn => {
        const val = btn.dataset.mktv;
        btn.classList.toggle('on', val === '*' ? !set.size : set.has(val));
      });
      const pick = document.querySelector('[data-mktmenu="variety"]');
      if (pick) pick.textContent = `View varieties · ${mktVarietySummary()}`;
      return;
    }
    closeMktMenus();
    renderMarketPrices(); return;
  }
  if (e.target.classList.contains('mkt-dlg')) {
    e.target.remove();
    state.mkt.openWeek = null;
    return;
  }
  if (!e.target.closest('.mkt-pop') && !e.target.closest('[data-mktmenu]')) closeMktMenus();
});
document.addEventListener('change', e => {
  const sel = e.target.closest('select[data-mktf]');
  if (sel) {
    const k = sel.dataset.mktf, v = sel.value;
    const set = state.mkt.f[k] || (state.mkt.f[k] = new Set());
    if (k === 'market') state.mkt.compareMarkets = false;
    set.clear();
    if (v && v !== '*') set.add(v);
    renderMarketPrices(); return;
  }
  if (e.target.id === 'mktResumeDate' && e.target.value) {
    state.mkt.resumeDate = e.target.value;
    renderMarketPrices();
  }
  if (e.target.matches('[data-mktnoteson]')) {
    state.mkt.notesOn = !!e.target.checked;
    renderMarketPrices();
  }
});
// Detail editable fields (Client name, Cod. Envop, Packing Type…): save on blur / Enter — no Save button
document.addEventListener('focusout', e => {
  const inp = e.target.closest?.('input[data-mk][data-ckey]');
  if (inp) saveManInput(inp);
});
document.addEventListener('keydown', e => {
  const inp = e.target.closest?.('input[data-mk][data-ckey]');
  if (!inp) return;
  if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
  if (e.key === 'Escape') { e.preventDefault(); const c = state.containers.find(x => x.key === inp.dataset.ckey); if (c) { const prev = manVal(c, inp.dataset.mk); inp.value = (inp.dataset.mk === 'netWeight' && prev ? kgUI(prev) : prev) || ''; } inp.blur(); }
});
addEventListener('resize', () => {
  if (!$('#mktPanel')?.hidden && state.mkt.tab === 'chart' && state.mkt.data) {
    const rows = mktFilteredRows();
    const vol = state.mkt.chart === 'linevol' && mktVolumeAllowed()
      ? mktVolumeSeries(rows.filter(r => !r.fromOwnSales)) : null;
    drawMktChart($('#mktCanvas'), mktChartSeries(rows), vol, state.mkt.weatherData);
  }
});
document.addEventListener('submit', e => {
  if (e.target.id === 'adjForm') {
    e.preventDefault();
    const name = $('#adjClient').value === '__new' ? $('#adjNew').value : $('#adjClient').value;
    adjAssign(name);
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'adjClient') { const n = $('#adjNew'); n.hidden = e.target.value !== '__new'; if (!n.hidden) n.focus(); }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.querySelector('.sidepanel:not([hidden])') && !document.querySelector('.opbox, .fpop')) closePanels(); });
// V250 · Manifest detail: ← → next / previous Cod Nave
document.addEventListener('keydown', e => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (!state.adj?.manOpen || state.adj.view !== 'manifest') return;
  if (!document.querySelector('.adj-man-dlg')) return;
  const t = e.target;
  if (t && (t.closest('input, textarea, select') || t.isContentEditable)) return;
  if (adjManifestNav(e.key === 'ArrowRight' ? 1 : -1)) e.preventDefault();
});

// =====================================================================================
// Phone (view-only link on a phone): Sales Start filter, Pallet Finder, Notes, long-press copy / paste
// =====================================================================================
state.ssDay = null;
function ssLabel() {
  const b = $('#ssBtn'); if (!b) return;
  b.classList.toggle('on', !!state.ssDay);
  b.textContent = state.ssDay ? `Sales Start: ${fmt(state.ssDay)}` : 'Sales Start';
}
// Sales Start filter: pick a day, then Apply filter
document.addEventListener('click', e => {
  if (e.target.id !== 'ssBtn') return;
  closeBoxes();
  const box = document.createElement('div'); box.className = 'opbox ssdlg';
  box.innerHTML = `<div class="op-head">Sales Start</div>
    <input type="date" class="ss-day" value="${state.ssDay || todayISO()}" aria-label="Sales Start date">
    <div class="op-foot">${state.ssDay ? '<button type="button" class="btn ghost" data-a="off">Remove filter</button>' : '<button type="button" class="btn ghost" data-a="cancel">Cancel</button>'}<button type="button" class="btn hot" data-a="apply">Apply filter</button></div>`;
  document.body.appendChild(box);
  const r = e.target.getBoundingClientRect();
  box.style.top = (r.bottom + 6) + 'px'; box.style.left = Math.max(8, Math.min(r.left, innerWidth - box.offsetWidth - 8)) + 'px';
  box.addEventListener('click', ev => {
    const a = ev.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'apply') state.ssDay = box.querySelector('.ss-day').value || todayISO();
    if (a === 'off') state.ssDay = null;
    box.remove(); ssLabel(); renderContainers();
  });
});
// ---------- V179 · Benchmarking (Gesex vs competitor inspection PDF) ----------
function bmState() {
  if (!state.bm) {
    state.bm = {
      vesselCode: '', key: null, date: todayISO(),
      gesexLabel: '', gesexVariety: '', gesexSize: '', gesexAgrosta: '', gesexBrix: '', gesexColor: '', gesexRefOpen: '',
      competitorName: '', competitorLabel: '', competitorVariety: '', competitorSize: '', competitorAgrosta: '', competitorBrix: '', competitorColor: '', competitorRefOpen: '',
      defectsG: [], defectsC: [], photosG: [], photosC: [],
      savedId: null, listOpen: false, savedItems: [], pendingDeleteId: null,
      _uid: 1,
    };
  }
  if (state.bm.gesexVariety == null) state.bm.gesexVariety = '';
  if (state.bm.gesexSize == null) state.bm.gesexSize = '';
  if (state.bm.gesexAgrosta == null) state.bm.gesexAgrosta = '';
  if (state.bm.gesexBrix == null) state.bm.gesexBrix = '';
  if (state.bm.gesexColor == null) state.bm.gesexColor = '';
  if (state.bm.gesexRefOpen == null) state.bm.gesexRefOpen = '';
  if (state.bm.competitorVariety == null) state.bm.competitorVariety = '';
  if (state.bm.competitorSize == null) state.bm.competitorSize = '';
  if (state.bm.competitorAgrosta == null) state.bm.competitorAgrosta = '';
  if (state.bm.competitorBrix == null) state.bm.competitorBrix = '';
  if (state.bm.competitorColor == null) state.bm.competitorColor = '';
  if (state.bm.competitorRefOpen == null) state.bm.competitorRefOpen = '';
  if (!Array.isArray(state.bm.savedItems)) state.bm.savedItems = [];
  return state.bm;
}
function bmFmtBrix(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return '—';
  if (/°/.test(raw)) return raw;
  const n = raw.replace(/[^\d.,\-]/g, '').replace(',', '.');
  return n ? `${n}°` : `${raw}°`;
}
function bmFmtRmb(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return '—';
  if (/RMB/i.test(raw)) return raw.replace(/\s+/g, ' ');
  const n = raw.replace(/[^\d.,\-]/g, '').replace(',', '.');
  return n ? `${n} RMB` : `${raw} RMB`;
}
/** Number-only for Excel (strip % / ° / spaces). */
function bmNumOnly(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return '';
  const n = raw.replace(/[^\d.,\-]/g, '').replace(',', '.');
  if (n === '' || n === '-' || n === '.' || n === '-.') return '';
  const num = Number(n);
  return Number.isFinite(num) ? String(num) : '';
}
function bmDataKey(b, c) {
  return [
    vkey(b.vesselCode || c?.vesselCode),
    b.date || '',
    U(b.gesexLabel || c?.mainLabel),
    U(b.competitorLabel),
    U(b.competitorName),
  ].join('|');
}
function bmExcelRows() {
  bmReadFields();
  const b = bmState();
  const c = bmContainer();
  const allNames = new Set();
  for (const d of [...(b.defectsG || []), ...(b.defectsC || [])]) {
    const name = String(d.name || '').trim();
    if (name) allNames.add(name);
  }
  const defs = (list) => {
    const map = {};
    for (const d of list || []) {
      const name = String(d.name || '').trim();
      if (!name) continue;
      map[name] = bmNumOnly(d.pct);
    }
    // Every defect column present in this comparative gets a value (0 if missing on this side)
    const o = {};
    for (const name of allNames) o[name] = map[name] !== '' && map[name] != null ? map[name] : '0';
    return o;
  };
  const ciudad = c?.salesCity || '';
  const fecha = isISO(b.date) ? fmt(b.date) : (b.date || '');
  const especie = c?.species || '';
  return [
    {
      etiqueta: b.gesexLabel || c?.mainLabel || '',
      ciudad, fecha,
      contenedor: c?.containerNo || '',
      recibidor: c?.client || '',
      especie,
      codNave: c?.vesselCode || b.vesselCode || '',
      calibre: b.gesexSize || '',
      variedad: b.gesexVariety || '',
      agrosta: String(b.gesexAgrosta || '').trim(),
      brix: bmNumOnly(b.gesexBrix),
      color: bmNumOnly(b.gesexColor) || String(b.gesexColor || '').trim(),
      defects: defs(b.defectsG),
    },
    {
      etiqueta: b.competitorLabel || '',
      ciudad, fecha,
      contenedor: '', // only Gesex rows carry container
      recibidor: '',
      especie,
      codNave: '',
      calibre: b.competitorSize || '',
      variedad: b.competitorVariety || '',
      agrosta: String(b.competitorAgrosta || '').trim(),
      brix: bmNumOnly(b.competitorBrix),
      color: bmNumOnly(b.competitorColor) || String(b.competitorColor || '').trim(),
      defects: defs(b.defectsC),
    },
  ];
}
async function bmAskSaveData() {
  bmReadFields();
  const b = bmState();
  const c = bmContainer();
  if (!b.vesselCode.trim()) { toast('Enter a Vessel Code first.', true); return; }
  if (!b.competitorName.trim()) { toast('Enter the exporter / client name first.', true); return; }
  const key = bmDataKey(b, c);
  b._dataKey = key;
  b._dataForce = false;
  const text = $('#bmDataText');
  let already = false;
  try {
    const r = await api('/api/benchmarking-data/check?key=' + encodeURIComponent(key));
    already = !!r.already;
  } catch { /* */ }
  if (text) {
    text.textContent = already
      ? 'Esta data ya fue guardada anteriormente. ¿Quieres guardarla nuevamente?'
      : '¿Estás seguro de guardar esta data en tu archivo?';
  }
  b._dataForce = already;
  const dlg = $('#bmDataDlg');
  if (dlg) dlg.hidden = false;
}
async function bmConfirmSaveData() {
  const dlg = $('#bmDataDlg');
  if (dlg) dlg.hidden = true;
  const b = bmState();
  const btn = $('#bmDataBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const rows = bmExcelRows();
    const r = await api('/api/benchmarking-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows, key: b._dataKey || bmDataKey(b, bmContainer()), force: !!b._dataForce }),
    });
    toast(`Data saved · ${r.fileName || 'Benchmarking data.xlsx'} (${r.rows} rows)`);
  } catch (e) {
    toast('Guardar Data en XLSX failed: ' + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Guardar Data en XLSX'; }
  }
}
function bmWeekDate(date) {
  if (isISO(date)) return date;
  const m = String(date || '').trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return todayISO();
}
function bmSemanaLabel(date) {
  return `semana ${isoWeek(bmWeekDate(date)).w}`;
}
function bmDisplayName(b, c) {
  const code = (c?.vesselCode || b.vesselCode || '—').trim() || '—';
  const exp = (b.competitorName || '—').trim() || '—';
  const d = isISO(b.date) ? fmt(b.date) : (b.date || fmt(todayISO()));
  return `${code} vs ${exp} ${d} ${bmSemanaLabel(b.date)}`;
}
function bmShownName(it) {
  const name = String(it?.name || '').trim();
  if (/semana\s+\d+/i.test(name)) return name;
  const date = isISO(it?.date) ? it.date : '';
  const sem = date ? bmSemanaLabel(date) : '';
  if (!sem) return name;
  const d = fmt(date);
  if (d && name.includes(d)) return name.replace(d, `${d} ${sem}`);
  return `${name} ${sem}`.trim();
}
function bmSnapshot() {
  bmReadFields();
  const b = bmState();
  return {
    vesselCode: b.vesselCode, key: b.key, date: b.date,
    gesexLabel: b.gesexLabel, gesexVariety: b.gesexVariety, gesexSize: b.gesexSize, gesexAgrosta: b.gesexAgrosta, gesexBrix: b.gesexBrix, gesexColor: b.gesexColor, gesexRefOpen: b.gesexRefOpen,
    competitorName: b.competitorName, competitorLabel: b.competitorLabel, competitorVariety: b.competitorVariety,
    competitorSize: b.competitorSize, competitorAgrosta: b.competitorAgrosta, competitorBrix: b.competitorBrix, competitorColor: b.competitorColor, competitorRefOpen: b.competitorRefOpen,
    defectsG: b.defectsG.map(d => ({ ...d })),
    defectsC: b.defectsC.map(d => ({ ...d })),
    photosG: b.photosG.map(p => ({ ...p })),
    photosC: b.photosC.map(p => ({ ...p })),
    _uid: b._uid,
  };
}
function bmApplySnapshot(data) {
  const b = bmState();
  Object.assign(b, {
    vesselCode: data.vesselCode || '',
    key: data.key || null,
    date: data.date || todayISO(),
    gesexLabel: data.gesexLabel || '',
    gesexVariety: data.gesexVariety || '',
    gesexSize: data.gesexSize || '',
    gesexAgrosta: data.gesexAgrosta || '',
    gesexBrix: data.gesexBrix || '',
    gesexColor: data.gesexColor || '',
    gesexRefOpen: data.gesexRefOpen || '',
    competitorName: data.competitorName || '',
    competitorLabel: data.competitorLabel || '',
    competitorVariety: data.competitorVariety || '',
    competitorSize: data.competitorSize || '',
    competitorAgrosta: data.competitorAgrosta || '',
    competitorBrix: data.competitorBrix || '',
    competitorColor: data.competitorColor || '',
    competitorRefOpen: data.competitorRefOpen || '',
    defectsG: Array.isArray(data.defectsG) ? data.defectsG.map(d => ({ ...d })) : [],
    defectsC: Array.isArray(data.defectsC) ? data.defectsC.map(d => ({ ...d })) : [],
    photosG: Array.isArray(data.photosG) ? data.photosG.map(p => ({ ...p })) : [],
    photosC: Array.isArray(data.photosC) ? data.photosC.map(p => ({ ...p })) : [],
    _uid: Number(data._uid) || b._uid || 1,
  });
}
async function bmRefreshSavedList() {
  const b = bmState();
  try {
    const r = await api('/api/benchmarking');
    b.savedItems = r.items || [];
  } catch (e) {
    b.savedItems = [];
    if (!REMOTE) toast('Could not load saved benchmarkings: ' + e.message, true);
  }
  bmRenderSavedList();
}
function bmRenderSavedList() {
  const b = bmState();
  const el = $('#bmSavedList');
  const tog = $('#bmSavedToggle');
  if (!el || !tog) return;
  el.hidden = !b.listOpen;
  tog.setAttribute('aria-expanded', b.listOpen ? 'true' : 'false');
  if (!b.listOpen) return;
  if (!b.savedItems.length) {
    el.innerHTML = `<div class="bm-saved-empty">No saved benchmarkings yet. Fill the form and press Save.</div>`;
    return;
  }
  el.innerHTML = b.savedItems.map(it => `<div class="bm-saved-row${it.id === b.savedId ? ' on' : ''}" data-bmopen="${esc(it.id)}">
    <div><span title="${esc(bmShownName(it))}">${esc(bmShownName(it))}</span>
      <small>${esc(it.date ? fmt(it.date) : '')}${it.savedAt ? ` · saved ${esc(String(it.savedAt).slice(0, 16).replace('T', ' '))}` : ''}</small></div>
    <button type="button" class="bm-saved-x" data-bmdel="${esc(it.id)}" aria-label="Delete">×</button>
  </div>`).join('');
}
async function bmSaveCurrent() {
  bmReadFields();
  const b = bmState();
  const c = bmContainer();
  if (!b.vesselCode.trim()) { toast('Enter a Vessel Code before saving.', true); return; }
  if (!b.competitorName.trim()) { toast('Enter the exporter / client name before saving.', true); return; }
  const name = bmDisplayName(b, c);
  const data = bmSnapshot();
  const btn = $('#bmSaveBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const r = await api('/api/benchmarking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: b.savedId || undefined, name, data }),
    });
    b.savedId = r.id;
    toast(`Saved: ${r.name}`);
    b.listOpen = true;
    await bmRefreshSavedList();
  } catch (e) {
    toast('Save failed: ' + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
  }
}
async function bmOpenSaved(id) {
  try {
    toast('Loading…');
    const r = await api('/api/benchmarking/' + encodeURIComponent(id));
    bmApplySnapshot(r.data || r);
    const b = bmState();
    b.savedId = r.id || id;
    renderBenchmarking();
    bmRenderSavedList();
    toast(`Opened: ${bmShownName({ name: r.name, date: r.date || r.data?.date }) || id}`);
  } catch (e) {
    toast('Could not open: ' + e.message, true);
  }
}
function bmAskDelete(id) {
  const b = bmState();
  const it = b.savedItems.find(x => x.id === id);
  b.pendingDeleteId = id;
  const dlg = $('#bmDelDlg');
  const text = $('#bmDelText');
  if (text) text.textContent = it?.name
    ? `¿Desea eliminar este benchmarking?\n\n${bmShownName(it)}`
    : '¿Desea eliminar este benchmarking?';
  if (dlg) dlg.hidden = false;
}
async function bmConfirmDelete() {
  const b = bmState();
  const id = b.pendingDeleteId;
  const dlg = $('#bmDelDlg');
  if (dlg) dlg.hidden = true;
  b.pendingDeleteId = null;
  if (!id) return;
  try {
    await api('/api/benchmarking/' + encodeURIComponent(id), { method: 'DELETE' });
    if (b.savedId === id) b.savedId = null;
    toast('Benchmarking deleted.');
    await bmRefreshSavedList();
  } catch (e) {
    toast('Delete failed: ' + e.message, true);
  }
}
function bmUid() { const b = bmState(); return 'bm' + (b._uid++); }
function bmHits() {
  const code = bmState().vesselCode.trim();
  if (!code) return [];
  return allByVessel(code);
}
function bmContainer() {
  const b = bmState();
  const hits = bmHits();
  if (!hits.length) return null;
  return hits.find(c => c.key === b.key) || hits[0];
}
function bmSyncFromVessel() {
  const b = bmState();
  const hits = bmHits();
  if (!hits.length) { b.key = null; return; }
  if (!hits.some(c => c.key === b.key)) b.key = hits[0].key;
  const c = bmContainer();
  if (c && !b.gesexLabel) b.gesexLabel = c.mainLabel || '';
  if (c && !b.gesexVariety) b.gesexVariety = c.mainVariety || '';
}
function bmDefRows(list) {
  if (!list.length) return `<p class="dnote">No defects yet. Add a name and %.</p>`;
  return `<div class="bm-defs">${list.map(d => `<div class="bm-def-row" data-id="${esc(d.id)}">
    <span title="${esc(d.name)}">${esc(d.name)}</span><b>${Number(d.pct).toFixed(1)}%</b>
    <button type="button" data-bmdefdel="${esc(d.id)}" aria-label="Remove">×</button>
  </div>`).join('')}</div>`;
}
function bmThumbs(list, side) {
  if (!list.length) return '';
  return `<div class="bm-thumbs" data-bmside="${esc(side)}">${list.map((p, i) => `<div class="bm-thumb-wrap" data-bmid="${esc(p.id)}" data-side="${esc(side)}">
    <div class="bm-thumb" draggable="true" data-bmid="${esc(p.id)}" data-side="${esc(side)}" title="Click to enlarge · drag to reorder">
      <img src="${p.dataUrl}" alt="" draggable="false">
      <em>${i + 1}</em>
      <button type="button" data-bmphotodel="${esc(p.id)}" data-side="${esc(side)}" aria-label="Remove">×</button>
    </div>
    <button type="button" class="bm-rot" data-bmphotorot="${esc(p.id)}" data-side="${esc(side)}" title="Rotate 90° for the report" aria-label="Rotate">↻</button>
  </div>`).join('')}</div>`;
}
async function bmRotatePhoto(side, id) {
  const b = bmState();
  const list = side === 'G' ? b.photosG : b.photosC;
  const p = list.find(x => x.id === id);
  if (!p?.dataUrl) return;
  const scrolls = bmColScrolls();
  try {
    const img = await loadImg(p.dataUrl);
    const cv = document.createElement('canvas');
    // 90° clockwise: newW = oldH, newH = oldW
    cv.width = img.naturalHeight;
    cv.height = img.naturalWidth;
    const x = cv.getContext('2d');
    x.translate(cv.width, 0);
    x.rotate(Math.PI / 2);
    x.drawImage(img, 0, 0);
    p.dataUrl = cv.toDataURL('image/jpeg', 0.82);
    p.w = cv.width;
    p.h = cv.height;
    renderBenchmarking();
    bmRestoreScrolls(scrolls);
  } catch (err) {
    toast('Could not rotate photo: ' + (err.message || err), true);
  }
}
function bmColScrolls() {
  return [...document.querySelectorAll('#bmBody .bm-col')].map(el => el.scrollTop);
}
function bmRestoreScrolls(arr) {
  if (!arr) return;
  document.querySelectorAll('#bmBody .bm-col').forEach((el, i) => {
    if (arr[i] != null) el.scrollTop = arr[i];
  });
}
function bmShowPhoto(dataUrl) {
  let box = $('#bmPhotoView');
  if (!box) {
    box = document.createElement('div');
    box.id = 'bmPhotoView';
    box.className = 'bm-photo-view';
    box.hidden = true;
    box.innerHTML = `<img alt=""><button type="button" class="bm-photo-x" aria-label="Close">×</button>`;
    document.body.appendChild(box);
    box.addEventListener('click', e => {
      if (e.target === box || e.target.closest('.bm-photo-x')) box.hidden = true;
    });
  }
  box.querySelector('img').src = dataUrl;
  box.hidden = false;
}
function bmReorder(side, fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  bmReadFields();
  const scrolls = bmColScrolls();
  const b = bmState();
  const arr = side === 'G' ? b.photosG : b.photosC;
  const fi = arr.findIndex(p => p.id === fromId);
  const ti = arr.findIndex(p => p.id === toId);
  if (fi < 0 || ti < 0) return;
  const [item] = arr.splice(fi, 1);
  arr.splice(ti, 0, item);
  renderBenchmarking();
  bmRestoreScrolls(scrolls);
}
function bmBindSort(side) {
  const root = document.querySelector(`.bm-thumbs[data-bmside="${side}"]`);
  if (!root) return;
  let dragId = null;
  let dragged = false;
  root.querySelectorAll('.bm-thumb').forEach(el => {
    el.addEventListener('dragstart', e => {
      if (e.target.closest('button')) { e.preventDefault(); return; }
      dragged = true;
      dragId = el.dataset.bmid;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragId); } catch { /* */ }
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      root.querySelectorAll('.drag-over').forEach(n => n.classList.remove('drag-over'));
      setTimeout(() => { dragged = false; }, 50);
    });
    el.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('drag-over'); });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drag-over');
      const from = (e.dataTransfer.getData('text/plain') || dragId || '').trim();
      bmReorder(side, from, el.dataset.bmid);
    });
    el.addEventListener('click', e => {
      if (e.target.closest('button') || dragged) return;
      const b = bmState();
      const list = side === 'G' ? b.photosG : b.photosC;
      const p = list.find(x => x.id === el.dataset.bmid);
      if (p?.dataUrl) bmShowPhoto(p.dataUrl);
    });
  });
}
function renderBenchmarking() {
  const b = bmState();
  bmSyncFromVessel();
  const c = bmContainer();
  const hits = bmHits();
  const body = $('#bmBody');
  if (!body) return;
  const meta = c ? `<div class="bm-meta">
      <div><span>Vessel code</span><b>${esc(c.vesselCode || '—')}</b></div>
      <div><span>Container</span><b>${esc(c.containerNo || '—')}</b></div>
      <div><span>Receiver</span><b>${esc(c.client || '—')}</b></div>
      <div><span>Species</span><b>${esc(c.species || '—')}</b></div>
      <div><span>City</span><b>${esc(c.salesCity || '—')}</b></div>
      <div><span>Vessel</span><b>${esc(c.vesselName || '—')}</b></div>
    </div>` : `<div class="bm-meta empty">Enter a Vessel Code to load Gesex cargo data from Tracking.</div>`;
  const pick = hits.length > 1
    ? `<div class="bm-field"><label>Container (this vessel has ${hits.length})</label>
        <select id="bmKey">${hits.map(h => `<option value="${esc(h.key)}" ${h.key === (c && c.key) ? 'selected' : ''}>${esc(h.containerNo || h.key)} · ${esc(h.client || '')}</option>`).join('')}</select>
      </div>` : '';
  body.innerHTML = `<div class="bm-split">
    <div class="bm-col">
      <div class="bm-col-h">Gesex box <small>our inspection</small></div>
      <div class="bm-field"><label>Vessel code</label>
        <input id="bmCode" type="text" value="${esc(b.vesselCode)}" placeholder="e.g. 0028 or M0028" autocomplete="off"></div>
      ${pick}
      <div class="bm-field"><label>Inspection date</label>
        <input id="bmDate" type="date" value="${esc(b.date || todayISO())}"></div>
      ${meta}
      <div class="bm-field"><label>Gesex label (for report)</label>
        <input id="bmGesexLabel" type="text" value="${esc(b.gesexLabel)}" placeholder="e.g. Qilin / Qidu"></div>
      <div class="bm-field"><label>Variedad (Gesex)</label>
        <input id="bmGesexVariety" type="text" value="${esc(b.gesexVariety)}" placeholder="e.g. Santina"></div>
      <div class="bm-field"><label>Calibre inspeccionado (Gesex)</label>
        <input id="bmGesexSize" type="text" value="${esc(b.gesexSize)}" placeholder="e.g. 2J / JD"></div>
      <div class="bm-field"><label>Agrosta (Durofel)</label>
        <input id="bmGesexAgrosta" type="number" inputmode="decimal" step="0.1" value="${esc(b.gesexAgrosta)}" placeholder="e.g. 72"></div>
      <div class="bm-field"><label>Brix (Gesex)</label>
        <input id="bmGesexBrix" type="text" inputmode="decimal" value="${esc(b.gesexBrix)}" placeholder="e.g. 17.5"></div>
      <div class="bm-field"><label>Color de Fruta (Gesex)</label>
        <input id="bmGesexColor" type="text" inputmode="decimal" value="${esc(b.gesexColor)}" placeholder="e.g. 3.8"></div>
      <div class="bm-field"><label>Reference open price</label>
        <div class="bm-rmb"><input id="bmGesexRefOpen" type="text" inputmode="decimal" value="${esc(b.gesexRefOpen)}" placeholder="e.g. 80"><span>RMB</span></div></div>
      <div class="bm-sec">Defects · Gesex</div>
      <div class="bm-def-add">
        <input id="bmDefGName" type="text" placeholder="Defect name (e.g. Pitting)">
        <input id="bmDefGPct" type="number" min="0" max="100" step="0.1" placeholder="%">
        <button type="button" class="btn hot" id="bmDefGAdd">Add defect</button>
      </div>
      ${bmDefRows(b.defectsG)}
      <div class="bm-sec">Photos · Gesex <small>(drag to reorder · 1024px · 4 per PDF page)</small></div>
      <label class="bm-drop" id="bmDropG">Drop photos or click to attach
        <input id="bmFileG" type="file" accept="image/*" multiple></label>
      ${bmThumbs(b.photosG, 'G')}
    </div>
    <div class="bm-col">
      <div class="bm-col-h comp">Competitor box <small>comparative sample</small></div>
      <div class="bm-field"><label>Exporter / client name</label>
        <input id="bmCompName" type="text" value="${esc(b.competitorName)}" placeholder="Competitor company name"></div>
      <div class="bm-field"><label>Competitor label</label>
        <input id="bmCompLabel" type="text" value="${esc(b.competitorLabel)}" placeholder="e.g. Copefrut"></div>
      <div class="bm-field"><label>Variedad (competitor)</label>
        <input id="bmCompVariety" type="text" value="${esc(b.competitorVariety)}" placeholder="e.g. Lapins"></div>
      <div class="bm-field"><label>Calibre inspeccionado (competitor)</label>
        <input id="bmCompSize" type="text" value="${esc(b.competitorSize)}" placeholder="e.g. 2J / JD"></div>
      <div class="bm-field"><label>Agrosta (Durofel)</label>
        <input id="bmCompAgrosta" type="number" inputmode="decimal" step="0.1" value="${esc(b.competitorAgrosta)}" placeholder="e.g. 68"></div>
      <div class="bm-field"><label>Brix (competitor)</label>
        <input id="bmCompBrix" type="text" inputmode="decimal" value="${esc(b.competitorBrix)}" placeholder="e.g. 17.5"></div>
      <div class="bm-field"><label>Color de Fruta (competitor)</label>
        <input id="bmCompColor" type="text" inputmode="decimal" value="${esc(b.competitorColor)}" placeholder="e.g. 3.8"></div>
      <div class="bm-field"><label>Reference open price</label>
        <div class="bm-rmb"><input id="bmCompRefOpen" type="text" inputmode="decimal" value="${esc(b.competitorRefOpen)}" placeholder="e.g. 80"><span>RMB</span></div></div>
      <div class="bm-sec">Defects · Competitor</div>
      <div class="bm-def-add">
        <input id="bmDefCName" type="text" placeholder="Defect name">
        <input id="bmDefCPct" type="number" min="0" max="100" step="0.1" placeholder="%">
        <button type="button" class="btn hot" id="bmDefCAdd">Add defect</button>
      </div>
      ${bmDefRows(b.defectsC)}
      <div class="bm-sec">Photos · Competitor <small>(after Gesex · drag to reorder)</small></div>
      <label class="bm-drop" id="bmDropC">Drop photos or click to attach
        <input id="bmFileC" type="file" accept="image/*" multiple></label>
      ${bmThumbs(b.photosC, 'C')}
    </div>
  </div>`;
  bmBindDrop($('#bmDropG'), 'G');
  bmBindDrop($('#bmDropC'), 'C');
  bmBindSort('G');
  bmBindSort('C');
}
function bmReadFields() {
  const b = bmState();
  const codeEl = $('#bmCode'); if (codeEl) b.vesselCode = codeEl.value.trim();
  const keyEl = $('#bmKey'); if (keyEl) b.key = keyEl.value;
  const dateEl = $('#bmDate'); if (dateEl) b.date = dateEl.value || todayISO();
  const gl = $('#bmGesexLabel'); if (gl) b.gesexLabel = gl.value.trim();
  const gv = $('#bmGesexVariety'); if (gv) b.gesexVariety = gv.value.trim();
  const gs = $('#bmGesexSize'); if (gs) b.gesexSize = gs.value.trim();
  const ga = $('#bmGesexAgrosta'); if (ga) b.gesexAgrosta = ga.value.trim();
  const gb = $('#bmGesexBrix'); if (gb) b.gesexBrix = gb.value.trim();
  const gc = $('#bmGesexColor'); if (gc) b.gesexColor = gc.value.trim();
  const gr = $('#bmGesexRefOpen'); if (gr) b.gesexRefOpen = gr.value.trim();
  const cn = $('#bmCompName'); if (cn) b.competitorName = cn.value.trim();
  const cl = $('#bmCompLabel'); if (cl) b.competitorLabel = cl.value.trim();
  const cv = $('#bmCompVariety'); if (cv) b.competitorVariety = cv.value.trim();
  const cs = $('#bmCompSize'); if (cs) b.competitorSize = cs.value.trim();
  const ca = $('#bmCompAgrosta'); if (ca) b.competitorAgrosta = ca.value.trim();
  const cb = $('#bmCompBrix'); if (cb) b.competitorBrix = cb.value.trim();
  const cc = $('#bmCompColor'); if (cc) b.competitorColor = cc.value.trim();
  const cr = $('#bmCompRefOpen'); if (cr) b.competitorRefOpen = cr.value.trim();
}
function bmAddDefect(side) {
  bmReadFields();
  const nameEl = side === 'G' ? $('#bmDefGName') : $('#bmDefCName');
  const pctEl = side === 'G' ? $('#bmDefGPct') : $('#bmDefCPct');
  const name = (nameEl?.value || '').trim();
  const pct = Number(pctEl?.value);
  if (!name) { toast('Write the defect name.', true); return; }
  if (!(pct >= 0) || Number.isNaN(pct)) { toast('Enter a defect percentage.', true); return; }
  const b = bmState();
  (side === 'G' ? b.defectsG : b.defectsC).push({ id: bmUid(), name, pct });
  if (nameEl) nameEl.value = '';
  if (pctEl) pctEl.value = '';
  renderBenchmarking();
}
async function bmResizeImage(file, maxW = 1024) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImg(url);
    const scale = Math.min(1, maxW / img.naturalWidth);
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const x = cv.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, w, h);
    x.drawImage(img, 0, 0, w, h);
    const dataUrl = cv.toDataURL('image/jpeg', 0.82);
    return { dataUrl, w, h, name: file.name || 'photo.jpg' };
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function bmAddPhotos(side, files) {
  const list = [...files].filter(f => /^image\//i.test(f.type) || /\.(jpe?g|png|webp|gif|heic)$/i.test(f.name || ''));
  if (!list.length) { toast('Select image files.', true); return; }
  bmReadFields();
  const b = bmState();
  toast(`Resizing ${list.length} photo${list.length === 1 ? '' : 's'} to 1024px…`);
  for (const f of list) {
    try {
      const img = await bmResizeImage(f, 1024);
      (side === 'G' ? b.photosG : b.photosC).push({ id: bmUid(), ...img });
    } catch (err) {
      toast(`Could not read ${f.name}: ${err.message || err}`, true);
    }
  }
  renderBenchmarking();
  toast(`Attached ${list.length} photo${list.length === 1 ? '' : 's'}.`);
}
function bmBindDrop(el, side) {
  if (!el) return;
  el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('over'); });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', e => {
    e.preventDefault(); el.classList.remove('over');
    bmAddPhotos(side, e.dataTransfer?.files || []);
  });
}
function bmDefectUnion(b) {
  const map = new Map();
  const add = (list, side) => {
    for (const d of list) {
      const k = String(d.name || '').trim().toLowerCase();
      if (!k) continue;
      if (!map.has(k)) map.set(k, { name: d.name.trim(), g: 0, c: 0 });
      const row = map.get(k);
      if (side === 'G') row.g = Number(d.pct) || 0;
      else row.c = Number(d.pct) || 0;
      row.name = d.name.trim() || row.name;
    }
  };
  add(b.defectsG, 'G');
  add(b.defectsC, 'C');
  return [...map.values()].sort((a, b2) => Math.max(b2.g, b2.c) - Math.max(a.g, a.c) || a.name.localeCompare(b2.name));
}
/** Diff Gesex − Competitor: + = more defects on Gesex, − = fewer. */
function bmVerdict(g, c) {
  const d = Math.round((Number(g) - Number(c)) * 10) / 10;
  if (Math.abs(d) < 0.05) return { text: '0.0%', tone: 'same', d: 0 };
  const sign = d > 0 ? '+' : '';
  return { text: `${sign}${d.toFixed(1)}%`, tone: d > 0 ? 'worse' : 'better', d };
}
function bmFmtSlash(iso) {
  if (!isISO(iso)) return iso || '—';
  return `${iso.slice(8)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}
function bmRoundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function bmWrapText(ctx, text, maxW) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const trial = line ? `${line} ${w}` : w;
    if (ctx.measureText(trial).width > maxW && line) { lines.push(line); line = w; }
    else line = trial;
  }
  if (line) lines.push(line);
  return lines;
}
/** Minimal multi-page PDF from JPEG page buffers (no external libs). */
function jpegPagesToPdfBlob(pages) {
  const enc = s => {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
    return out;
  };
  const parts = [];
  const offsets = [0];
  let pos = 0;
  const push = (u8) => { parts.push(u8); pos += u8.length; };
  const pushStr = s => push(enc(s));
  pushStr('%PDF-1.4\n');
  const n = pages.length;
  const kids = [];
  const obj = {};
  let next = 1;
  const catalogId = next++;
  const pagesId = next++;
  for (let i = 0; i < n; i++) {
    const pageId = next++;
    const contId = next++;
    const imgId = next++;
    kids.push(pageId);
    const p = pages[i];
    const w = p.wPt, h = p.hPt;
    obj[pageId] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${contId} 0 R /Resources << /XObject << /Im0 ${imgId} 0 R >> >> >>`;
    obj[contId] = { stream: enc(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`) };
    obj[imgId] = { img: p.jpeg, w: p.pxW, h: p.pxH };
  }
  obj[catalogId] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  obj[pagesId] = `<< /Type /Pages /Kids [${kids.map(id => id + ' 0 R').join(' ')}] /Count ${n} >>`;
  const writeObj = (id) => {
    offsets[id] = pos;
    const v = obj[id];
    if (typeof v === 'string') {
      pushStr(`${id} 0 obj\n${v}\nendobj\n`);
    } else if (v.stream) {
      pushStr(`${id} 0 obj\n<< /Length ${v.stream.length} >>\nstream\n`);
      push(v.stream);
      pushStr(`\nendstream\nendobj\n`);
    } else if (v.img) {
      pushStr(`${id} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${v.w} /Height ${v.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${v.img.length} >>\nstream\n`);
      push(v.img);
      pushStr(`\nendstream\nendobj\n`);
    }
  };
  for (let id = 1; id < next; id++) writeObj(id);
  const xrefPos = pos;
  pushStr(`xref\n0 ${next}\n`);
  pushStr('0000000000 65535 f \n');
  for (let id = 1; id < next; id++) {
    pushStr(String(offsets[id]).padStart(10, '0') + ' 00000 n \n');
  }
  pushStr(`trailer\n<< /Size ${next} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return new Blob([out], { type: 'application/pdf' });
}
function canvasToJpegBytes(cv, quality = 0.88) {
  return new Promise((resolve, reject) => {
    cv.toBlob(async blob => {
      if (!blob) return reject(new Error('JPEG encode failed'));
      const buf = new Uint8Array(await blob.arrayBuffer());
      resolve(buf);
    }, 'image/jpeg', quality);
  });
}
function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.split(',')[1] || '';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function bmLoadCoverLogos() {
  let gesex = null, fc = null;
  try { gesex = await loadImg('img/gesex.png'); } catch { gesex = null; }
  try {
    const raw = await loadImg('img/fruitcolor.jpg');
    fc = cleanGold(raw);
  } catch {
    try { fc = cleanGold(await loadImg('img/fruitcolor-gold.jpg')); } catch { fc = null; }
  }
  return { gesex, fc };
}
function bmNewCoverCanvas() {
  const S = 2, W = 842, H = 595;
  const cv = document.createElement('canvas');
  cv.width = W * S; cv.height = H * S;
  const x = cv.getContext('2d');
  x.scale(S, S);
  return { cv, x, W, H, S };
}
function bmPaintCoverBg(x, W, H, gesex) {
  x.fillStyle = '#0D2B5F';
  x.fillRect(0, 0, W, H);
  if (!gesex) return;
  x.save();
  x.globalAlpha = 0.07;
  const wm = 260;
  const gW = gesex.naturalWidth * wm / gesex.naturalHeight;
  x.drawImage(gesex, (W - gW) / 2, (H - wm) / 2 - 10, gW, wm);
  x.restore();
}
/** Header: Benchmarking title + GESEX/FC logos. logosLeft = page 2 (defects overflow). Returns y under the rule. */
function bmDrawCoverHeader(x, W, H, pad, gesex, fc, logosLeft) {
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  const LIME = '#C8E84A';
  const GREY_LINE = 'rgba(180,200,220,0.55)';
  const titleY = pad + 18;
  const logoH = 26;
  x.fillStyle = LIME;
  x.font = `700 20px ${FONT}`;
  x.textBaseline = 'alphabetic';
  if (logosLeft) {
    let lx = pad;
    if (gesex) {
      const gW = gesex.naturalWidth * logoH / gesex.naturalHeight;
      x.drawImage(gesex, lx, pad - 2, gW, logoH);
      lx += gW + 8;
    }
    if (fc) {
      const fW = fc.width * logoH / fc.height;
      x.drawImage(fc, lx, pad - 2, fW, logoH);
      lx += fW + 14;
    }
    x.fillText('Benchmarking', lx, titleY);
  } else {
    x.fillText('Benchmarking', pad, titleY);
    let lx = W - pad;
    if (fc) {
      const fW = fc.width * logoH / fc.height;
      lx -= fW;
      x.drawImage(fc, lx, pad - 2, fW, logoH);
      lx -= 8;
    }
    if (gesex) {
      const gW = gesex.naturalWidth * logoH / gesex.naturalHeight;
      lx -= gW;
      x.drawImage(gesex, lx, pad - 2, gW, logoH);
    }
  }
  const ruleY = pad + 28;
  x.strokeStyle = GREY_LINE;
  x.lineWidth = 1;
  x.beginPath();
  x.moveTo(pad, ruleY);
  x.lineTo(W - pad, ruleY);
  x.stroke();
  return ruleY + 20;
}
function bmDrawCoverFooter(x, W, H, pad, pageNo, totalPages) {
  const MUTED = 'rgba(210,225,245,0.72)';
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  x.fillStyle = MUTED;
  x.font = `8px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText('GESEX · Smart Fruit for Good · Documento Confidencial', pad, H - 14);
  const pg = totalPages > 1 ? `Pagina ${pageNo} de ${totalPages}` : `Pagina ${pageNo}`;
  x.fillText(pg, W - pad - x.measureText(pg).width, H - 14);
}
function bmDrawDefectsTable(x, y, spec) {
  const {
    pad, tableW, tHead, tRow, c1, c2, c3, rows, gLabel, cLabel, H, maxBottom,
  } = spec;
  const CARD = 'rgba(255,255,255,0.08)', CARD_LINE = 'rgba(160,200,255,0.28)';
  const LIME = '#C8E84A', MUTED = 'rgba(210,225,245,0.72)', WHITE = '#FFFFFF';
  const ROW_ALT = 'rgba(255,255,255,0.04)', HEAD = 'rgba(0,0,0,0.22)';
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  x.fillStyle = LIME;
  x.font = `700 9px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText('DEFECTOS', pad, y);
  y += 14;
  const defCount = Math.max(rows.length, 1) + 1;
  const needH = 8 + tHead + defCount * tRow + 8;
  const defH = Math.min(needH, Math.max(tHead + tRow * 2, maxBottom - y));
  bmRoundRect(x, pad, y, tableW, defH, 10);
  x.fillStyle = CARD;
  x.fill();
  x.strokeStyle = CARD_LINE;
  x.lineWidth = 1;
  x.stroke();
  const boxBottom = y + defH;
  let ty = y + 5;
  const drawHead = (labels) => {
    x.fillStyle = HEAD;
    x.fillRect(pad + 6, ty, tableW - 12, tHead);
    x.fillStyle = WHITE;
    x.font = `700 8px ${FONT}`;
    x.textBaseline = 'middle';
    const mid = ty + tHead / 2;
    x.fillText(labels[0], pad + 12, mid);
    x.fillText(String(labels[1]).slice(0, 18), pad + 6 + c1, mid);
    x.fillText(String(labels[2]).slice(0, 18), pad + 6 + c1 + c2, mid);
    if (labels[3]) x.fillText(labels[3], pad + 6 + c1 + c2 + c3, mid);
    ty += tHead;
    x.textBaseline = 'alphabetic';
  };
  const drawTextRow = (name, gVal, cVal, diffText, bold) => {
    if (ty + tRow > boxBottom - 4) return false;
    x.fillStyle = WHITE;
    x.font = `${bold ? '700 ' : ''}8px ${FONT}`;
    x.fillText(String(name).slice(0, 30), pad + 12, ty + 11);
    x.font = `700 8px ${FONT}`;
    x.fillText(String(gVal), pad + 6 + c1, ty + 11);
    x.fillText(String(cVal), pad + 6 + c1 + c2, ty + 11);
    x.fillStyle = WHITE;
    if (diffText != null && diffText !== '') x.fillText(String(diffText), pad + 6 + c1 + c2 + c3, ty + 11);
    ty += tRow;
    return true;
  };
  drawHead(['Defecto', gLabel, cLabel, 'Diferencia']);
  let clipped = false;
  if (!rows.length) {
    x.fillStyle = MUTED;
    x.font = `8px ${FONT}`;
    x.fillText('Sin defectos registrados.', pad + 12, ty + 11);
    ty += tRow;
  } else {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (ty + tRow > boxBottom - 4) { clipped = true; break; }
      if (i % 2 === 0) {
        x.fillStyle = ROW_ALT;
        x.fillRect(pad + 6, ty, tableW - 12, tRow);
      }
      const v = bmVerdict(r.g, r.c);
      if (!drawTextRow(r.name, Number(r.g).toFixed(1) + '%', Number(r.c).toFixed(1) + '%', v.text, false)) clipped = true;
    }
  }
  const totG = rows.reduce((a, r) => a + r.g, 0);
  const totC = rows.reduce((a, r) => a + r.c, 0);
  if (ty + tRow > boxBottom - 4) clipped = true;
  else {
    x.fillStyle = 'rgba(200,232,74,0.10)';
    x.fillRect(pad + 6, ty, tableW - 12, tRow);
    if (!drawTextRow('Total', totG.toFixed(1) + '%', totC.toFixed(1) + '%', bmVerdict(totG, totC).text, true)) clipped = true;
  }
  return { clipped, needH, y: boxBottom };
}
function bmDrawRefOpenPriceTable(x, y, spec) {
  const {
    pad, tableW, tHead, tRow, c1, c2, gLabel, cLabel, gPrice, cPrice, maxBottom,
  } = spec;
  const CARD = 'rgba(255,255,255,0.08)', CARD_LINE = 'rgba(160,200,255,0.28)';
  const LIME = '#C8E84A', WHITE = '#FFFFFF';
  const MUTED = 'rgba(210,225,245,0.72)';
  const ROW_ALT = 'rgba(255,255,255,0.04)', HEAD = 'rgba(0,0,0,0.22)';
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  const NOTE = '* Reference prices per 2.5 kg unit box';
  const noteH = 14;
  x.fillStyle = LIME;
  x.font = `700 9px ${FONT}`;
  x.textBaseline = 'alphabetic';
  x.fillText('REFERENCE OPEN PRICE', pad, y);
  y += 14;
  const needH = 8 + tHead + tRow + 8;
  const boxH = Math.min(needH, Math.max(tHead + tRow + 8, maxBottom - y - noteH));
  bmRoundRect(x, pad, y, tableW, boxH, 10);
  x.fillStyle = CARD;
  x.fill();
  x.strokeStyle = CARD_LINE;
  x.lineWidth = 1;
  x.stroke();
  let ty = y + 5;
  x.fillStyle = HEAD;
  x.fillRect(pad + 6, ty, tableW - 12, tHead);
  x.fillStyle = WHITE;
  x.font = `700 8px ${FONT}`;
  x.textBaseline = 'middle';
  const mid = ty + tHead / 2;
  x.fillText('Etiqueta', pad + 12, mid);
  x.fillText(String(gLabel).slice(0, 18), pad + 6 + c1, mid);
  x.fillText(String(cLabel).slice(0, 18), pad + 6 + c1 + c2, mid);
  ty += tHead;
  x.textBaseline = 'alphabetic';
  x.fillStyle = ROW_ALT;
  x.fillRect(pad + 6, ty, tableW - 12, tRow);
  x.fillStyle = WHITE;
  x.font = `8px ${FONT}`;
  x.fillText('Precio', pad + 12, ty + 11);
  x.font = `700 8px ${FONT}`;
  x.fillText(String(gPrice), pad + 6 + c1, ty + 11);
  x.fillText(String(cPrice), pad + 6 + c1 + c2, ty + 11);
  const noteY = y + boxH + 12;
  x.fillStyle = MUTED;
  x.font = `7.5px ${FONT}`;
  x.fillText(NOTE, pad, noteY);
  return { y: noteY, needH: needH + noteH };
}
function bmDrawDefectsAndRef(x, y, spec) {
  const refNeedH = 8 + spec.tHead + spec.tRow + 8;
  const refNoteH = 14;
  const refBlock = 16 + 14 + refNeedH + refNoteH;
  const def = bmDrawDefectsTable(x, y, { ...spec, maxBottom: spec.maxBottom - refBlock });
  bmDrawRefOpenPriceTable(x, def.y + 16, spec);
  return def;
}
async function bmBuildCoverPages(b, c, photoPages = 0) {
  const { gesex, fc } = await bmLoadCoverLogos();
  const W = 842, H = 595, pad = 28;
  const CARD = 'rgba(255,255,255,0.08)', CARD_LINE = 'rgba(160,200,255,0.28)';
  const LIME = '#C8E84A', MUTED = 'rgba(210,225,245,0.72)', WHITE = '#FFFFFF';
  const ROW_ALT = 'rgba(255,255,255,0.04)', HEAD = 'rgba(0,0,0,0.22)';
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  const rows = bmDefectUnion(b);
  const gLabel = b.gesexLabel || c?.mainLabel || 'Gesex';
  const cLabel = b.competitorLabel || b.competitorName || '—';
  const tableW = W - pad * 2;
  const c1 = tableW * 0.34, c2 = tableW * 0.22, c3 = tableW * 0.22;
  const tRow = 15, tHead = 17;
  const defCount = Math.max(rows.length, 1) + 1;
  const defNeedH = 8 + tHead + defCount * tRow + 8;
  const defTitleH = 14;
  const refTitleH = 14;
  const refNeedH = 8 + tHead + tRow + 8;
  const refNoteH = 14;
  const refGap = 16;
  const foot = 28;

  const sizeG = (b.gesexSize || '').trim();
  const sizeC = (b.competitorSize || '').trim();
  const sameSize = sizeG && sizeC && sizeG.toUpperCase() === sizeC.toUpperCase();
  const fields = [
    ['Fecha', bmFmtSlash(b.date)],
    ['Ciudad', c?.salesCity || '—'],
    ['Transporte', /^A/i.test(c?.transport || '') ? 'Aereo' : 'Maritimo'],
    ['Nave / Vuelo', c?.vesselName || '—'],
    ['Recibidor', c?.client || '—'],
    ['Contenedor / AWB', c?.containerNo || '—'],
    ['Especie', c?.species || '—'],
    ['Cod. Nave', c?.vesselCode || b.vesselCode || '—'],
    ['Etiqueta Gesex', b.gesexLabel || c?.mainLabel || '—'],
    ['Cliente comparativa', b.competitorName || '—'],
    ['Etiqueta competencia', b.competitorLabel || '—'],
  ];
  if (sameSize) fields.push(['Calibre inspeccionado', sizeG]);
  else {
    if (sizeG) fields.push(['Calibre Gesex', sizeG]);
    if (sizeC) fields.push(['Calibre competencia', sizeC]);
  }
  const metaLines = [
    ['Variedad', (b.gesexVariety || '').trim() || '—', (b.competitorVariety || '').trim() || '—'],
    ['Calibre', sizeG || '—', sizeC || '—'],
    ['Brix', bmFmtBrix(b.gesexBrix), bmFmtBrix(b.competitorBrix)],
    ['Agrosta (Durofel)', String(b.gesexAgrosta || '').trim() || '—', String(b.competitorAgrosta || '').trim() || '—'],
    ['Color de Fruta', (b.gesexColor || '').trim() || '—', (b.competitorColor || '').trim() || '—'],
  ];

  // Measure page-1 y after box 2 (intro wrap needs a live context)
  const probe = bmNewCoverCanvas();
  bmPaintCoverBg(probe.x, W, H, gesex);
  let y = bmDrawCoverHeader(probe.x, W, H, pad, gesex, fc, false);
  y += 8;
  probe.x.font = `9.5px ${FONT}`;
  const intro = `Estimados,\nSe realizo una comparativa entre nuestro contenedor "${c?.containerNo || '—'}", perteneciente a la nave/vuelo "${c?.vesselName || '—'}" y una muestra de la exportadora "${b.competitorName || '—'}". A continuacion se detallan sus resultados.`;
  for (const para of intro.split('\n')) {
    y += bmWrapText(probe.x, para, W - pad * 2).length * 16 + 6;
  }
  y += 14;
  const rowH = 13;
  const half = Math.ceil(fields.length / 2);
  const cardInnerH = 14 + half * rowH + 12;
  y += 16 + cardInnerH + 14;
  const metaH = 8 + tHead + metaLines.length * tRow + 8;
  y += metaH + 16;
  const remainForDef = H - foot - y;
  const defRefBlock = defTitleH + defNeedH + refGap + refTitleH + refNeedH + refNoteH;
  const defectsOverflow = defRefBlock > remainForDef + 2;
  const coverCount = defectsOverflow ? 2 : 1;
  const gRef = bmFmtRmb(b.gesexRefOpen);
  const cRef = bmFmtRmb(b.competitorRefOpen);

  const drawPage1 = (pageNo, totalPages) => {
    const { cv, x } = bmNewCoverCanvas();
    bmPaintCoverBg(x, W, H, gesex);
    let yy = bmDrawCoverHeader(x, W, H, pad, gesex, fc, false);
    yy += 8;
    x.fillStyle = WHITE;
    x.font = `9.5px ${FONT}`;
    for (const para of intro.split('\n')) {
      for (const line of bmWrapText(x, para, W - pad * 2)) {
        x.fillText(line, pad, yy);
        yy += 16;
      }
      yy += 6;
    }
    yy += 14;
    x.fillStyle = LIME;
    x.font = `700 9px ${FONT}`;
    x.fillText('DATOS GENERALES', pad, yy);
    yy += 16;
    const cardPad = 12;
    const labelW = 130;
    const midX = pad + (W - pad * 2) / 2 + 8;
    bmRoundRect(x, pad, yy, W - pad * 2, cardInnerH, 10);
    x.fillStyle = CARD;
    x.fill();
    x.strokeStyle = CARD_LINE;
    x.lineWidth = 1;
    x.stroke();
    x.font = `8.5px ${FONT}`;
    fields.forEach((f, i) => {
      const col = i < half ? 0 : 1;
      const row = i < half ? i : i - half;
      const fx = col === 0 ? pad + cardPad : midX;
      const fy = yy + 18 + row * rowH;
      x.fillStyle = MUTED;
      x.fillText(f[0], fx, fy);
      x.fillStyle = WHITE;
      const t = String(f[1]);
      x.fillText(t.length > 36 ? t.slice(0, 35) + '…' : t, fx + labelW, fy);
    });
    yy += cardInnerH + 14;

    bmRoundRect(x, pad, yy, tableW, metaH, 10);
    x.fillStyle = CARD;
    x.fill();
    x.strokeStyle = CARD_LINE;
    x.stroke();
    let ty = yy + 5;
    x.fillStyle = HEAD;
    x.fillRect(pad + 6, ty, tableW - 12, tHead);
    x.fillStyle = WHITE;
    x.font = `700 8px ${FONT}`;
    x.textBaseline = 'middle';
    const mid = ty + tHead / 2;
    x.fillText('Etiqueta', pad + 12, mid);
    x.fillText(String(gLabel).slice(0, 18), pad + 6 + c1, mid);
    x.fillText(String(cLabel).slice(0, 18), pad + 6 + c1 + c2, mid);
    ty += tHead;
    x.textBaseline = 'alphabetic';
    metaLines.forEach((row, i) => {
      if (i % 2 === 0) {
        x.fillStyle = ROW_ALT;
        x.fillRect(pad + 6, ty, tableW - 12, tRow);
      }
      x.fillStyle = WHITE;
      x.font = `8px ${FONT}`;
      x.fillText(String(row[0]).slice(0, 30), pad + 12, ty + 11);
      x.font = `700 8px ${FONT}`;
      x.fillText(String(row[1]), pad + 6 + c1, ty + 11);
      x.fillText(String(row[2]), pad + 6 + c1 + c2, ty + 11);
      ty += tRow;
    });
    yy += metaH + 16;
    if (!defectsOverflow) {
      bmDrawDefectsAndRef(x, yy, {
        pad, tableW, tHead, tRow, c1, c2, c3, rows, gLabel, cLabel, H,
        gPrice: gRef, cPrice: cRef,
        maxBottom: H - foot,
      });
    }
    bmDrawCoverFooter(x, W, H, pad, pageNo, totalPages);
    return cv;
  };

  const drawDefectsPage = (pageNo, totalPages) => {
    const { cv, x } = bmNewCoverCanvas();
    bmPaintCoverBg(x, W, H, gesex);
    let yy = bmDrawCoverHeader(x, W, H, pad, gesex, fc, true);
    yy += 10;
    const pageRow = Math.min(22, Math.max(tRow, Math.floor((H - foot - yy - defTitleH - 16 - tHead - refGap - refTitleH - refNeedH - refNoteH) / Math.max(defCount, 1))));
    bmDrawDefectsAndRef(x, yy, {
      pad, tableW, tHead, tRow: pageRow, c1, c2, c3, rows, gLabel, cLabel, H,
      gPrice: gRef, cPrice: cRef,
      maxBottom: H - foot,
    });
    bmDrawCoverFooter(x, W, H, pad, pageNo, totalPages);
    return cv;
  };

  const totalPages = coverCount + (Number(photoPages) || 0);
  const out = [drawPage1(1, totalPages)];
  if (defectsOverflow) out.push(drawDefectsPage(2, totalPages));
  return { canvases: out, coverCount, defectsOverflow };
}
async function bmBuildCoverCanvas(b, c) {
  const { canvases } = await bmBuildCoverPages(b, c, 0);
  return canvases[0];
}
/** Landscape page with up to 4 photos in a 2×2 grid. */
async function bmBuildPhotoGridPage(items, pageNo, totalPages) {
  const W = 842, H = 595, S = 2;
  const cv = document.createElement('canvas');
  cv.width = W * S; cv.height = H * S;
  const x = cv.getContext('2d');
  x.scale(S, S);
  const BG = '#0D2B5F', CARD = 'rgba(255,255,255,0.08)', CARD_LINE = 'rgba(160,200,255,0.28)', MUTED = 'rgba(210,225,245,0.72)', WHITE = '#fff';
  const FONT = 'Helvetica, Arial, "Segoe UI", sans-serif';
  x.fillStyle = BG;
  x.fillRect(0, 0, W, H);
  const margin = 18, gap = 10, foot = 22;
  const cellW = (W - margin * 2 - gap) / 2;
  const cellH = (H - margin * 2 - gap - foot) / 2;
  for (let i = 0; i < 4; i++) {
    const col = i % 2, row = Math.floor(i / 2);
    const cx = margin + col * (cellW + gap);
    const cy = margin + row * (cellH + gap);
    bmRoundRect(x, cx, cy, cellW, cellH, 8);
    x.fillStyle = CARD;
    x.fill();
    x.strokeStyle = CARD_LINE;
    x.lineWidth = 1;
    x.stroke();
    const it = items[i];
    if (!it) continue;
    const img = await loadImg(it.p.dataUrl);
    const capH = 16;
    const boxW = cellW - 12, boxH = cellH - 12 - capH;
    const scale = Math.min(boxW / img.naturalWidth, boxH / img.naturalHeight);
    const dw = img.naturalWidth * scale, dh = img.naturalHeight * scale;
    const dx = cx + 6 + (boxW - dw) / 2;
    const dy = cy + 6 + (boxH - dh) / 2;
    x.drawImage(img, dx, dy, dw, dh);
    x.fillStyle = WHITE;
    x.font = `700 8px ${FONT}`;
    x.fillText(String(it.cap).slice(0, 48), cx + 8, cy + cellH - 6);
  }
  x.fillStyle = MUTED;
  x.font = `8px ${FONT}`;
  x.fillText('GESEX · Benchmarking · fotos', margin, H - 8);
  const right = `Pagina ${pageNo} de ${totalPages}`;
  x.fillText(right, W - margin - x.measureText(right).width, H - 8);
  return cv;
}
async function bmGeneratePdf() {
  bmReadFields();
  const b = bmState();
  const c = bmContainer();
  if (!c) { toast('Enter a valid Vessel Code from Tracking first.', true); return; }
  if (!b.competitorName) { toast('Enter the competitor / client name on the right.', true); return; }
  const btn = $('#bmPdfBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Building PDF…'; }
  try {
    const pages = [];
    const gLabel = b.gesexLabel || c.mainLabel || 'Gesex';
    const cLabel = b.competitorLabel || b.competitorName || 'Competencia';
    const exporter = b.competitorName || b.competitorLabel || 'Exportadora';
    const photoList = [
      ...b.photosG.map((p, i) => ({ p, cap: `Gesex · ${gLabel} · ${i + 1}` })),
      ...b.photosC.map((p, i) => ({ p, cap: `${exporter} · ${i + 1}` })),
    ];
    const chunks = [];
    for (let i = 0; i < photoList.length; i += 4) chunks.push(photoList.slice(i, i + 4));
    const { canvases: coverCvs, coverCount } = await bmBuildCoverPages(b, c, chunks.length);
    const totalPages = coverCount + chunks.length;
    for (const cover of coverCvs) {
      pages.push({ jpeg: await canvasToJpegBytes(cover, 0.9), wPt: 842, hPt: 595, pxW: cover.width, pxH: cover.height });
    }
    for (let i = 0; i < chunks.length; i++) {
      const cv = await bmBuildPhotoGridPage(chunks[i], coverCount + i + 1, totalPages);
      pages.push({ jpeg: await canvasToJpegBytes(cv, 0.85), wPt: 842, hPt: 595, pxW: cv.width, pxH: cv.height });
    }
    const blob = jpegPagesToPdfBlob(pages);
    const dateLabel = isISO(b.date) ? fmt(b.date) : (b.date || fmt(todayISO()));
    const folderName = `${gLabel} VS ${cLabel} ${dateLabel}`;
    const fileName = `Benchmarking ${folderName} ${bmSemanaLabel(b.date)}.pdf`.replace(/\s+/g, ' ').trim();
    try {
      await fetch('/api/benchmarking-pdf', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Folder-Name': encodeURIComponent(folderName),
          'X-Filename': encodeURIComponent(fileName),
        },
        body: blob,
      }).then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
        return data;
      });
      toast(`PDF saved · ${folderName} (${pages.length} page${pages.length === 1 ? '' : 's'}).`);
    } catch (err) {
      // fallback download if OneDrive write fails
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 8000);
      toast(`PDF downloaded (OneDrive save failed: ${err.message || err}).`, true);
    }
  } catch (err) {
    toast('PDF failed: ' + (err.message || err), true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Generate PDF report'; }
  }
}
document.addEventListener('click', e => {
  if (e.target.id === 'bmPdfBtn' || e.target.closest?.('#bmPdfBtn')) {
    e.preventDefault();
    bmGeneratePdf();
    return;
  }
  if (e.target.id === 'bmSaveBtn' || e.target.closest?.('#bmSaveBtn')) {
    e.preventDefault();
    bmSaveCurrent();
    return;
  }
  if (e.target.id === 'bmDataBtn' || e.target.closest?.('#bmDataBtn')) {
    e.preventDefault();
    bmAskSaveData();
    return;
  }
  if (e.target.id === 'bmDataCancel') {
    const dlg = $('#bmDataDlg'); if (dlg) dlg.hidden = true;
    return;
  }
  if (e.target.id === 'bmDataOk') {
    bmConfirmSaveData();
    return;
  }
  if (e.target.id === 'bmSavedToggle' || e.target.closest?.('#bmSavedToggle')) {
    e.preventDefault();
    const b = bmState();
    b.listOpen = !b.listOpen;
    if (b.listOpen) bmRefreshSavedList();
    else bmRenderSavedList();
    return;
  }
  const openBm = e.target.closest?.('[data-bmopen]');
  if (openBm && !e.target.closest('[data-bmdel]')) {
    e.preventDefault();
    bmOpenSaved(openBm.dataset.bmopen);
    return;
  }
  const delBm = e.target.closest?.('[data-bmdel]');
  if (delBm) {
    e.preventDefault();
    e.stopPropagation();
    bmAskDelete(delBm.dataset.bmdel);
    return;
  }
  if (e.target.id === 'bmDelCancel') {
    const b = bmState();
    b.pendingDeleteId = null;
    const dlg = $('#bmDelDlg'); if (dlg) dlg.hidden = true;
    return;
  }
  if (e.target.id === 'bmDelOk') {
    bmConfirmDelete();
    return;
  }
  if (e.target.id === 'bmDefGAdd') { bmAddDefect('G'); return; }
  if (e.target.id === 'bmDefCAdd') { bmAddDefect('C'); return; }
  const delD = e.target.closest?.('[data-bmdefdel]');
  if (delD) {
    bmReadFields();
    const id = delD.dataset.bmdefdel;
    const b = bmState();
    b.defectsG = b.defectsG.filter(d => d.id !== id);
    b.defectsC = b.defectsC.filter(d => d.id !== id);
    renderBenchmarking();
    return;
  }
  const rotP = e.target.closest?.('[data-bmphotorot]');
  if (rotP) {
    e.preventDefault();
    e.stopPropagation();
    bmRotatePhoto(rotP.dataset.side, rotP.dataset.bmphotorot);
    return;
  }
  const delP = e.target.closest?.('[data-bmphotodel]');
  if (delP) {
    bmReadFields();
    const scrolls = bmColScrolls();
    const id = delP.dataset.bmphotodel;
    const side = delP.dataset.side;
    const b = bmState();
    if (side === 'G') b.photosG = b.photosG.filter(p => p.id !== id);
    else b.photosC = b.photosC.filter(p => p.id !== id);
    renderBenchmarking();
    bmRestoreScrolls(scrolls);
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'bmCode' || e.target.id === 'bmKey' || e.target.id === 'bmDate'
    || e.target.id === 'bmGesexLabel' || e.target.id === 'bmGesexVariety' || e.target.id === 'bmGesexSize' || e.target.id === 'bmGesexAgrosta' || e.target.id === 'bmGesexBrix' || e.target.id === 'bmGesexColor'
    || e.target.id === 'bmCompName' || e.target.id === 'bmCompLabel' || e.target.id === 'bmCompVariety' || e.target.id === 'bmCompSize' || e.target.id === 'bmCompAgrosta' || e.target.id === 'bmCompBrix' || e.target.id === 'bmCompColor') {
    bmReadFields();
    if (e.target.id === 'bmCode') {
      const b = bmState();
      b.key = null;
      b.gesexLabel = '';
      b.gesexVariety = '';
      bmSyncFromVessel();
    }
    renderBenchmarking();
    return;
  }
  if (e.target.id === 'bmFileG') { bmAddPhotos('G', e.target.files || []); e.target.value = ''; return; }
  if (e.target.id === 'bmFileC') { bmAddPhotos('C', e.target.files || []); e.target.value = ''; return; }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.target.id === 'bmDefGName' || e.target.id === 'bmDefGPct')) { e.preventDefault(); bmAddDefect('G'); }
  if (e.key === 'Enter' && (e.target.id === 'bmDefCName' || e.target.id === 'bmDefCPct')) { e.preventDefault(); bmAddDefect('C'); }
});

// ---------- V189 · Agrosta (Random / Soft / Sensitive Batch → Firmeza Documento Madre) ----------
// V235 · Agrosta: one centered box form → then Random | Sensitive | Soft Excel panels
const AGROSTA_BATCHES = [
  { id: 'random', title: 'Random', batch: 'Random Batch', cls: '' },
  { id: 'sensitive', title: 'Sensitive', batch: 'Sensitive Batch', cls: 'sensitive' },
  { id: 'soft', title: 'Soft', batch: 'Soft Batch', cls: 'soft' },
];

function agrostaSessionBlank() {
  return {
    boxNumber: '', sampleType: '', vesselCode: '', container: null, palletN: '', palletQ: '',
    shipWarn: null,
    fruit: null, fruits: [], fruitConfirmed: false, fruitEditing: false,
    boxConfirmed: false,
    exportadora: '', compLabel: '', compCalibre: '', compVariety: '', compCity: '',
  };
}
function agrostaBatchBlank() {
  return { preview: [], excelBase64: '', fileName: '', lastAvg: null, loadedOk: false };
}
function agrostaInitState() {
  return {
    session: agrostaSessionBlank(),
    random: agrostaBatchBlank(),
    sensitive: agrostaBatchBlank(),
    soft: agrostaBatchBlank(),
  };
}
state.agrosta = agrostaInitState();

function agrostaDurofelAvg(preview) {
  const vals = (preview || []).map(p => Number(p.durofel)).filter(Number.isFinite);
  if (!vals.length) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
}
/** Random batch label from average: Soft <65 · Sensitive >65–70 · Firm >70–75 · Extremely firm >75 */
function agrostaRandomClass(avg) {
  const d = Number(avg);
  if (!Number.isFinite(d)) return '';
  if (d < 65) return 'Soft';
  if (d <= 70) return 'Sensitive'; // includes 65 (boundary Soft/Sensitive)
  if (d <= 75) return 'Firm';
  return 'Extremely firm';
}
function agrostaSoftInRange(avg) {
  const d = Number(avg);
  return Number.isFinite(d) && d < 65;
}
function agrostaSensitiveInRange(avg) {
  const d = Number(avg);
  return Number.isFinite(d) && d > 65 && d <= 70;
}

function agrostaResetAll() {
  state.agrosta = agrostaInitState();
  toast('Agrosta reset');
  renderAgrosta();
}
function agrostaResetCard(id) {
  if (!state.agrosta[id]) return;
  state.agrosta[id] = agrostaBatchBlank();
  toast(`${AGROSTA_BATCHES.find(b => b.id === id)?.title || id} reset`);
  renderAgrosta();
}
/** After loading Excels: same Gesex/Competitor + Cod Nave, next box # → pick pallet → confirm → new measurements. */
function agrostaHasLoadedAny() {
  return AGROSTA_BATCHES.some(b => state.agrosta[b.id]?.loadedOk);
}
function agrostaNextBox() {
  const s = state.agrosta.session;
  if (!s?.boxConfirmed) { toast('Confirm the current box first.', true); return; }
  if (!agrostaHasLoadedAny()) { toast('Load at least one Durofel Excel first.', true); return; }
  const n = parseInt(String(s.boxNumber || '').replace(/[^\d]/g, ''), 10);
  const next = Number.isFinite(n) && n > 0 ? String(n + 1) : '2';
  const kept = {
    sampleType: s.sampleType,
    vesselCode: s.vesselCode,
    container: s.container,
    exportadora: s.exportadora,
    compLabel: s.compLabel,
    compCalibre: s.compCalibre,
    compVariety: s.compVariety,
    compCity: s.compCity,
  };
  state.agrosta = {
    session: {
      ...agrostaSessionBlank(),
      ...kept,
      boxNumber: next,
      boxConfirmed: false,
      palletN: '',
      fruit: null,
      fruits: [],
      fruitConfirmed: false,
      fruitEditing: false,
    },
    random: agrostaBatchBlank(),
    sensitive: agrostaBatchBlank(),
    soft: agrostaBatchBlank(),
  };
  toast(`Box ${next} · same ${kept.sampleType === 'gesex' ? 'Gesex + Cod Nave' : 'Competitor'} — choose pallet, then Confirm box`);
  renderAgrosta();
}

function agrostaGrowerCode(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/\((\d+)\)\s*$/);
  const digits = m ? m[1] : (/^\d+$/.test(s) ? s : '');
  if (digits) return digits.padStart(4, '0');
  return s;
}

function agrostaFruitOptions(p) {
  if (!p) return [];
  const top = (obj) => {
    const e = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
    return e.map(([name, boxes]) => ({ name: U(name), boxes }));
  };
  let sizes = top(p.by?.size);
  let labels = top(p.by?.label);
  let varieties = top(p.by?.variety);
  let growers = top(p.by?.grower);
  if (!sizes.length && (p.sizes || []).length) sizes = (p.sizes || []).map(s => ({ name: U(s), boxes: p.boxes || 0 }));
  if (!sizes.length) sizes = [{ name: U((p.sizes && p.sizes[0]) || '') || '—', boxes: p.boxes || 0 }];
  if (!labels.length) labels = [{ name: U(p.label) || '—', boxes: p.boxes || 0 }];
  if (!varieties.length) varieties = [{ name: U(p.variety) || '—', boxes: p.boxes || 0 }];
  if (!growers.length) growers = [{ name: '', boxes: 0 }];
  const out = [];
  for (const v of varieties) {
    for (const l of labels) {
      for (const s of sizes) {
        const g = growers[0] || { name: '', boxes: 0 };
        out.push({
          variety: v.name === '—' ? '' : v.name,
          label: l.name === '—' ? '' : l.name,
          size: s.name === '—' ? '' : s.name,
          grower: g.name,
          growerCode: agrostaGrowerCode(g.name),
          boxes: Math.min(v.boxes || 0, l.boxes || 0, s.boxes || 0) || s.boxes || p.boxes || 0,
        });
      }
    }
  }
  const seen = new Set();
  return out.filter(f => {
    const k = [f.variety, f.label, f.size, f.growerCode].join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function agrostaShipWarnHTML(warn) {
  if (!warn || !warn.exists) return `<div class="agrosta-shipwarn" data-ag-shipwarn hidden></div>`;
  const ship = warn.shipment ? ` (${esc(warn.shipment)})` : '';
  return `<div class="agrosta-shipwarn" data-ag-shipwarn>
    <b>This shipment number${ship} already has firmness data loaded.</b>
    <span>You can continue and add more readings.</span>
  </div>`;
}

async function agrostaCheckShipment(c) {
  const s = state.agrosta.session;
  if (!c || s.container !== c) return;
  try {
    const ship = agrostaShipment(c);
    if (!ship) return;
    const r = await api(`/api/firmness/shipment?q=${encodeURIComponent(ship)}&transport=${encodeURIComponent(isAir(c) ? 'A' : 'M')}`);
    if (s.container !== c) return;
    if (r && r.exists) {
      s.shipWarn = r;
      toast('This shipment number already has firmness data loaded.');
      const host = $('#agrostaWizard')?.querySelector('[data-ag-shipwarn]');
      if (host) {
        host.hidden = false;
        host.className = 'agrosta-shipwarn';
        host.innerHTML = `<b>This shipment number${r.shipment ? ` (${esc(r.shipment)})` : ''} already has firmness data loaded.</b>
          <span>You can continue and add more readings.</span>`;
      } else {
        renderAgrosta();
      }
    } else {
      s.shipWarn = null;
      const host = $('#agrostaWizard')?.querySelector('[data-ag-shipwarn]');
      if (host) { host.hidden = true; host.innerHTML = ''; }
    }
  } catch { /* lookup must not block the wizard */ }
}

function agrostaFmtFecha(iso) {
  const d = isISO(iso) ? iso : todayISO();
  const [y, m, day] = d.split('-');
  return `${Number(m)}/${Number(day)}/${y}`;
}

function agrostaShipment(c) {
  if (!c) return '';
  const digits = String(c.vesselCode || '').replace(/^[MA]/i, '').trim();
  if (!digits) return '';
  return (isAir(c) ? 'A' : 'M') + digits;
}

function agrostaReadWizardFields() {
  const s = state.agrosta.session;
  const root = $('#agrostaWizard');
  if (!root || !s) return;
  const box = root.querySelector('[data-ag-box]');
  const code = root.querySelector('[data-ag-code]');
  if (box) s.boxNumber = String(box.value || '').trim();
  if (code) s.vesselCode = String(code.value || '').trim();
  const palq = root.querySelector('[data-ag-palq]');
  if (palq) s.palletQ = String(palq.value || '').trim();
  if (s.sampleType === 'competencia') {
    s.exportadora = String(root.querySelector('[data-ag-exporter]')?.value || '').trim();
    s.compLabel = String(root.querySelector('[data-ag-complabel]')?.value || '').trim();
    s.compCalibre = String(root.querySelector('[data-ag-compcalibre]')?.value || '').trim();
    s.compVariety = String(root.querySelector('[data-ag-compvariety]')?.value || '').trim();
    s.compCity = String(root.querySelector('[data-ag-compcity]')?.value || '').trim();
  }
}

function agrostaCanConfirmBox() {
  const s = state.agrosta.session;
  if (!s?.boxNumber || !s.sampleType) return false;
  if (s.sampleType === 'gesex') {
    return !!(s.container && s.palletN && s.fruit && s.fruitConfirmed && !s.fruitEditing);
  }
  if (s.sampleType === 'competencia') {
    return !!(s.exportadora && s.compLabel && s.compCalibre && s.compVariety && s.compCity);
  }
  return false;
}

function agrostaCanLoad(id) {
  const s = state.agrosta.session;
  const st = state.agrosta[id];
  if (!s?.boxConfirmed || !st?.preview?.length || !st.excelBase64) return false;
  if (st.loadedOk) return false;
  return true;
}

function agrostaFruitConfirmBar(s) {
  if (!s.fruit) return '';
  if (s.fruitConfirmed && !s.fruitEditing) {
    return `<div class="agrosta-confirm ok">Fruit accepted · GESEX · ${esc(s.fruit.label || '—')}
      <button type="button" class="btn ghost" data-ag-fruit-edit>Edit</button>
    </div>`;
  }
  if (s.fruitEditing) {
    const f = s.fruit;
    return `<div class="agrosta-edit">
      <div class="agrosta-fields agrosta-fields-2">
        <label>Variety<input type="text" data-ag-edit-variety value="${esc(f.variety || '')}"></label>
        <label>Label<input type="text" data-ag-edit-label value="${esc(f.label || '')}"></label>
        <label>Size<input type="text" data-ag-edit-size value="${esc(f.size || '')}"></label>
        <label>Grower code<input type="text" data-ag-edit-grower value="${esc(f.growerCode || '')}"></label>
      </div>
      <div class="agrosta-confirm-acts">
        <button type="button" class="btn hot" data-ag-fruit-accept>Accept</button>
        <button type="button" class="btn ghost" data-ag-fruit-cancel>Cancel</button>
      </div>
    </div>`;
  }
  return `<div class="agrosta-confirm-acts">
      <button type="button" class="btn hot" data-ag-fruit-accept>Accept</button>
      <button type="button" class="btn ghost" data-ag-fruit-edit>Edit</button>
    </div>`;
}

function agrostaStatusHTML(id, st) {
  const avg = st.preview?.length ? agrostaDurofelAvg(st.preview) : st.lastAvg;
  if (avg == null || avg === '') return '';
  let extra = '';
  if (id === 'random') {
    const cls = agrostaRandomClass(avg);
    extra = cls ? `<div class="agrosta-range ok">Found as <b>${esc(cls)}</b></div>` : '';
  } else if (id === 'soft') {
    const ok = agrostaSoftInRange(avg);
    extra = `<div class="agrosta-range ${ok ? 'ok' : 'bad'}">${ok ? 'Dentro de rango' : 'Fuera de rango'} <small>(Soft &lt;65)</small></div>`;
  } else if (id === 'sensitive') {
    const ok = agrostaSensitiveInRange(avg);
    extra = `<div class="agrosta-range ${ok ? 'ok' : 'bad'}">${ok ? 'Dentro de rango' : 'Fuera de rango'} <small>(Sensitive &gt;65–70)</small></div>`;
  }
  return `<div class="agrosta-avg-big"><span>Durofel avg</span><b>${esc(avg)}</b></div>${extra}`;
}

function agrostaFileDropHTML(b, st) {
  const success = st.loadedOk
    ? `<div class="agrosta-loaded-msg">Data cargada exitosamente</div>`
    : '';
  return `<div class="agrosta-drop${st.fileName ? ' has-file' : ''}${st.loadedOk ? ' loaded' : ''}" data-ag-drop="${esc(b.id)}">
      <div class="agrosta-drop-title">Durofel % Excel</div>
      ${success || `<div class="agrosta-drop-hint">Drag Excel here or choose a file</div>
      <input type="file" accept=".xlsx,.xls,.csv" data-ag-file="${esc(b.id)}" ${st.loadedOk ? 'disabled' : ''}>
      ${st.fileName && !st.loadedOk ? `<small>${esc(st.fileName)} · ${st.preview.length} readings</small>` : ''}`}
    </div>`;
}

function agrostaPalNeedle(q) {
  return String(q || '').trim().toUpperCase().replace(/\s+/g, '');
}
function agrostaPalDigits(v) {
  return String(v || '').replace(/\D/g, '');
}
function agrostaPalMatch(n, q) {
  const Q = agrostaPalNeedle(q);
  if (!Q) return true;
  const N = U(n).replace(/\s+/g, '');
  if (N.includes(Q)) return true;
  const qd = agrostaPalDigits(Q);
  return !!(qd && agrostaPalDigits(n).includes(qd));
}
function agrostaPalLabel(n, q) {
  const raw = String(n ?? '');
  const Q = String(q || '').trim();
  if (!Q) return esc(raw);
  const iu = raw.toUpperCase();
  const qu = Q.toUpperCase();
  const ix = iu.indexOf(qu);
  if (ix >= 0) {
    return esc(raw.slice(0, ix)) + '<mark>' + esc(raw.slice(ix, ix + Q.length)) + '</mark>' + esc(raw.slice(ix + Q.length));
  }
  const qd = agrostaPalDigits(Q);
  if (!qd) return esc(raw);
  const digitAt = [];
  for (let i = 0; i < raw.length; i++) if (/\d/.test(raw[i])) digitAt.push(i);
  const only = digitAt.map(i => raw[i]).join('');
  const di = only.indexOf(qd);
  if (di < 0) return esc(raw);
  const start = digitAt[di];
  const end = digitAt[di + qd.length - 1];
  return esc(raw.slice(0, start)) + '<mark>' + esc(raw.slice(start, end + 1)) + '</mark>' + esc(raw.slice(end + 1));
}
function agrostaFilterPallets(q, opts = {}) {
  const s = state.agrosta.session;
  if (!s) return;
  if (q != null) s.palletQ = String(q);
  const query = s.palletQ || '';
  const root = $('#agrostaWizard');
  if (!root) return;
  const pals = [...root.querySelectorAll('.agrosta-pal')];
  let shown = 0;
  let first = null;
  const visible = [];
  for (const btn of pals) {
    const n = btn.dataset.n || '';
    const hit = agrostaPalMatch(n, query);
    btn.hidden = !hit;
    btn.innerHTML = agrostaPalLabel(n, query);
    if (hit) {
      shown++;
      visible.push(btn);
      if (!first) first = btn;
    }
  }
  const count = root.querySelector('[data-ag-palcount]');
  if (count) {
    const total = pals.length;
    count.textContent = query.trim() ? `${shown} of ${total}` : `${total} pallets`;
  }
  const none = root.querySelector('[data-ag-palnone]');
  if (none) none.hidden = !query.trim() || shown > 0;
  if (shown) (first)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (opts.select && visible.length) {
    const qd = agrostaPalDigits(query);
    const exact = visible.find(btn => agrostaPalDigits(btn.dataset.n) === qd && qd)
      || (visible.length === 1 ? visible[0] : null);
    if (exact) agrostaSelectPallet(exact.dataset.n);
    else first?.focus();
  }
}

function agrostaWizardHTML() {
  const s = state.agrosta.session;
  const typeBlock = `<div class="agrosta-block">
      <span>2 · Sample type</span>
      <div class="agrosta-type">
        <button type="button" class="agrosta-type-btn${s.sampleType === 'gesex' ? ' on' : ''}" data-ag-type="gesex">Gesex box</button>
        <button type="button" class="agrosta-type-btn${s.sampleType === 'competencia' ? ' on' : ''}" data-ag-type="competencia">Competitor box</button>
      </div>
    </div>`;
  const boxField = `<div class="agrosta-fields">
      <label>1 · Box number<input type="text" inputmode="numeric" data-ag-box value="${esc(s.boxNumber)}" placeholder="1"></label>
    </div>`;

  let mid = '';
  if (s.sampleType === 'gesex') {
    const c = s.container;
    const meta = c ? `<div class="agrosta-meta">
        <div><b>${esc(c.containerNo || '—')}</b> · Cod ${esc(agrostaShipment(c))} · ${esc(isAir(c) ? 'Air' : 'Sea')}</div>
        <div>${esc(c.client || '—')} · ${esc(c.salesCity || '—')} · ${esc(c.species || '—')}</div>
        <div>Exporter <b>GESEX</b>${s.fruitConfirmed && s.fruit?.label ? ` · Label <b>${esc(s.fruit.label)}</b>` : ''}</div>
      </div>
      ${agrostaShipWarnHTML(s.shipWarn)}` : '';
    const pals = (c?.palletList || []).slice().sort((a, z) => String(a.n).localeCompare(String(z.n), undefined, { numeric: true }));
    const palBlock = c ? `<div class="agrosta-block">
        <span>4 · Pallets</span>
        ${pals.length ? `<div class="agrosta-pal-find">
          <input type="search" inputmode="numeric" data-ag-palq value="${esc(s.palletQ || '')}" placeholder="Search pallet number…" autocomplete="off" spellcheck="false" aria-label="Search pallet number">
          <small class="agrosta-pal-count" data-ag-palcount></small>
        </div>` : ''}
        <div class="agrosta-pals">${pals.length ? pals.map(p =>
          `<button type="button" class="agrosta-pal${s.palletN === String(p.n) ? ' on' : ''}" data-ag-pal data-n="${esc(p.n)}">${esc(p.n)}</button>`
        ).join('') : '<div class="agrosta-empty">No pallets in Despacho.</div>'}</div>
        <div class="agrosta-empty agrosta-pal-none" data-ag-palnone hidden>No pallet matches that number.</div>
      </div>` : '';
    const fruitBlock = s.palletN ? `<div class="agrosta-block">
        <span>Measured fruit${s.fruits.length === 1 ? ' (only one)' : ''}</span>
        <div class="agrosta-fruits">${s.fruits.map((f, i) => {
          const on = s.fruit && s.fruit._i === i ? ' on' : '';
          return `<button type="button" class="agrosta-fruit${on}" data-ag-fruit data-i="${i}" ${s.fruitConfirmed && !s.fruitEditing ? 'disabled' : ''}>
            <b>${esc(f.variety || '—')}</b> · ${esc(f.label || '—')} · ${esc(f.size || '—')}
            <small>Grower ${esc(f.growerCode || f.grower || '—')} · ${fmtBoxes(f.boxes)} bx</small>
          </button>`;
        }).join('') || '<div class="agrosta-empty">No fruit detail.</div>'}</div>
        ${agrostaFruitConfirmBar(s)}
      </div>` : '';
    mid = `<div class="agrosta-fields">
        <label>3 · Vessel code<input type="text" data-ag-code value="${esc(s.vesselCode)}" placeholder="A0028 / 0028"></label>
        <button type="button" class="btn hot" data-ag-lookup>Search</button>
      </div>${meta}${palBlock}${fruitBlock}`;
  } else if (s.sampleType === 'competencia') {
    mid = `<div class="agrosta-fields agrosta-fields-2">
        <label>3 · Exporter<input type="text" data-ag-exporter value="${esc(s.exportadora)}" placeholder="Zhongxin / …"></label>
        <label>Label<input type="text" data-ag-complabel value="${esc(s.compLabel)}" placeholder="Label"></label>
        <label>Size<input type="text" data-ag-compcalibre value="${esc(s.compCalibre)}" placeholder="2J / 3JD"></label>
        <label>Variety<input type="text" data-ag-compvariety value="${esc(s.compVariety)}" placeholder="Santina"></label>
        <label>City<input type="text" data-ag-compcity value="${esc(s.compCity)}" placeholder="Guangzhou"></label>
      </div>`;
  }

  return `<div class="agrosta-wizard-wrap">
    <div class="agrosta-wizard" id="agrostaWizard">
      <div class="agrosta-card-top">
        <h3>Box setup</h3>
        <button type="button" class="btn ghost" data-ag-reset-all>Reset</button>
      </div>
      <p class="agrosta-wiz-hint">Enter box → sample type → vessel / pallets → confirm. Then attach the three Durofel Excels.</p>
      ${boxField}
      ${typeBlock}
      ${mid}
      <div class="agrosta-actions">
        <button type="button" class="btn hot" data-ag-confirm-box ${agrostaCanConfirmBox() ? '' : 'disabled'}>Confirm box</button>
      </div>
    </div>
  </div>`;
}

function agrostaSessionBanner() {
  const s = state.agrosta.session;
  if (!s.boxConfirmed) return '';
  const who = s.sampleType === 'gesex'
    ? `Box ${esc(s.boxNumber)} · Gesex · ${esc(agrostaShipment(s.container) || s.vesselCode)} · Pallet ${esc(s.palletN)} · ${esc(s.fruit?.variety || '')} / ${esc(s.fruit?.label || '')}`
    : `Box ${esc(s.boxNumber)} · Competitor · ${esc(s.exportadora)} · ${esc(s.compLabel)} · ${esc(s.compVariety)}`;
  const nextBtn = agrostaHasLoadedAny()
    ? `<button type="button" class="btn hot" data-ag-next-box title="Same vessel · next box number · pick pallet again">Next box</button>`
    : '';
  return `<div class="agrosta-session-bar">
    <div>${who}</div>
    <div class="agrosta-session-acts">
      ${nextBtn}
      <button type="button" class="btn ghost" data-ag-reset-all>Reset</button>
    </div>
  </div>`;
}

function agrostaExcelCardHTML(b) {
  const st = state.agrosta[b.id] || agrostaBatchBlank();
  return `<div class="agrosta-card ${esc(b.cls)}" data-ag-card="${esc(b.id)}">
    <div class="agrosta-card-top">
      <h3>${esc(b.title)}</h3>
      <button type="button" class="btn ghost" data-ag-reset="${esc(b.id)}">Reset</button>
    </div>
    ${agrostaFileDropHTML(b, st)}
    ${agrostaStatusHTML(b.id, st)}
    <div class="agrosta-actions">
      <button type="button" class="btn hot" data-ag-load="${esc(b.id)}" ${agrostaCanLoad(b.id) ? '' : 'disabled'}>Load data</button>
    </div>
  </div>`;
}

function renderAgrosta() {
  const body = $('#agrostaBody');
  if (!body) return;
  const s = state.agrosta.session;
  if (!s?.boxConfirmed) {
    body.innerHTML = agrostaWizardHTML() + `<div class="agrosta-foot">
      <button type="button" class="btn hot" id="agrostaDownload">Download Firmness Master Document</button>
      <button type="button" class="btn ghost" id="agrostaHistBtn">Download history</button>
    </div>`;
    agrostaFilterPallets(s.palletQ || '');
    return;
  }
  body.innerHTML = `${agrostaSessionBanner()}
    <div class="agrosta-grid">${AGROSTA_BATCHES.map(b => agrostaExcelCardHTML(b)).join('')}</div>
    <div class="agrosta-foot">
      <button type="button" class="btn hot" id="agrostaDownload">Download Firmness Master Document</button>
      <button type="button" class="btn ghost" id="agrostaHistBtn">Download history</button>
    </div>`;
}

function agrostaSetType(type) {
  const s = state.agrosta.session;
  agrostaReadWizardFields();
  s.sampleType = type;
  s.container = null;
  s.shipWarn = null;
  s.palletN = '';
  s.fruit = null;
  s.fruits = [];
  s.fruitConfirmed = false;
  s.fruitEditing = false;
  s.boxConfirmed = false;
  if (type === 'gesex') {
    s.exportadora = 'GESEX';
    s.compLabel = '';
    s.compCalibre = '';
    s.compVariety = '';
    s.compCity = '';
  } else {
    s.vesselCode = '';
    s.exportadora = s.exportadora === 'GESEX' || s.exportadora === 'Gesex' ? '' : s.exportadora;
  }
  renderAgrosta();
}

function agrostaLookup() {
  const s = state.agrosta.session;
  agrostaReadWizardFields();
  s.palletN = '';
  s.fruit = null;
  s.fruits = [];
  s.fruitConfirmed = false;
  s.fruitEditing = false;
  s.exportadora = 'GESEX';
  if (!s.boxNumber) { toast('Enter the box number.', true); return; }
  if (!s.vesselCode) { toast('Enter the vessel code.', true); return; }
  const c = byVessel(s.vesselCode);
  if (!c) { toast(`No container with code ${s.vesselCode}.`, true); s.container = null; s.shipWarn = null; renderAgrosta(); return; }
  s.container = c;
  s.palletQ = '';
  s.shipWarn = null;
  toast(`${c.containerNo || c.vesselCode} · ${(c.palletList || []).length} pallets`);
  renderAgrosta();
  $('#agrostaWizard')?.querySelector('[data-ag-palq]')?.focus();
  agrostaCheckShipment(c);
}

function agrostaSelectPallet(n) {
  const s = state.agrosta.session;
  if (!s?.container) return;
  s.palletN = String(n);
  const p = (s.container.palletList || []).find(x => String(x.n) === String(n));
  s.fruits = agrostaFruitOptions(p).map((f, i) => ({ ...f, _i: i }));
  s.fruit = s.fruits.length === 1 ? s.fruits[0] : null;
  s.fruitConfirmed = false;
  s.fruitEditing = false;
  renderAgrosta();
  if (s.fruits.length === 1) toast('Only one fruit on this pallet — Accept or Edit.');
}

function agrostaAcceptFruit() {
  const s = state.agrosta.session;
  if (!s?.fruit) { toast('Select the measured fruit first.', true); return; }
  if (s.fruitEditing) {
    const root = $('#agrostaWizard');
    s.fruit = {
      ...s.fruit,
      variety: String(root?.querySelector('[data-ag-edit-variety]')?.value || '').trim(),
      label: String(root?.querySelector('[data-ag-edit-label]')?.value || '').trim(),
      size: String(root?.querySelector('[data-ag-edit-size]')?.value || '').trim(),
      growerCode: String(root?.querySelector('[data-ag-edit-grower]')?.value || '').trim(),
    };
  }
  s.fruitConfirmed = true;
  s.fruitEditing = false;
  s.exportadora = 'GESEX';
  toast('Fruit accepted');
  renderAgrosta();
}

function agrostaEditFruit() {
  const s = state.agrosta.session;
  if (!s?.fruit) { toast('Select the measured fruit first.', true); return; }
  s.fruitEditing = true;
  s.fruitConfirmed = false;
  renderAgrosta();
}

function agrostaCancelFruitEdit() {
  const s = state.agrosta.session;
  if (!s) return;
  s.fruitEditing = false;
  renderAgrosta();
}

function agrostaConfirmBox() {
  agrostaReadWizardFields();
  if (!agrostaCanConfirmBox()) {
    toast('Complete box number, sample type, vessel/pallets (or competitor fields) and accept fruit.', true);
    return;
  }
  state.agrosta.session.boxConfirmed = true;
  toast('Box confirmed — attach Random, Sensitive and Soft Excels');
  renderAgrosta();
}

async function agrostaOnFile(id, file) {
  const s = state.agrosta.session;
  const st = state.agrosta[id];
  const batch = AGROSTA_BATCHES.find(b => b.id === id)?.batch || '';
  if (!file || !st) return;
  if (!s?.boxConfirmed) { toast('Confirm the box first.', true); return; }
  if (st.loadedOk) { toast('Already loaded. Press Reset on this panel to replace.', true); return; }
  if (!/\.(xlsx|xls|csv)$/i.test(file.name || '')) {
    toast('Use an .xlsx / .xls / .csv file.', true);
    return;
  }
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let b64 = '';
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      b64 += String.fromCharCode(...buf.subarray(i, i + chunk));
    }
    st.excelBase64 = btoa(b64);
    st.fileName = file.name;
    st.loadedOk = false;
    const r = await fetch('/api/firmness/parse?batch=' + encodeURIComponent(batch), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Batch': batch },
      body: buf,
    }).then(async res => {
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || res.statusText);
      return j;
    });
    st.preview = r.preview || [];
    st.lastAvg = agrostaDurofelAvg(st.preview);
    renderAgrosta();
  } catch (e) {
    st.preview = [];
    st.excelBase64 = '';
    st.lastAvg = null;
    toast(e.message || 'Could not read the Excel.', true);
    renderAgrosta();
  }
}

async function agrostaLoad(id) {
  const s = state.agrosta.session;
  const st = state.agrosta[id];
  const def = AGROSTA_BATCHES.find(b => b.id === id);
  if (!agrostaCanLoad(id)) {
    toast(st?.loadedOk ? 'Already loaded. Reset this panel to load again.' : 'Attach a Durofel Excel first.', true);
    return;
  }
  const avg = agrostaDurofelAvg(st.preview);
  if (avg != null) st.lastAvg = avg;
  const body = s.sampleType === 'competencia'
    ? {
      batch: def.batch,
      boxNumber: s.boxNumber,
      shipmentNumber: '',
      ciudad: s.compCity,
      growerCode: '',
      calibre: s.compCalibre,
      label: s.compLabel,
      variedad: s.compVariety,
      exportadora: String(s.exportadora || '').toUpperCase(),
      fecha: agrostaFmtFecha(todayISO()),
      excelBase64: st.excelBase64,
    }
    : {
      batch: def.batch,
      boxNumber: s.boxNumber,
      shipmentNumber: agrostaShipment(s.container),
      vesselCode: s.container.vesselCode,
      transport: isAir(s.container) ? 'A' : 'M',
      ciudad: s.container.salesCity || '',
      growerCode: agrostaGrowerCode(s.fruit.growerCode || s.fruit.grower),
      calibre: s.fruit.size || '',
      label: s.fruit.label || '',
      variedad: s.fruit.variety || '',
      exportadora: 'GESEX',
      fecha: agrostaFmtFecha(todayISO()),
      excelBase64: st.excelBase64,
    };
  try {
    const r = await api('/api/firmness/append', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const oor = r.outOfRangeInBatch || 0;
    st.loadedOk = true;
    toast(`Loaded +${r.added}${oor ? ` · ${oor} out of range (red)` : ''}`);
    renderAgrosta();
  } catch (e) {
    toast(e.message || 'Could not load data.', true);
  }
}

async function agrostaDownload() {
  try {
    const res = await fetch('/api/firmness/download');
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || res.statusText);
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'Firmeza Documento Madre.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    const oor = res.headers.get('X-Firmness-OOR');
    toast(oor && Number(oor) > 0
      ? `Downloaded · ${oor} rows in red (out of range)`
      : 'Downloaded Firmness Master Document');
  } catch (e) {
    toast(e.message || 'Download failed.', true);
  }
}

async function agrostaShowHistory() {
  const dlg = $('#agrostaHistDlg');
  const list = $('#agrostaHistList');
  if (!dlg || !list) return;
  list.innerHTML = '<div class="agrosta-empty">Loading…</div>';
  dlg.hidden = false;
  try {
    const r = await api('/api/firmness/history');
    const items = r.items || [];
    if (!items.length) {
      list.innerHTML = '<div class="agrosta-empty">No versions yet. History is created on load or download.</div>';
      return;
    }
    list.innerHTML = items.map(it => {
      const when = it.at ? new Date(it.at).toLocaleString() : it.id;
      return `<div class="agrosta-hist-row">
        <span>${esc(when)}<small>${esc(it.reason || '')} · ${esc(it.rows || 0)} rows</small></span>
        <button type="button" class="btn ghost" data-ag-hist-dl="${esc(it.id)}">Download</button>
      </div>`;
    }).join('');
  } catch (e) {
    list.innerHTML = `<div class="agrosta-empty">${esc(e.message || 'Error')}</div>`;
  }
}

async function agrostaDownloadHistory(id) {
  try {
    const res = await fetch('/api/firmness/history/' + encodeURIComponent(id));
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || res.statusText);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = m ? m[1] : 'Firmeza Documento Madre.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Previous version downloaded');
  } catch (e) {
    toast(e.message || 'Could not download history.', true);
  }
}

document.addEventListener('click', e => {
  const typ = e.target.closest('[data-ag-type]');
  if (typ) { agrostaSetType(typ.dataset.agType || typ.getAttribute('data-ag-type')); return; }
  if (e.target.closest('[data-ag-lookup]')) { agrostaLookup(); return; }
  const pal = e.target.closest('[data-ag-pal]');
  if (pal) { agrostaSelectPallet(pal.dataset.n); return; }
  const fruit = e.target.closest('[data-ag-fruit]');
  if (fruit && !fruit.disabled) {
    const s = state.agrosta.session;
    const i = Number(fruit.dataset.i);
    s.fruit = s.fruits[i] || null;
    s.fruitConfirmed = false;
    s.fruitEditing = false;
    renderAgrosta();
    return;
  }
  if (e.target.closest('[data-ag-fruit-accept]')) { agrostaAcceptFruit(); return; }
  if (e.target.closest('[data-ag-fruit-edit]')) { agrostaEditFruit(); return; }
  if (e.target.closest('[data-ag-fruit-cancel]')) { agrostaCancelFruitEdit(); return; }
  if (e.target.closest('[data-ag-confirm-box]')) { agrostaConfirmBox(); return; }
  if (e.target.closest('[data-ag-next-box]')) { agrostaNextBox(); return; }
  if (e.target.closest('[data-ag-reset-all]')) { agrostaResetAll(); return; }
  const reset = e.target.closest('[data-ag-reset]');
  if (reset) { agrostaResetCard(reset.dataset.agReset); return; }
  const load = e.target.closest('[data-ag-load]');
  if (load) { agrostaLoad(load.dataset.agLoad); return; }
  if (e.target.id === 'agrostaDownload') { agrostaDownload(); return; }
  if (e.target.id === 'agrostaHistBtn') { agrostaShowHistory(); return; }
  if (e.target.id === 'agrostaHistClose') { const d = $('#agrostaHistDlg'); if (d) d.hidden = true; return; }
  const hist = e.target.closest('[data-ag-hist-dl]');
  if (hist) { agrostaDownloadHistory(hist.dataset.agHistDl); return; }
});
document.addEventListener('change', e => {
  const f = e.target.closest('[data-ag-file]');
  if (f && e.target.files?.[0]) agrostaOnFile(f.dataset.agFile, e.target.files[0]);
});
document.addEventListener('dragenter', e => {
  const drop = e.target.closest('[data-ag-drop]');
  if (!drop) return;
  e.preventDefault();
  drop.classList.add('drag');
}, true);
document.addEventListener('dragover', e => {
  const drop = e.target.closest('[data-ag-drop]');
  if (!drop) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  drop.classList.add('drag');
}, true);
document.addEventListener('dragleave', e => {
  const drop = e.target.closest('[data-ag-drop]');
  if (!drop) return;
  if (!drop.contains(e.relatedTarget)) drop.classList.remove('drag');
}, true);
document.addEventListener('drop', e => {
  const drop = e.target.closest('[data-ag-drop]');
  if (!drop) return;
  e.preventDefault();
  drop.classList.remove('drag');
  const file = e.dataTransfer?.files?.[0];
  if (file) agrostaOnFile(drop.dataset.agDrop, file);
}, true);
document.addEventListener('input', e => {
  if (!e.target.closest('#agrostaWizard')) return;
  agrostaReadWizardFields();
  const btn = document.querySelector('[data-ag-confirm-box]');
  if (btn) btn.disabled = !agrostaCanConfirmBox();
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const box = e.target.closest('[data-ag-code]');
  if (!box) return;
  e.preventDefault();
  agrostaLookup();
});


// current week number at the top, in Chinese (ISO week)
// Kuai Tracking version: +1 with every change (shown in Settings)
const APP_VERSION = 'V318';

// V249 · Keep panel / window scroll when UI re-renders after a click
renderContainers = kuaiWrapRender(renderContainers);
renderDaily = kuaiWrapRender(renderDaily);
renderTotal = kuaiWrapRender(renderTotal);
renderRail = kuaiWrapRender(renderRail);
renderRailVessels = kuaiWrapRender(renderRailVessels);
renderProgram = kuaiWrapRender(renderProgram);
renderVolumes = kuaiWrapRender(renderVolumes);
renderAdj = kuaiWrapRender(renderAdj);
renderComparativa = kuaiWrapRender(renderComparativa);
renderBenchmarking = kuaiWrapRender(renderBenchmarking);
renderAgrosta = kuaiWrapRender(renderAgrosta);
renderPallets = kuaiWrapRender(renderPallets);
renderMarketPrices = kuaiWrapRender(renderMarketPrices);
document.addEventListener('click', kuaiArmScrollGuard, true);
document.addEventListener('change', kuaiArmScrollGuard, true);

// ---------- Settings: delete one container (password) or all data ----------
const shipSig = x => {
  const k = String(x.vesselCode || '').toUpperCase().replace(/^[MA](?=\d)/, '').replace(/^0+(?=\d)/, '');
  return k ? (/^A/i.test(x.transport || '') ? 'A' : 'M') + k : '';
};
function askDeleteContainer(key) {
  const c = state.containers.find(x => x.key === key);
  if (!c) return;
  const sig = shipSig(c);
  const others = sig && state.containers.some(x => x.key !== c.key && shipSig(x) === sig);
  const dailyN = sig && !others ? state.daily.filter(d => shipSig(d) === sig).length : 0;
  const who = [c.containerNo || (isAir(c) ? 'Air cargo' : 'Container'), c.vesselCode, c.client].filter(Boolean).join(' · ');
  $('#delBody').innerHTML = `This removes <b>${esc(who)}</b> and everything stored on it: boxes, prices, comments, survey, claim and pallets.`
    + (dailyN ? `<br>Its <b>${dailyN}</b> Daily Sales row${dailyN === 1 ? '' : 's'} will be deleted too, because no other container uses this vessel.` : others ? `<br>Daily Sales of this vessel stay, because other containers still use it.` : '')
    + `<br>It will look as if this container was never loaded. This cannot be undone.`;
  const err = $('#delErr'); err.hidden = true; err.textContent = '';
  const pw = $('#delPw'); pw.value = '';
  $('#delDlg').hidden = false;
  $('#delForm').dataset.key = c.key;
  pw.focus();
}
$('#delRegSwitch')?.addEventListener('click', e => {
  e.stopPropagation();
  state.delReg = !state.delReg;
  const sw = $('#delRegSwitch');
  sw.setAttribute('aria-checked', String(state.delReg));
  sw.querySelector('.lbl').textContent = state.delReg ? 'ON' : 'OFF';
  renderContainers();
});
$('#delCancel')?.addEventListener('click', () => { $('#delDlg').hidden = true; });
$('#delForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const key = e.currentTarget.dataset.key;
  const password = $('#delPw').value;
  const err = $('#delErr');
  if (!password) { err.hidden = false; err.textContent = 'Type the password to confirm.'; return; }
  try {
    const r = await api('/api/container/' + encodeURIComponent(key), { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    $('#delDlg').hidden = true;
    state.open.delete(key);
    await load();
    const extra = r.daily ? ` ${r.daily} Daily Sales row${r.daily === 1 ? '' : 's'} removed.` : '';
    toast(`Container ${r.containerNo || r.vesselCode || key} deleted.${extra}`);
  } catch (ex) {
    err.hidden = false;
    err.textContent = ex.message || 'Could not delete.';
  }
});
document.addEventListener('click', async e => {
  if (e.target.id === 'clearBtn') {
    if (!state.edit) { toast('Turn on Edit mode in Settings to delete data.'); return; }
    const nc = (state.containers || []).length, nd = (state.daily || []).length;
    if (!nc && !nd) { toast('There is no data to delete.'); return; }
    $('#clearBody').innerHTML = `This deletes <b>${nc}</b> containers and <b>${nd}</b> Daily Sales rows, on this PC and on the phone.<br>A backup is saved first in <b>Saves\\Backups</b>, named with the date of the last update.`;
    $('#clearDlg').hidden = false;
  } else if (e.target.id === 'clearCancel') {
    $('#clearDlg').hidden = true;
  } else if (e.target.id === 'clearOk') {
    $('#clearDlg').hidden = true;
    try {
      const r = await api('/api/clear-all', { method: 'POST' });
      await load();
      toast(`Deleted ${r.containers} containers and ${r.daily} Daily Sales rows. Backup saved in ${r.backup}.`);
    } catch (err) { toast('Could not delete: ' + err.message, true); }
  }
});
(() => { const el = $('#appVersion'); if (el) el.textContent = APP_VERSION; })();
// Colors (Settings): saved on this device; status colors never change
(() => {
  const sel = $('#themeSel'); if (!sel) return;
  let t = 'hud'; try { t = localStorage.getItem('kt-theme') || 'hud'; } catch (e) {}
  const apply = v => { if (v === 'hud') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v; };
  sel.value = [...sel.options].some(o => o.value === t) ? t : 'hud'; apply(sel.value);
  sel.addEventListener('change', () => { apply(sel.value); try { localStorage.setItem('kt-theme', sel.value); } catch (e) {} });
})();
// V162 · Row highlight color (Tracking hover / pin) — 10 options in Settings
(() => {
  const box = $('#hoverPicks'); if (!box) return;
  const OPTS = [
    { id: 'violet', t: 'Violet', rgb: '181,123,255' },
    { id: 'amber', t: 'Amber', rgb: '240,193,75' },
    { id: 'coral', t: 'Coral', rgb: '255,120,100' },
    { id: 'magenta', t: 'Magenta', rgb: '232,80,180' },
    { id: 'sky', t: 'Sky', rgb: '120,190,255' },
    { id: 'lime', t: 'Lime', rgb: '180,230,60' },
    { id: 'orange', t: 'Orange', rgb: '255,150,50' },
    { id: 'silver', t: 'Silver', rgb: '210,220,230' },
    { id: 'indigo', t: 'Indigo', rgb: '120,110,255' },
    { id: 'rose', t: 'Rose', rgb: '255,130,160' },
  ];
  let cur = 'violet';
  try { cur = localStorage.getItem('kt-hover') || 'violet'; } catch (e) {}
  if (!OPTS.some(o => o.id === cur)) cur = 'violet';
  const apply = id => {
    document.documentElement.dataset.hover = id;
    box.querySelectorAll('.hover-pick').forEach(b => b.classList.toggle('on', b.dataset.hover === id));
  };
  box.innerHTML = OPTS.map(o =>
    `<button type="button" class="hover-pick ${o.id === cur ? 'on' : ''}" data-hover="${o.id}" role="option" aria-selected="${o.id === cur}" title="${esc(o.t)}">
      <span class="hover-swatch" style="background:rgba(${o.rgb},0.85)"></span><span>${esc(o.t)}</span>
    </button>`
  ).join('');
  apply(cur);
  box.addEventListener('click', e => {
    const btn = e.target.closest('[data-hover]'); if (!btn) return;
    const id = btn.dataset.hover;
    apply(id);
    try { localStorage.setItem('kt-hover', id); } catch (err) {}
  });
})();
// today's date, bottom right; refreshed every minute so it changes at midnight
(() => { const el = $('#todayBadge'); if (!el) return; const show = () => { el.textContent = `${new Date().toLocaleDateString('en-GB', { weekday: 'long' })} ${fmt(todayISO())}`; }; show(); setInterval(show, 60000); })();
(() => {
  if (TRACY) return; // Tracy portal shows "Week N" via showTracyWeek()
  const el = $('#weekNo'); if (!el) return;
  const show = () => { el.textContent = `第${isoWeek(todayISO()).w}周`; };
  show(); setInterval(show, 3600000);
})();

// ---------- Pallet Finder ----------
/** Names only from a { name: boxes } map (no box counts — those go on the grower title). */
const pfDimNames = (map, sortSize = false) => {
  const e = Object.entries(map || {}).filter(([, n]) => n > 0);
  if (!e.length) return '';
  e.sort((a, b) => sortSize ? bySize(a[0], b[0]) : b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  return e.map(([name]) => esc(name)).join(' · ');
};
/** One column of Size / Variety / Label / Packing lines (no box counts). */
const pfGrowerDims = g => {
  const lines = [
    pfDimNames(g?.size, true) && `Size: ${pfDimNames(g.size, true)}`,
    pfDimNames(g?.variety) && `Variety: ${pfDimNames(g.variety)}`,
    pfDimNames(g?.label) && `Label: ${pfDimNames(g.label)}`,
    pfDimNames(g?.packType) && `Packing: ${pfDimNames(g.packType)}`,
    pfDimNames(g?.plant) && `Packing Name: ${pfDimNames(g.plant)}`,
  ].filter(Boolean);
  return lines.length ? `<div class="pf-dims">${lines.map(t => `<div>${t}</div>`).join('')}</div>` : '';
};
/** Grower block for Pallet Finder: title with "N boxes"; sub-items in a column without repeating boxes. */
function pfGrowerHTML(p) {
  const byG = p.byGrower && typeof p.byGrower === 'object' ? p.byGrower : null;
  const fromBy = Object.entries((p.by || {}).grower || {}).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  if (byG && Object.keys(byG).length) {
    const rows = Object.entries(byG).sort((a, b) => (b[1].boxes || 0) - (a[1].boxes || 0) || String(a[0]).localeCompare(String(b[0])));
    const detail = rows.map(([name, g]) =>
      `<div class="pf-grower"><div class="pf-grower-h"><b>${esc(name)}</b> · ${fmtBoxes(g.boxes || 0)} boxes</div>${pfGrowerDims(g)}</div>`
    ).join('');
    if (rows.length === 1) return `<span>Grower</span><b class="pf-growers">${detail}</b>`;
    return `<span>Growers</span><b class="pf-growers">${rows.length} growers · ${fmtBoxes(p.boxes || 0)} boxes${detail}</b>`;
  }
  if (!fromBy.length) return `<span>Grower</span><b class="pf-no">No grower in Despacho</b>`;
  if (fromBy.length === 1) {
    return `<span>Grower</span><b>${esc(fromBy[0][0])} · ${fmtBoxes(fromBy[0][1])} boxes</b>`;
  }
  // Multi growers without byGrower yet: list growers + shared pallet mix (column, no box counts on dims)
  const mix = pfGrowerDims({
    size: (p.by || {}).size,
    variety: (p.by || {}).variety,
    label: (p.by || {}).label,
    packType: (p.by || {}).packType,
    plant: (p.by || {}).plant,
  });
  const list = fromBy.map(([name, n]) =>
    `<div class="pf-grower"><div class="pf-grower-h"><b>${esc(name)}</b> · ${fmtBoxes(n)} boxes</div></div>`
  ).join('');
  return `<span>Growers</span><b class="pf-growers">${fromBy.length} growers · ${fmtBoxes(p.boxes || 0)} boxes${list}${mix ? `<small class="pf-mix">Pallet mix (not split by grower yet)</small>${mix}` : ''}</b>`;
}
function pfPackingName(c, p) {
  const fromPal = Object.entries(p.by?.plant || {}).filter(([v, n]) => String(v || '').trim() && (Number(n) || 0) > 0)
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(e => e[0]);
  if (fromPal.length) return fromPal.join(' · ');
  if (String(p.plant || '').trim()) return String(p.plant).trim();
  const fromC = Object.entries(c.breakdown?.plant || {}).filter(([v, n]) => String(v || '').trim() && (Number(n) || 0) > 0)
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(e => e[0]);
  return fromC.join(' · ');
}
function renderPallets() {
  const q = U($('#pfInput').value).replace(/\s+/g, '');
  const out = $('#pfResults');
  if (q.length < 2) { out.innerHTML = '<div class="dnote">Type at least 2 digits of the pallet number.</div>'; return; }
  const hits = [];
  for (const c of state.containers) for (const p of c.palletList || []) if (U(p.n).includes(q)) hits.push({ c, p });
  out.innerHTML = !hits.length ? '<div class="dnote">No pallet matches.</div>' : `<div class="dnote">${hits.length} pallet${hits.length === 1 ? '' : 's'}${hits.length > 60 ? ' · showing 60, type more digits' : ''}</div>` +
    hits.slice(0, 60).map(({ c, p }) => {
      const plant = pfPackingName(c, p);
      return `<div class="pf-card">
      <div class="pf-n">Pallet <b>${esc(p.n).replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), m => '<mark>' + m + '</mark>')}</b></div>
      <div class="pf-grid">
        <span>Cod Nave</span><b>${esc(c.vesselCode)} · ${esc(c.vesselName || '')}</b>
        <span>Client</span><b>${esc(c.client || '—')}</b>
        <span>Container</span><b>${esc(c.containerNo || (isAir(c) ? 'Air' : '—'))}</b>
        <span>Fruit</span><b>${esc([p.species, p.variety, (p.sizes || []).join(' / ')].filter(Boolean).join(' · '))} · ${fmtBoxes(p.boxes)} boxes</b>
        <span>Label</span><b>${esc(p.label || '—')}</b>
        <span>Packing Name</span><b class="${plant ? '' : 'pf-no'}">${esc(plant || '—')}</b>
        ${pfGrowerHTML(p)}
        <span>ATA</span><b class="${isISO(c.ata) ? '' : 'pf-no'}">${isISO(c.ata) ? fmt(c.ata) : 'No ATA yet'}</b>
        <span>Sales Start</span><b class="${isISO(c.salesStart) ? '' : 'pf-no'}">${isISO(c.salesStart) ? fmt(c.salesStart) : 'Sales not started'}</b>
      </div></div>`;
    }).join('');
}
document.addEventListener('input', e => {
  if (e.target.id === 'pfInput') renderPallets();
  if (e.target.matches?.('[data-ag-palq]')) agrostaFilterPallets(e.target.value);
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const palq = e.target.closest?.('[data-ag-palq]');
  if (!palq) return;
  e.preventDefault();
  agrostaFilterPallets(palq.value, { select: true });
});

// ---------- Notes (saved on this phone) ----------
(() => {
  const t = $('#notesText'); if (!t) return;
  try { t.value = localStorage.getItem('kt-notes') || ''; } catch { }
  t.addEventListener('input', () => { try { localStorage.setItem('kt-notes', t.value); } catch { } });
})();

// ---------- long press: on a cell copies its text; on the notes pastes it ----------
state.clipText = '';
(() => {
  let timer = null, startXY = null;
  const cancel = () => { clearTimeout(timer); timer = null; };
  document.addEventListener('touchstart', e => {
    if (!document.body.classList.contains('phone')) return;
    // Tracking cells use the 0.9s long-press copy (V212); keep short press for other grids + notes paste
    if (e.target.closest('#ctable td[data-k]')) return;
    const td = e.target.closest('.grid td, .pf-grid b'), notes = e.target.closest('#notesText');
    if (!td && !notes) return;
    const t = e.touches[0]; startXY = [t.clientX, t.clientY];
    timer = setTimeout(() => {
      timer = null;
      if (td) {
        const txt = td.innerText.trim(); if (!txt) return;
        state.clipText = txt;
        try { navigator.clipboard?.writeText(txt).catch(() => { }); } catch { }
        td.classList.add('copied'); setTimeout(() => td.classList.remove('copied'), 700);
        toast(`Copied: ${txt.length > 40 ? txt.slice(0, 40) + '…' : txt}`);
      } else if (state.clipText) {
        const s = notes.selectionStart ?? notes.value.length, en = notes.selectionEnd ?? s;
        notes.value = notes.value.slice(0, s) + state.clipText + notes.value.slice(en);
        notes.selectionStart = notes.selectionEnd = s + state.clipText.length;
        try { localStorage.setItem('kt-notes', notes.value); } catch { }
        toast('Pasted.');
      }
    }, 550);
  }, { passive: true });
  document.addEventListener('touchmove', e => { if (timer && startXY) { const t = e.touches[0]; if (Math.abs(t.clientX - startXY[0]) > 10 || Math.abs(t.clientY - startXY[1]) > 10) cancel(); } }, { passive: true });
  document.addEventListener('touchend', cancel); document.addEventListener('touchcancel', cancel);
})();

// ---------- phone: the app itself does not zoom; the tables zoom with two fingers ----------
function phoneMode() {
  if (document.body.classList.contains('phone')) return;      // load() runs again every few minutes
  document.body.classList.add('phone');
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no');
  $('#q').placeholder = 'Search…';
  // week next to the VIEW ONLY badge
  const wk = $('#weekNo'), vb = $('#viewBadge'); if (wk && vb) vb.after(wk);
  startTicker();
  ['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));   // iPhone page zoom
  let pinch = null;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  document.addEventListener('touchstart', e => {
    const sc = e.target.closest('.scroller'); if (!sc || e.touches.length !== 2) return;
    const tb = sc.querySelector('table'); pinch = { tb, d: dist(e.touches), z: parseFloat(tb.style.zoom) || 1 };
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (e.touches.length === 2) e.preventDefault();          // never zoom the page
    if (!pinch || e.touches.length !== 2) return;
    pinch.tb.style.zoom = Math.min(2.5, Math.max(0.5, pinch.z * dist(e.touches) / pinch.d)).toFixed(2);
  }, { passive: false });
  document.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });
}

// ---------- phone: weather ticker at the bottom ----------
// retro pixel icons (9x9), in the app colours; rain drops fall
const PIX = {
  sun: ['....Y....', '.Y..Y..Y.', '..YYYYY..', '..YYYYY..', 'YYYYYYYYY', '..YYYYY..', '..YYYYY..', '.Y..Y..Y.', '....Y....'],
  part: ['..Y.Y....', '...YYY...', '..YYYYWW.', '..YYWWWWW', '...WWWWWW', '..WWWWWWW', '..SSSSSS.', '.........', '.........'],
  cloud: ['.........', '...WWW...', '..WWWWW..', '.WWWWWWW.', 'WWWWWWWWW', 'WWWWWWWWW', '.SSSSSSS.', '.........', '.........'],
  rain: ['...WWW...', '..WWWWW..', '.WWWWWWW.', 'WWWWWWWWW', '.SSSSSSS.', '.B..B..B.', 'B..B..B..', '.B..B..B.', '.........'],
  fog: ['.........', 'GGGGGGG..', '.........', '..GGGGGGG', '.........', 'GGGGGGG..', '.........', '..GGGGGGG', '.........'],
  snow: ['...WWW...', '..WWWWW..', '.WWWWWWW.', 'WWWWWWWWW', '.SSSSSSS.', '.F..F..F.', '..F..F..F', '.F..F..F.', '.........'],
  storm: ['...WWW...', '..WWWWW..', '.WWWWWWW.', 'WWWWWWWWW', '.SSSASSS.', '....AA...', '...AA....', '....A....', '.........'],
};
const PIXC = { Y: '#ffd23f', W: '#cfe8e4', S: '#5fa79c', B: '#5fa8ff', G: '#8aa7a3', F: '#ffffff', A: '#ff6b57' };
const pixIcon = k => `<svg class="px px-${k}" viewBox="0 0 9 9" width="18" height="18" shape-rendering="crispEdges" aria-hidden="true">${PIX[k].flatMap((row, y) => [...row].map((ch, x) => ch === '.' ? '' : `<rect class="${ch === 'B' ? 'drop' : ''}" x="${x}" y="${y}" width="1" height="1" fill="${PIXC[ch]}"/>`)).join('')}</svg>`;
const WX = c => c === 0 ? [pixIcon('sun'), 'CLEAR'] : c <= 2 ? [pixIcon('part'), 'PARTLY CLOUDY'] : c === 3 ? [pixIcon('cloud'), 'CLOUDY'] : c <= 48 ? [pixIcon('fog'), 'FOG']
  : c <= 67 || (c >= 80 && c <= 82) ? [pixIcon('rain'), 'RAIN'] : c <= 77 || c === 85 || c === 86 ? [pixIcon('snow'), 'SNOW'] : c >= 95 ? [pixIcon('storm'), 'STORM'] : [pixIcon('cloud'), 'CLOUDY'];
const WX_CITIES = [['SANTIAGO', -33.45, -70.67], ['CONCEPCION', -36.83, -73.05], ['GUANGZHOU', 23.13, 113.26], ['SHANGHAI', 31.23, 121.47], ['WUHAN', 30.59, 114.31], ['BEIJING', 39.90, 116.41], ['SHENYANG', 41.80, 123.43]];
async function freshWeather() {
  // the data from the PC is used first; if it is old, ask Open-Meteo directly
  const old = (at, h = 12) => !at || Date.now() - new Date(at) > h * 3600000;   // twice a day
  if (!state.weather?.cities?.length || state.weather.cities.length < WX_CITIES.length || old(state.weather.at)) try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${WX_CITIES.map(c => c[1]).join(',')}&longitude=${WX_CITIES.map(c => c[2]).join(',')}&current=temperature_2m,weather_code`;
    const j = await (await fetch(u)).json();
    state.weather = { ...(state.weather || {}), at: new Date().toISOString(), cities: WX_CITIES.map((c, i) => ({ name: c[0], temp: j[i]?.current?.temperature_2m, code: j[i]?.current?.weather_code })) };
  } catch { }
  try {
    if (!state.weather?.fx || Date.now() - new Date(state.weather.fx.at) > 12 * 3600000) {
      const f = await (await fetch('https://open.er-api.com/v6/latest/USD')).json();
      if (f.result === 'success') state.weather = { ...(state.weather || { cities: [] }), fx: { cny: f.rates.CNY, clp: f.rates.CLP, at: new Date().toISOString() } };
    }
  } catch { }
  return state.weather;
}
async function renderTicker() {
  const el = $('#ticker .tk-move'); if (!el) return;
  const w = await freshWeather();
  const txt = w?.cities?.length ? w.cities.map(c => { const [ico, t] = WX(c.code); return `<span class="tk-i"><b>${c.name}</b>${ico}<em>${c.temp != null ? Math.round(c.temp) + '°C' : '--'}</em><small>${t}</small></span>`; }).join('<span class="tk-sep">◆</span>')
    : '<span class="tk-i"><small>WEATHER NOT AVAILABLE RIGHT NOW</small></span>';
  const fx = w?.fx ? `<span class="tk-sep">◆</span><span class="tk-i"><b>FX</b><small>USD/RMB</small><em>${(+w.fx.cny).toFixed(4)}</em></span><span class="tk-sep">◆</span><span class="tk-i"><b>FX</b><small>USD/CLP</small><em>${(+w.fx.clp).toFixed(2)}</em></span>` : '';
  el.innerHTML = txt + fx + '<span class="tk-sep">◆</span>' + txt + fx + '<span class="tk-sep">◆</span>';
  // the open ribbon: everything at once
  $('#ticker .tk-full').innerHTML = `<div class="tk-grid">${(w?.cities || []).map(c => { const [ico, t] = WX(c.code); return `<div class="tk-row">${ico.replace('width="18" height="18"', 'width="30" height="30"')}<b>${c.name}</b><em>${c.temp != null ? Math.round(c.temp) + '°C' : '--'}</em><small>${t}</small></div>`; }).join('') || '<div class="tk-row"><small>WEATHER NOT AVAILABLE RIGHT NOW</small></div>'}</div>
    ${w?.fx ? `<div class="tk-fx"><div class="tk-row"><b>FX</b><small>USD/RMB</small><em>${(+w.fx.cny).toFixed(4)}</em></div><div class="tk-row"><b>FX</b><small>USD/CLP</small><em>${(+w.fx.clp).toFixed(2)}</em></div></div>` : ''}
    <div class="tk-at">Updated ${w?.at ? new Date(w.at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '--'}</div>`;     // twice, so the ribbon loops without a gap
}
function startTicker() {
  if ($('#ticker')) return;
  const t = document.createElement('div'); t.id = 'ticker'; t.className = 'ticker'; t.innerHTML = '<div class="tk-bar"><div class="tk-tag">▶ WX</div><div class="tk-win"><div class="tk-move"></div></div></div><button class="tk-close" type="button" aria-label="Close">▼</button><div class="tk-full"></div>';
  // tap the ribbon: it opens to half the screen; the arrow closes it
  t.addEventListener('click', e => { if (e.target.closest('.tk-close')) t.classList.remove('open'); else if (!t.classList.contains('open')) t.classList.add('open'); });
  document.body.appendChild(t);
  renderTicker(); setInterval(renderTicker, 12 * 3600000);
}

// phone: the whole Cherry Program table fits the screen (portrait and landscape), no sideways scroll
function fitProgram() {
  const t = document.querySelector('#progBody table.pg'), wrap = document.querySelector('#progBody .pg-wrap');
  if (!t || !wrap) return;
  t.style.zoom = 1;
  if (!document.body.classList.contains('phone')) return;
  // fit the width (all weeks up to Program); more rows scroll down
  const z = Math.min(1, (wrap.clientWidth - 2) / t.scrollWidth);
  t.style.zoom = z.toFixed(3);
}
addEventListener('resize', () => { if (!document.querySelector('#progPanel')?.hidden) fitProgram(); });
addEventListener('orientationchange', () => setTimeout(() => { if (!document.querySelector('#progPanel')?.hidden) fitProgram(); }, 300));
