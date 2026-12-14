import { GROUPS, GROUP, defaultGroup, moneyEntries, periodRange, summarise, dailyNet } from './money.js';
import { syncLogs, savedLogs, backfillOlder, historyCoverage } from './sync.js';
import { lineChart } from './history.js';
import { summaryText, copyFrom, chatMoney, chatSigned } from './share.js';

const PERIOD_LABELS = {
  today: 'Today', yesterday: 'Yesterday', 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days',
  thisMonth: 'This month', lastMonth: 'Last month', all: 'All time', custom: 'Custom',
};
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
  const saved = { period: '30', start: '', end: '', groups: {}, ...store.get('money', {}) };
  $('#mn-period').value = saved.period;
  $('#mn-start').value = saved.start;
  $('#mn-end').value = saved.end;
  const read = () => ({ period: $('#mn-period').value, start: $('#mn-start').value, end: $('#mn-end').value });
  const save = () => { store.set('money', { ...saved, ...read() }); render(); };
  const showCustom = () => { $('#mn-custom').hidden = $('#mn-period').value !== 'custom'; };
  showCustom();
  $('#mn-period').addEventListener('change', () => { showCustom(); save(); });
  for (const sel of ['#mn-start', '#mn-end']) $(sel).addEventListener('change', save);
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
    const range = periodRange(s.period, now, s);
    const { entries, missing } = moneyEntries(data.logs, groupOf, ctx.fees());
    return { s, now, range, entries, missing, totals: summarise(entries, range, { itemName }) };
  }

  function periodText(s, range) {
    if (s.period !== 'custom') return PERIOD_LABELS[s.period] ?? s.period;
    return `${range.from == null ? 'start' : day(range.from)} – ${day(range.to - 1)}`;
  }

  function render() {
    if (!data.loaded) return;
    const { s, range, entries, missing, totals } = current();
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
        <div class="sub">${periodText(s, range)}</div></div>
      <div class="card"><div class="label">Outgoings</div><div class="value neg">${money(totals.outgoings)}</div>
        <div class="sub">${totals.out[0] ? `most on ${esc(totals.out[0].label.toLowerCase())}` : 'nothing spent'}</div></div>
      <div class="card"><div class="label">${totals.net >= 0 ? 'Profit' : 'Loss'}</div><div class="value ${totals.net >= 0 ? 'pos' : 'neg'}">${totals.net > 0 ? '+' : ''}${money(totals.net)}</div>
        <div class="sub">income minus outgoings</div></div>
      <div class="card"><div class="label">From your faction</div><div class="value">${money(fac)}</div>
        <div class="sub">${money(oc)} OC payouts · ${money(fac - oc)} top-ups</div></div>
      <div class="card"><div class="label">Faction balance now</div><div class="value">${balance == null ? '—' : money(balance)}</div>
        <div class="sub">${balance == null ? (data.live ? 'key needs user → money' : 'load with your key') : `wallet ${money(data.wealth.wallet)}`}</div></div>`;

    const daily = dailyNet(entries, range);
    const box = $('#mn-chart');
    if (daily.length) {
      lineChart(box, daily.map((d) => ({ t: d.t, value: d.total, label: day(d.t / 1000).replace(/ \d{4}$/, ''),
        note: `${chatMoney(d.income)} in · ${chatMoney(d.outgoings)} out` })),
      { fmt: (v) => `${v > 0 ? '+' : ''}${money(v)}`, shortFmt: shortMoney, zeroLine: true, ariaLabel: 'Running profit or loss across the period' });
    } else {
      box.textContent = 'No money moved in this period.';
    }

    $('#mn-in tbody').innerHTML = groupRows(totals.in, totals.income, 'in');
    $('#mn-out tbody').innerHTML = groupRows(totals.out, totals.outgoings, 'out');
    renderTypes(missing);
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
    const { s, range, totals } = current();
    const top = (rows) => rows.slice(0, 3).map((r) => `${r.label} ${chatMoney(r.total)}`).join(', ');
    return summaryText([
      `Money in/out — ${periodText(s, range)}`,
      `In: ${chatMoney(totals.income)} · Out: ${chatMoney(totals.outgoings)} · Net: ${chatSigned(totals.net)}`,
      totals.in.length && `Top income: ${top(totals.in)}`,
      totals.out.length && `Top spending: ${top(totals.out)}`,
    ]);
  }

  return { load, restoreSaved, render, get live() { return !!data.live; } };
}
