// Money in and out: every log that moves cash, grouped into income (item sales, crimes, mugs,
// money received, faction balance payouts from OCs and wars…) and outgoings (item purchases, money
// sent, casino losses…). Pure functions only, so it can be unit tested with `node --test`.

import { parsePurchase } from './costing.js';
import { parseSale } from './ledger.js';
import { isMugLogTitle } from './targets.js';

/** Where money goes. `dir` is 'in' (income), 'out' (outgoings) or null (not counted). */
export const GROUPS = [
  { key: 'itemSales', label: 'Item sales', dir: 'in' },
  { key: 'crimes', label: 'Crimes', dir: 'in' },
  { key: 'mugs', label: 'Mugs', dir: 'in' },
  { key: 'moneyIn', label: 'Money received', dir: 'in' },
  { key: 'pointsSales', label: 'Points sales', dir: 'in' },
  { key: 'gambleIn', label: 'Casino & lottery wins', dir: 'in' },
  { key: 'rewards', label: 'Bounties, missions & rewards', dir: 'in' },
  { key: 'jobIn', label: 'Job & company pay', dir: 'in' },
  { key: 'otherIn', label: 'Other income', dir: 'in' },
  { key: 'factionOc', label: 'Faction OC payouts', dir: 'in' },
  { key: 'factionOther', label: 'Faction balance top-ups (war & other)', dir: 'in' },
  { key: 'itemBuys', label: 'Item purchases', dir: 'out' },
  { key: 'pointsBuys', label: 'Points purchases', dir: 'out' },
  { key: 'moneyOut', label: 'Money sent', dir: 'out' },
  { key: 'gambleOut', label: 'Casino & lottery stakes', dir: 'out' },
  { key: 'mugged', label: 'Mugged by others', dir: 'out' },
  { key: 'bounties', label: 'Bounties placed', dir: 'out' },
  { key: 'travel', label: 'Travel', dir: 'out' },
  { key: 'hospJail', label: 'Bail & bribes', dir: 'out' },
  { key: 'upkeep', label: 'Property, education & upkeep', dir: 'out' },
  { key: 'otherOut', label: 'Other spending', dir: 'out' },
  { key: 'ignore', label: 'Not counted', dir: null },
];
export const GROUP = Object.fromEntries(GROUPS.map((g) => [g.key, g]));

// Logs that never move money: listings, failures, cancellations, staff actions, item-only rewards.
const NO_MONEY = /\b(fail(ed|s|ure)?|cancel(led|s)?|list(ed|ing|s)?|unlist(ed)?|remove[ds]?|add(ed|s)?|edit(ed)?|update[ds]?|view(ed)?|inquire|toggle|unlock|split|merge)\b|^(staff|item use|choose your prize)\b|\b(tokens?|credits?|experience|ownership)\b/i;
// Money moving between your own pots (wallet, bank, vault, faction balance, company) or into stocks.
const TRANSFER = /\b(vault|cayman|offshore|bank|deposit(ed|s)?|withdraw(n|al|s)?|loan|stocks?|shares?|cashiers check|refund(ed)?)\b/i;
const BUY = /\b(buy|buys|bought|purchase[ds]?)\b/i;
const SELL = /\b(sell|sells|sold|sale)\b/i;

/**
 * The group a log type's money belongs in by default, from its title, or null when the type
 * doesn't move money (it isn't offered). 'ignore' means it might, but isn't counted unless you
 * choose a group for it: transfers between your own accounts, casino bets that a win or loss log
 * already settles, and so on. Built against Torn's real log type list (/torn/logtypes).
 */
export function defaultGroup(title) {
  const t = String(title ?? '').trim();
  if (!t || NO_MONEY.test(t)) return null;
  if (/^trade money incoming$/i.test(t)) return 'moneyIn';
  if (/^trade money outgoing$/i.test(t)) return 'moneyOut';
  if (/^trade\b/i.test(t)) return null; // items in a trade, not money

  // Faction: OC payouts and leader top-ups land in your faction balance. Money given to you from
  // that balance is your own money moving to your wallet, so it isn't counted again.
  if (/^faction\b/i.test(t)) {
    if (/^faction payout money (balance )?receive$/i.test(t)) return 'factionOc';
    if (/^faction money balance change receive$/i.test(t)) return 'factionOther';
    if (/^faction payday receive$/i.test(t)) return 'jobIn';
    if (/\b(item|points|organi[sz]ed crimes?|territory|armou?ry)\b/i.test(t)) return null;
    return /\bmoney\b/i.test(t) ? 'ignore' : null;
  }

  if (/\bmug/i.test(t)) return isMugLogTitle(t) ? 'mugs' : /\breceive\b/i.test(t) ? 'mugged' : null;
  if (TRANSFER.test(t)) return 'ignore';
  if (/\brefills?\b/i.test(t)) return null; // paid in points
  if (/\bpoints?\b/i.test(t)) return SELL.test(t) ? 'pointsSales' : BUY.test(t) ? 'pointsBuys' : null;

  // Casino: a win or loss log settles each game, so stake-only logs (start, hit, bet…) would count twice.
  if (/^(casino|bookie)\b/i.test(t)) {
    if (/\bwin money$|\b(win|winnings)( \(new\))?$|\bcash in (full|half)$/i.test(t)) return /\b(item|property|honor)\b/i.test(t) ? null : 'gambleIn';
    if (/^casino spin the wheel lose$/i.test(t)) return null; // the spin's cost isn't in it
    if (/\blose( \(new\))?$|^casino lottery bet$/i.test(t)) return 'gambleOut';
    return /\b(bet|start|join|blind|call|raise|double down|split|insurance|draw|push|surrender)\b/i.test(t) ? 'ignore' : null;
  }

  if (/^bounty place$/i.test(t)) return 'bounties';
  if (/^bounty claim$/i.test(t)) return 'rewards';
  if (/\bbount(y|ies)\b/i.test(t)) return null;

  if (/\bcrimes?\b/i.test(t)) {
    if (/\bmoney paid$/i.test(t)) return 'otherOut';
    return /\b(money gain|money gained|sell)\b/i.test(t) ? 'crimes' : null;
  }

  if (/^property\b/i.test(t)) {
    if (/\brent owner$/i.test(t)) return 'otherIn';
    if (/\b(upkeep|buy|rent renter)$/i.test(t)) return 'upkeep'; // 'Property staff' only changes the upkeep rate
    return SELL.test(t) ? 'ignore' : null;
  }
  if (/\b(missions?|christmas town|keepsake)\b/i.test(t) && BUY.test(t)) return null; // paid in credits, not money
  if (/^gym purchase$/i.test(t)) return 'upkeep';
  if (/\bpropert(y|ies)\b/i.test(t)) return SELL.test(t) ? 'ignore' : null;
  if (SELL.test(t)) return /^company sell$/i.test(t) ? 'ignore' : 'itemSales';
  if (BUY.test(t)) return /\b(education|course)\b/i.test(t) ? 'upkeep' : 'itemBuys';
  if (/^money send$/i.test(t)) return 'moneyOut';
  if (/^money receive$/i.test(t)) return 'moneyIn';
  if (/^(job pay|company (employee|director) pay)$/i.test(t)) return 'jobIn';
  if (/^racing receive winnings$/i.test(t) || /\bprize money\b/i.test(t)) return 'rewards';
  if (/^bail$/i.test(t) || /\bbribe\b/i.test(t)) return 'hospJail';
  if (/^travel (fee|.*ticket)$/i.test(t)) return 'travel';
  if (/\b(money|cash)\b/i.test(t) && !/\bspecial\b/i.test(t)) return 'ignore';
  return null;
}

const num = (v) => {
  const n = typeof v === 'string' ? Number(v.replace(/[$,]/g, '')) : v;
  return Number.isFinite(n) ? n : null;
};

// Torn doesn't document log data, so the money is looked for under the names its logs use
// (money_gained for crimes, money_mugged, money for sends and trades, pay for jobs, cost for fees…).
const MONEY_KEYS = [
  'money_mugged', 'money_gained', 'money_received', 'money_given', 'balance_change', 'upkeep_paid', 'money', 'cash', 'pay',
  'cost_total', 'total_cost', 'total_value', 'cost', 'bet_amount', 'bounty_reward', 'winnings', 'price', 'amount', 'total', 'fee', 'value',
];
const MONEY_LIKE = /(money|cash|cost|price|amount|winnings|reward|bet|fee|total|value|paid|payout|pay)/i;
const NOT_MONEY = /(^id$|_id$|ids?$|qty|quantity|count|points?|nerve|energy|exp|experience|items?|level|skill|respect|happy|life|percentage|before|after)/i;

/** The money in one log's data, always positive: a known field first, then any money-looking number. */
export function moneyIn(data) {
  if (!data || typeof data !== 'object') return null;
  for (const k of MONEY_KEYS) {
    const n = num(data[k]);
    if (n !== null && n !== 0) return Math.abs(n);
  }
  for (const [k, v] of Object.entries(data)) {
    if (!MONEY_LIKE.test(k) || NOT_MONEY.test(k)) continue;
    const n = num(v);
    if (n !== null && n !== 0) return Math.abs(n);
  }
  return null;
}

/**
 * One log as a money entry: { logId, timestamp, group, amount, title, items, estimated, note }, or
 * null when no money is found in it. Item sales count what you got after fees, purchases what you
 * paid, casino wins what you won on top of the stake. A faction balance change counts the change
 * (negative when a leader takes money back). `items` ([{ id, qty, amount }]) says which items an
 * item sale or purchase was for; `note` is extra detail such as the OC scenario.
 */
export function moneyEntry(log, group, fees = {}) {
  if (!group || !GROUP[group]?.dir) return null;
  const data = log.data ?? {};
  const base = { logId: log.id, timestamp: log.timestamp, group, title: log.details?.title ?? '', estimated: false, items: [], note: null };
  if (group === 'itemSales') {
    const parts = parseSale(log, fees);
    if (parts.length) {
      const items = parts.map((p) => ({ id: p.itemId, qty: p.qty, amount: p.qty * p.unitNet }));
      return { ...base, amount: items.reduce((s, i) => s + i.amount, 0), items, estimated: parts.some((p) => p.feeEstimated) };
    }
  }
  if (group === 'itemBuys') {
    const parts = parsePurchase(log);
    if (parts.length) {
      const items = parts.map((p) => ({ id: p.itemId, qty: p.qty, amount: p.qty * p.unitCost }));
      return { ...base, amount: items.reduce((s, i) => s + i.amount, 0), items };
    }
  }
  const won = num(data.won_amount);
  if (won != null) return { ...base, amount: won - (num(data.bet_amount) ?? 0) };
  const before = num(data.balance_before), after = num(data.balance_after);
  if (data.balance_change == null && before != null && after != null) {
    return after === before ? null : { ...base, amount: after - before };
  }
  const rent = num(data.rent), days = num(data.days);
  if (rent != null && days != null) return rent * days ? { ...base, amount: rent * days } : null;
  const amount = moneyIn(data);
  if (amount == null) return null;
  const note = data.scenario ? `${data.scenario}${data.role ? ` (${data.role})` : ''}` : null;
  return { ...base, amount, note };
}

/** Money entries for saved logs, by each log type's group (`groupOf(typeId)`). Also counts logs with no money found. */
export function moneyEntries(logs, groupOf, fees) {
  const entries = [];
  const missing = new Map(); // typeId -> logs with no money found
  for (const log of logs) {
    const group = groupOf(log.details?.id);
    if (!group || !GROUP[group]?.dir) continue;
    const e = moneyEntry(log, group, fees);
    if (e) entries.push(e);
    else missing.set(log.details?.id, (missing.get(log.details?.id) ?? 0) + 1);
  }
  return { entries, missing };
}

// ---------- periods ----------

const DAY = 86400;
const utcMidnight = (t) => Math.floor(t / DAY) * DAY;
const monthStart = (t, offset = 0) => {
  const d = new Date(t * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1) / 1000;
};
/** 'YYYY-MM-DD' (a TCT date) as unix seconds at its midnight. */
const dateSec = (s) => (s ? Date.parse(`${s}T00:00:00Z`) / 1000 : NaN);

/**
 * The period to total, in TCT, as { from, to } (unix seconds; from inclusive, to exclusive).
 * `from` is null for all time. Custom periods take `start`/`end` dates (YYYY-MM-DD, both inclusive).
 */
export function periodRange(period, now, { start, end } = {}) {
  const today = utcMidnight(now);
  switch (period) {
    case 'today': return { from: today, to: now + 1 };
    case 'yesterday': return { from: today - DAY, to: today };
    case 'thisMonth': return { from: monthStart(now), to: now + 1 };
    case 'lastMonth': return { from: monthStart(now, -1), to: monthStart(now) };
    case 'all': return { from: null, to: now + 1 };
    case 'custom': {
      const from = dateSec(start);
      const to = dateSec(end);
      return {
        from: Number.isFinite(from) ? from : null,
        to: Number.isFinite(to) ? Math.min(to + DAY, now + 1) : now + 1,
      };
    }
    default: {
      const days = Number(period);
      return { from: Number.isFinite(days) && days > 0 ? now - days * DAY : null, to: now + 1 };
    }
  }
}

const inPeriod = ({ from, to }) => (e) => (from == null || e.timestamp >= from) && e.timestamp < to;

// ---------- totals ----------

/**
 * Totals for entries in the period: income, outgoings and net, a row per group (largest first),
 * and each group's biggest sources: by item for item sales and purchases, by log title otherwise.
 * OC payouts break down by scenario (the entry's note).
 */
export function summarise(entries, range, { itemName = (id) => `Item ${id}` } = {}) {
  const groups = new Map();
  let income = 0, outgoings = 0;
  for (const e of entries.filter(inPeriod(range))) {
    const g = GROUP[e.group];
    if (!g?.dir) continue;
    if (g.dir === 'in') income += e.amount; else outgoings += e.amount;
    const row = groups.get(e.group) ?? { ...g, total: 0, count: 0, estimated: false, sources: new Map() };
    row.total += e.amount;
    row.count++;
    row.estimated ||= e.estimated;
    const parts = e.items?.length ? e.items.map((i) => ({ key: `item:${i.id}`, label: itemName(i.id), qty: i.qty, amount: i.amount }))
      : [{ key: e.note ? `note:${e.note}` : `title:${e.title}`, label: e.note ?? e.title, qty: null, amount: e.amount }];
    for (const p of parts) {
      const s = row.sources.get(p.key) ?? { label: p.label, qty: 0, count: 0, amount: 0 };
      s.amount += p.amount;
      s.count++;
      if (p.qty != null) s.qty += p.qty;
      row.sources.set(p.key, s);
    }
    groups.set(e.group, row);
  }
  const rows = [...groups.values()].map((r) => ({ ...r, sources: [...r.sources.values()].sort((a, b) => b.amount - a.amount) }))
    .sort((a, b) => b.total - a.total);
  return {
    income, outgoings, net: income - outgoings,
    in: rows.filter((r) => r.dir === 'in'),
    out: rows.filter((r) => r.dir === 'out'),
  };
}

/** Net money per TCT day across the period, with a running total: [{ date, t, income, outgoings, net, total }]. */
export function dailyNet(entries, range) {
  const days = new Map();
  for (const e of entries.filter(inPeriod(range))) {
    const dir = GROUP[e.group]?.dir;
    if (!dir) continue;
    const date = new Date(e.timestamp * 1000).toISOString().slice(0, 10);
    const d = days.get(date) ?? { date, income: 0, outgoings: 0 };
    if (dir === 'in') d.income += e.amount; else d.outgoings += e.amount;
    days.set(date, d);
  }
  let total = 0;
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => {
    const net = d.income - d.outgoings;
    total += net;
    return { ...d, t: Date.parse(d.date), net, total };
  });
}
