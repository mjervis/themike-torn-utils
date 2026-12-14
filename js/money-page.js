import {
  GROUPS, GROUP, REAL_MONEY_ITEMS, defaultGroup, moneyEntries, periodRange, summarise, withoutItems, buckets, autoBucket,
} from './money.js';
import { syncLogs, savedLogs, backfillOlder, historyCoverage } from './sync.js';
import { DEFAULTS as ENERGY, weekWindow } from './energy.js';
import { summaryText, copyFrom, chatMoney, chatSigned } from './share.js';

const PERIOD_LABELS = {
  today: 'Today', yesterday: 'Yesterday', 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days',
  thisMonth: 'This month', lastMonth: 'Last month', all: 'All time', custom: 'Custom', week: 'Week',
};
const DAY = 86400;
// Sources listed under a group when it's expanded.
const SOURCES_SHOWN = 15;

/**
 * The Money page: everything that moved cash in a period, as income and outgoings by group, with
 * faction OC payouts and balance top-ups counted as income.
 * @param {{ $, store, status, esc, money, num, client: () => object|null, db: () => Promise<object>,
 *   player: () => Promise<{ id: number, name: string }>, logTypes: () => Promise<object[]>,
 *   catalog: () => Promise<Map>, fees: () => { marketFee: number, anonFee: number },
 *   logPages: () => number, onError: (err) => void }} ctx
 */
export function createMoneyPage(ctx) {
  const { $, store, status, esc, money, num } = ctx;
  const data = { loaded: false, logs: [], logTypes: [], catalog: new Map(), expanded: new Set() };

  // ---------- settings ----------
  const saved = { period: '30', start: '', end: '', week: '', dp: true, by: 'auto', groups: {}, ...store.get('money', {}) };
  $('#mn-period').value = saved.period;
  $('#mn-start').value = saved.start;
  $('#mn-end').value = saved.end;
  $('#mn-dp').checked = saved.dp;
  $('#mn-by').value = saved.by;
  // Weeks follow the Energy page's faction week start, like the Faction energy page.
  const weekPrefs = () => {
    const e = store.get('energy', {});
    return { weekDay: e.weekStartDay ?? ENERGY.weekStartDay, weekHour: e.weekStartHour ?? ENERGY.weekStartHour };
  };
  const isoDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const nowSec = () => Math.floor(Date.now() / 1000);
  function setWeek(t) {
    const p = weekPrefs();
    const w = weekWindow(Math.min(t, nowSec()), p.weekDay, p.weekHour);
    $('#mn-week-date').value = isoDate(w.start);
    $('#mn-next').disabled = w.end > nowSec();
  }
  const weekStart = () => {
    const t = Date.parse(`${$('#mn-week-date').value}T12:00:00Z`) / 1000;
    const p = weekPrefs();
    return weekWindow(Number.isFinite(t) ? t : nowSec(), p.weekDay, p.weekHour).start;
  };
  setWeek(saved.week ? Date.parse(`${saved.week}T12:00:00Z`) / 1000 : nowSec());
  const read = () => ({
    period: $('#mn-period').value, start: $('#mn-start').value, end: $('#mn-end').value,
    week: $('#mn-week-date').value, dp: $('#mn-dp').checked, by: $('#mn-by').value,
  });
  const save = () => { store.set('money', { ...saved, ...read() }); render(); };
  const showCustom = () => {
    $('#mn-custom').hidden = $('#mn-period').value !== 'custom';
    $('#mn-week').hidden = $('#mn-period').value !== 'week';
  };
  showCustom();
  $('#mn-period').addEventListener('change', () => { showCustom(); save(); });
  for (const sel of ['#mn-start', '#mn-end', '#mn-dp', '#mn-by']) $(sel).addEventListener('change', save);
  $('#mn-week-date').addEventListener('change', () => { setWeek(weekStart() + DAY / 2); save(); });
  $('#mn-prev').addEventListener('click', () => { setWeek(weekStart() - DAY / 2); save(); });
  $('#mn-next').addEventListener('click', () => { setWeek(weekStart() + 7.5 * DAY); save(); });
  $('#mn-this').addEventListener('click', () => { setWeek(nowSec()); save(); });
  $('#mn-refresh').addEventListener('click', () => load());
  $('#mn-older').addEventListener('click', () => readOlder());
  $('#mn-copy').addEventListener('click', (e) => copyFrom(e.currentTarget, summaryCopy, status));
  for (const sel of ['#mn-in tbody', '#mn-out tbody']) {
    $(sel).addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-group]');
      if (!tr) return;
      const g = tr.dataset.group;
      if (data.expanded.has(g)) data.expanded.delete(g); else data.expanded.add(g);
      render();
    });
  }
  $('#mn-types').addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-type]');
    if (!sel) return;
    const id = Number(sel.dataset.type);
    const t = data.logTypes.find((x) => x.id === id);
    if (sel.value === defaultGroup(t?.title)) delete saved.groups[id]; else saved.groups[id] = sel.value;
    store.set('money', { ...saved, ...read() });
    const unread = GROUP[sel.value]?.dir && !data.logs.some((l) => l.details?.id === id);
    if (unread) status('Refresh to read this log type from Torn.');
    render();
  });

  // ---------- log types ----------
  /** Every log type that might move money, with the group it's counted in. */
  const candidates = () => data.logTypes
    .map((t) => ({ ...t, auto: defaultGroup(t.title) }))
    .filter((t) => t.auto || saved.groups[t.id])
    .map((t) => ({ ...t, group: saved.groups[t.id] ?? t.auto }));
  const groupOf = (id) => saved.groups[id] ?? defaultGroup(data.logTypes.find((t) => t.id === id)?.title);
  const countedIds = () => candidates().filter((t) => GROUP[t.group]?.dir).map((t) => t.id);

  // ---------- loading ----------
  let loading = null;
  function load() {
    loading ??= loadNow().finally(() => { loading = null; });
    return loading;
  }

  async function loadNow() {
    const client = ctx.client();
    if (!client) return status('Add your API key on the Settings tab to see your money in and out.');
    const btns = [$('#mn-refresh'), $('#mn-older')];
    btns.forEach((b) => { b.disabled = true; });
    try {
      const db = await ctx.db();
      status('Checking your key…');
      const me = await ctx.player();
      data.logTypes = await ctx.logTypes();
      const ids = countedIds();
      const before = client.calls;
      const { logs } = await syncLogs(db, client, me.id, ids, { maxPages: ctx.logPages(), onProgress: status });
      data.catalog = await ctx.catalog();
      let wealth = data.wealth ?? null;
      try {
        status('Reading your faction balance…');
        wealth = { at: Math.floor(Date.now() / 1000), ...(await client.money()) };
      } catch (err) {
        if (err.fatal) throw err;
        console.warn('Couldn\'t read your money (the key may lack user → money):', err);
      }
      Object.assign(data, { loaded: true, live: true, db, player: me.id, logs, wealth,
        coverage: await historyCoverage(db, me.id, ids), at: Math.floor(Date.now() / 1000) });
      $('#mn-results').hidden = false;
      render();
      status(`Money updated (${client.calls - before} API calls).`);
    } catch (err) {
      ctx.onError(err);
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  }

  /** Show what's saved in this browser without a key or API calls. Returns when it's from, or null. */
  async function restoreSaved({ db, player, logTypes, catalog }) {
    if (data.loaded || !logTypes?.length) return null;
    data.logTypes = logTypes;
    const ids = countedIds();
    const [logs, coverage] = await Promise.all([savedLogs(db, player, ids), historyCoverage(db, player, ids)]);
    if (!logs.length || data.loaded || coverage.newest == null) return null;
    Object.assign(data, { loaded: true, db, player, logs, coverage, catalog: catalog ?? new Map(), at: coverage.newest });
    $('#mn-results').hidden = false;
    render();
    return coverage.newest;
  }

  async function readOlder() {
    const client = ctx.client();
    if (!client || !data.live) return load();
    $('#mn-older').disabled = true;
    try {
      const before = client.calls;
      const ids = countedIds();
      const r = await backfillOlder(data.db, client, data.player, ids, { maxPages: ctx.logPages(), onProgress: status });
      data.logs = r.logs;
      data.coverage = await historyCoverage(data.db, data.player, ids);
      status(`Added ${r.added} older logs${r.complete ? ' — that\'s your full history' : ''} (${client.calls - before} API calls).`);
      render();
    } catch (err) {
      ctx.onError(err);
    } finally {
      $('#mn-older').disabled = false;
    }
  }

  // ---------- rendering ----------
  const day = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
  const tct = (t) => new Date(t * 1000).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const n0 = (n) => num.format(Math.round(n));
  const signed = (n) => `<span class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : ''}${money(n)}</span>`;
  const shortMoney = (n) => {
    const a = Math.abs(n);
    const s = a >= 1e9 ? `${+(a / 1e9).toFixed(1)}b` : a >= 1e6 ? `${+(a / 1e6).toFixed(1)}m` : a >= 1e3 ? `${+(a / 1e3).toFixed(0)}k` : `${Math.round(a)}`;
    return `${n < 0 ? '-' : ''}$${s}`;
  };
  const itemName = (id) => data.catalog.get(id)?.name ?? `Item #${id}`;

  /** Entries, totals and the period they cover, for the current choices. */
  function current() {
    const s = read();
    const now = Math.floor(Date.now() / 1000);
    const range = periodRange(s.period, now, { ...s, start: s.period === 'week' ? s.week : s.start, ...weekPrefs() });
    const all = moneyEntries(data.logs, groupOf, ctx.fees());
    // Donator Packs: what's in the period, whether or not they're counted.
    const dp = withoutItems(all.entries.filter((e) => (range.from == null || e.timestamp >= range.from) && e.timestamp < range.to), REAL_MONEY_ITEMS).removed;
    const entries = s.dp ? all.entries : withoutItems(all.entries, REAL_MONEY_ITEMS).entries;
    return { s, now, range, entries, dp, missing: all.missing, totals: summarise(entries, range, { itemName }) };
  }

  function periodText(s, range) {
    if (s.period === 'week') return `Week of ${day(range.from)}`;
    if (s.period !== 'custom') return PERIOD_LABELS[s.period] ?? s.period;
    return `${range.from == null ? 'start' : day(range.from)} – ${day(range.to - 1)}`;
  }

  function render() {
    if (!data.loaded) return;
    const { s, range, entries, dp, missing, totals } = current();
    const cov = data.coverage ?? {};
    const short = cov.completeFrom != null && (range.from == null || range.from < cov.completeFrom);
    $('#mn-asof').textContent = `Logs as of ${tct(data.at)} TCT${cov.completeFrom == null ? ' · full history' : ` · complete back to ${day(cov.completeFrom)}`}`;
    $('#mn-older').hidden = cov.completeFrom == null;
    const notice = $('#mn-notice');
    notice.hidden = !short;
    if (short) notice.textContent = `Your saved logs only go back to ${day(cov.completeFrom)}, so ${periodText(s, range).toLowerCase()} may be missing older money. “Read older logs” fetches further back.`;

    const fac = [...totals.in].filter((r) => r.key.startsWith('faction')).reduce((a, r) => a + r.total, 0);
    const oc = totals.in.find((r) => r.key === 'factionOc')?.total ?? 0;
    const balance = data.wealth?.faction?.money;
    $('#mn-cards').innerHTML = `
      <div class="card"><div class="label">Income</div><div class="value pos">${money(totals.income)}</div>
        <div class="sub">${periodText(s, range)}${dpNote(s, dp)}</div></div>
      <div class="card"><div class="label">Outgoings</div><div class="value neg">${money(totals.outgoings)}</div>
        <div class="sub">${totals.out[0] ? `most on ${esc(totals.out[0].label.toLowerCase())}` : 'nothing spent'}</div></div>
      <div class="card"><div class="label">${totals.net >= 0 ? 'Profit' : 'Loss'}</div><div class="value ${totals.net >= 0 ? 'pos' : 'neg'}">${totals.net > 0 ? '+' : ''}${money(totals.net)}</div>
        <div class="sub">income minus outgoings</div></div>
      <div class="card"><div class="label">From your faction</div><div class="value">${money(fac)}</div>
        <div class="sub">${money(oc)} OC payouts · ${money(fac - oc)} top-ups</div></div>
      <div class="card"><div class="label">Faction balance now</div><div class="value">${balance == null ? '—' : money(balance)}</div>
        <div class="sub">${balance == null ? (data.live ? 'key needs user → money' : 'load with your key') : `wallet ${money(data.wealth.wallet)}`}</div></div>`;

    const firstAt = entries.length ? Math.min(...entries.map((e) => e.timestamp)) : null;
    const size = s.by === 'auto' ? autoBucket(range, firstAt) : s.by;
    $('#mn-chart-title').textContent = `Money in and out by ${size}`;
    const rows = buckets(entries, range, size, weekPrefs());
    barChart($('#mn-chart'), rows, size);
    totalsChart($('#mn-lines'), rows, size);

    $('#mn-in tbody').innerHTML = groupRows(totals.in, totals.income, 'in');
    $('#mn-out tbody').innerHTML = groupRows(totals.out, totals.outgoings, 'out');
    renderTypes(missing);
  }

  /** What Donator Packs came to in the period, and whether they're in the totals. */
  function dpNote(s, dp) {
    if (!dp.in && !dp.out) return '';
    const parts = [dp.in && `${money(dp.in)} Donator Packs sold`, dp.out && `${money(dp.out)} bought`].filter(Boolean).join(', ');
    return `<br>${parts}${s.dp ? ' (included)' : ' — left out'}`;
  }

  const svgEl = (tag, attrs, text) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text != null) n.textContent = text;
    return n;
  };
  const bucketLabel = (r, size) => (size === 'week' ? `w/c ${day(r.start).replace(/ \d{4}$/, '')}` : day(r.start).replace(/ \d{4}$/, ''));

  /**
   * Running totals from the start of the period: income, expenditure and profit/loss, one point at
   * the end of each day or week (plus zero at the start). Hover for the figures at that point.
   */
  function totalsChart(box, rows, size) {
    box.replaceChildren();
    if (!rows.some((r) => r.income || r.outgoings)) { box.textContent = 'No money moved in this period.'; return; }
    const W = 640, H = 240, M = { t: 10, r: 12, b: 24, l: 64 };
    const pts = [{ start: rows[0].start, totalIn: 0, totalOut: 0, total: 0, origin: true }, ...rows];
    const values = pts.flatMap((p) => [p.totalIn, p.totalOut, p.total]);
    const lo = Math.min(0, ...values), hi = Math.max(0, ...values);
    const pad = (hi - lo) * 0.05 || 1;
    const yMin = lo - (lo < 0 ? pad : 0), yMax = hi + pad;
    const x = (i) => M.l + (i / (pts.length - 1)) * (W - M.l - M.r);
    const y = (v) => M.t + (1 - (v - yMin) / (yMax - yMin)) * (H - M.t - M.b);
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart lines', role: 'img', 'aria-label': 'Running income, expenditure and profit or loss' });
    const ticks = [yMax - pad, (yMax - pad + Math.max(yMin, lo)) / 2, lo].concat(lo < 0 ? [0] : []);
    for (const v of ticks) {
      svg.append(svgEl('line', { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v), class: v === 0 ? 'zero' : 'grid' }));
      svg.append(svgEl('text', { x: M.l - 6, y: y(v) + 4, class: 'axis', 'text-anchor': 'end' }, shortMoney(v)));
    }
    const every = Math.ceil(rows.length / Math.floor((W - M.l - M.r) / 70));
    rows.forEach((r, i) => {
      if (i % every === 0) svg.append(svgEl('text', { x: x(i + 1), y: H - 6, class: 'axis', 'text-anchor': i === 0 ? 'start' : 'middle' }, bucketLabel(r, size)));
    });
    for (const [key, cls] of [['totalIn', 'in'], ['totalOut', 'out'], ['total', 'pl']]) {
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
      svg.append(svgEl('path', { d, class: `series ${cls}` }));
    }
    const cross = svgEl('line', { y1: M.t, y2: H - M.b, class: 'crosshair', visibility: 'hidden' });
    const dots = ['in', 'out', 'pl'].map((cls) => svgEl('circle', { r: 4, class: `dot ${cls}`, visibility: 'hidden' }));
    svg.append(cross, ...dots);
    const tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.hidden = true;
    const show = (i) => {
      const p = pts[i];
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      [p.totalIn, p.totalOut, p.total].forEach((v, k) => { dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v)); dots[k].setAttribute('visibility', 'visible'); });
      const when = p.origin ? `start of ${size === 'week' ? 'w/c ' : ''}${day(p.start)}` : `to end of ${bucketLabel(p, size)}`;
      tip.innerHTML = `<strong class="${p.total > 0 ? 'pos' : p.total < 0 ? 'neg' : ''}">${p.total > 0 ? '+' : ''}${money(p.total)}</strong>
        <span>${esc(when)}</span><span>income ${money(p.totalIn)} · expenditure ${money(p.totalOut)}</span>`;
      tip.hidden = false;
      const f = x(i) / W;
      tip.style.left = `${f * 100}%`;
      tip.style.transform = `translateX(${f > 0.7 ? '-100%' : f < 0.3 ? '0' : '-50%'})`;
    };
    const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); };
    const hit = svgEl('rect', { x: M.l, y: M.t, width: W - M.l - M.r, height: H - M.t - M.b, fill: 'transparent', tabindex: 0 });
    const nearest = (evt) => {
      const r = svg.getBoundingClientRect();
      const px = ((evt.clientX - r.left) / r.width) * W;
      return Math.max(0, Math.min(pts.length - 1, Math.round(((px - M.l) / (W - M.l - M.r)) * (pts.length - 1))));
    };
    let cur = pts.length - 1;
    hit.addEventListener('mousemove', (e) => { cur = nearest(e); show(cur); });
    hit.addEventListener('mouseleave', hide);
    hit.addEventListener('focus', () => show(cur));
    hit.addEventListener('blur', hide);
    hit.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') cur = Math.max(0, cur - 1); else if (e.key === 'ArrowRight') cur = Math.min(pts.length - 1, cur + 1); else return;
      e.preventDefault();
      show(cur);
    });
    svg.append(hit);
    box.append(svg, tip);
  }

  /** Bars per day or week: income up, outgoings down, net as a dot; hover for the figures. */
  function barChart(box, rows, size) {
    box.replaceChildren();
    if (!rows.some((r) => r.income || r.outgoings)) { box.textContent = 'No money moved in this period.'; return; }
    const W = 640, H = 220, M = { t: 10, r: 10, b: 24, l: 60 };
    const top = Math.max(...rows.map((r) => Math.max(r.income, r.net)), 1);
    const bottom = Math.max(...rows.map((r) => Math.max(r.outgoings, -r.net)), 1);
    const plotH = H - M.t - M.b;
    const zero = M.t + plotH * (top / (top + bottom));
    const y = (v) => zero - (v / (top + bottom)) * plotH;
    const step = (W - M.l - M.r) / rows.length;
    const bw = Math.max(1, step * 0.7);
    const label = (r) => (size === 'week' ? `w/c ${day(r.start).replace(/ \d{4}$/, '')}` : day(r.start).replace(/ \d{4}$/, ''));
    const ns = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs, text) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text != null) n.textContent = text;
      return n;
    };
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart bars', role: 'img', 'aria-label': `Income and outgoings by ${size}` });
    for (const v of [top, 0, -bottom]) {
      svg.append(el('line', { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v), class: v === 0 ? 'zero' : 'grid' }));
      svg.append(el('text', { x: M.l - 6, y: y(v) + 4, class: 'axis', 'text-anchor': 'end' }, shortMoney(v)));
    }
    // Date labels, spaced so they don't collide.
    const every = Math.ceil(rows.length / Math.floor((W - M.l - M.r) / 70));
    rows.forEach((r, i) => {
      const x = M.l + i * step + (step - bw) / 2;
      const g = el('g', { class: 'bar' });
      g.append(el('rect', { x: M.l + i * step, y: M.t, width: step, height: plotH, class: 'hit' }));
      if (r.income) g.append(el('rect', { x, y: y(r.income), width: bw, height: zero - y(r.income), class: 'in' }));
      if (r.outgoings) g.append(el('rect', { x, y: zero, width: bw, height: y(-r.outgoings) - zero, class: 'out' }));
      if (r.income || r.outgoings) g.append(el('circle', { cx: x + bw / 2, cy: y(r.net), r: Math.min(4, Math.max(2, bw / 3)), class: 'net' }));
      g.append(el('title', {}, `${label(r)}\nIncome ${money(r.income)}\nOutgoings ${money(r.outgoings)}\nNet ${r.net > 0 ? '+' : ''}${money(r.net)}\nRunning total ${r.total > 0 ? '+' : ''}${money(r.total)}`));
      svg.append(g);
      if (i % every === 0) svg.append(el('text', { x: M.l + i * step + step / 2, y: H - 6, class: 'axis', 'text-anchor': 'middle' }, label(r)));
    });
    box.append(svg);
  }

  function groupRows(rows, total, dir) {
    if (!rows.length) return `<tr><td colspan="4" class="muted">${dir === 'in' ? 'No income' : 'No outgoings'} in this period.</td></tr>`;
    return rows.map((r) => {
      const open = data.expanded.has(r.key);
      const head = `<tr data-group="${r.key}" class="clickable${open ? ' open' : ''}">
        <td><span class="caret">${open ? '▾' : '▸'}</span> ${esc(r.label)}${r.estimated ? ' <span class="muted small" title="Some item market fees are estimated from the fee setting">≈</span>' : ''}</td>
        <td class="num">${n0(r.count)}</td>
        <td class="num ${dir === 'in' ? 'pos' : 'neg'}">${money(r.total)}</td>
        <td class="num">${total ? `${((r.total / total) * 100).toFixed(1)}%` : '—'}</td></tr>`;
      if (!open) return head;
      const more = r.sources.length - SOURCES_SHOWN;
      return head + r.sources.slice(0, SOURCES_SHOWN).map((src) => `<tr class="detail">
        <td class="sub-row">${esc(src.label)}${src.qty ? ` <span class="muted small">× ${n0(src.qty)}</span>` : ''}</td>
        <td class="num muted">${n0(src.count)}</td><td class="num">${money(src.amount)}</td>
        <td class="num muted">${r.total ? `${((src.amount / r.total) * 100).toFixed(1)}%` : ''}</td></tr>`).join('')
        + (more > 0 ? `<tr class="detail"><td colspan="4" class="sub-row muted">…and ${n0(more)} more</td></tr>` : '');
    }).join('');
  }

  function renderTypes(missing) {
    const counts = new Map();
    for (const l of data.logs) counts.set(l.details?.id, (counts.get(l.details?.id) ?? 0) + 1);
    const options = (sel) => GROUPS.map((g) => `<option value="${g.key}"${g.key === sel ? ' selected' : ''}>${esc(g.label)}${g.dir ? ` (${g.dir === 'in' ? 'in' : 'out'})` : ''}</option>`).join('');
    const list = candidates().sort((a, b) => (GROUP[a.group].dir ? 0 : 1) - (GROUP[b.group].dir ? 0 : 1) || a.title.localeCompare(b.title));
    $('#mn-types').innerHTML = list.map((t) => {
      const n = counts.get(t.id) ?? 0;
      const gap = missing.get(t.id);
      return `<label class="type-row"><span>${esc(t.title)} <span class="muted small">#${t.id}${GROUP[t.group].dir ? ` · ${n0(n)} saved` : ''}</span>
        ${gap ? `<span class="tag warn" title="These logs had no money amount this page could read">${n0(gap)} with no amount</span>` : ''}
        ${saved.groups[t.id] ? '<span class="tag">changed</span>' : ''}</span>
        <select data-type="${t.id}">${options(t.group)}</select></label>`;
    }).join('') || '<em>Load once to see log types.</em>';
  }

  function summaryCopy() {
    if (!data.loaded) return null;
    const { s, range, totals, dp } = current();
    const top = (rows) => rows.slice(0, 3).map((r) => `${r.label} ${chatMoney(r.total)}`).join(', ');
    return summaryText([
      `Money in/out — ${periodText(s, range)}`,
      `In: ${chatMoney(totals.income)} · Out: ${chatMoney(totals.outgoings)} · Net: ${chatSigned(totals.net)}`,
      totals.in.length && `Top income: ${top(totals.in)}`,
      totals.out.length && `Top spending: ${top(totals.out)}`,
      !s.dp && dp.in && `(leaving out ${chatMoney(dp.in)} of Donator Pack sales)`,
    ]);
  }

  return { load, restoreSaved, render, get live() { return !!data.live; } };
}
