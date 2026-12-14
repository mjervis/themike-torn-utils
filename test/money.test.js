import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultGroup, moneyIn, moneyEntry, moneyEntries, periodRange, summarise, withoutItems, buckets, autoBucket } from '../js/money.js';

test('defaultGroup sorts real Torn log titles into income, outgoings and not counted', () => {
  const cases = {
    'Item market sell': 'itemSales', 'Bazaar sell': 'itemSales', 'Item shop sell': 'itemSales', 'Auction house item sold': 'itemSales',
    'Item market buy': 'itemBuys', 'Bazaar buy': 'itemBuys', 'Item abroad buy': 'itemBuys',
    'Crime success money gain (new)': 'crimes', 'Crime success bootlegging sell DVDs': 'crimes',
    'Attack mug': 'mugs', 'Attack mug receive': 'mugged',
    'Money send': 'moneyOut', 'Money receive': 'moneyIn', 'Trade money incoming': 'moneyIn', 'Trade money outgoing': 'moneyOut',
    'Points market buy': 'pointsBuys', 'Points market sell': 'pointsSales',
    'Casino roulette win': 'gambleIn', 'Casino roulette lose': 'gambleOut', 'Bookie win (new)': 'gambleIn', 'Casino lottery bet': 'gambleOut',
    'Casino blackjack start': 'ignore', 'Casino poker raise': 'ignore',
    'Faction payout money balance receive': 'factionOc', 'Faction money balance change receive': 'factionOther',
    'Faction give money receive': 'ignore', 'Faction deposit money': 'ignore', 'Faction payday receive': 'jobIn',
    'Job pay': 'jobIn', 'Company employee pay': 'jobIn', 'Travel fee': 'travel', 'Bounty place': 'bounties', 'Bounty claim': 'rewards',
    'Vault deposit': 'ignore', 'Bank invest': 'ignore', 'Stock buy': 'ignore', 'Property upkeep': 'upkeep',
    'Property rental market rent renter': 'upkeep', 'Property rental market extension accept renter': 'upkeep', 'Property upgrade': 'upkeep',
    'Property rental market rent owner': 'otherIn', 'Property rental market extension accept owner': 'otherIn',
  };
  for (const [title, group] of Object.entries(cases)) assert.equal(defaultGroup(title), group, title);
  for (const title of ['Crime success', 'Crime success item gain (new)', 'Item use xanax', 'Gym train strength', 'Bazaar item add',
    'Faction organized crimes success', 'Staff rating', 'Property staff', 'Casino spin the wheel lose',
    'Property rental market extension renter', 'Property rental market offer renter', 'Property rental market add', 'Missions buy reward item', 'Company wage change receive', 'Travel depart']) {
    assert.equal(defaultGroup(title), null, title);
  }
});

test('moneyIn reads the money from real log data shapes', () => {
  assert.equal(moneyIn({ crime_action: 'x', outcome: 11824, nerve: 3, money_gained: 610 }), 610);
  assert.equal(moneyIn({ attacker: 1, money_mugged: 62490, hospital_time_increased: 1980 }), 62490);
  assert.equal(moneyIn({ sender: 4, money: 3645 }), 3645);
  assert.equal(moneyIn({ pay: 5000, job_points: 9 }), 5000);
  assert.equal(moneyIn({ cost: 32000 }), 32000);
  assert.equal(moneyIn({ target: 2, quantity: 1, bounty_reward: 100000, cost: 150000 }), 150000);
  assert.equal(moneyIn({ upkeep_paid: 142500, upkeep_due: 142500, property: 13 }), 142500);
  assert.equal(moneyIn({ crime_action: 'x', outcome: 1687, nerve: 3 }), null);
});

const log = (id, title, data, timestamp = 1000) => ({ id: `l${id}`, timestamp, details: { id, title }, data });

test('moneyEntry: item sales after fees, purchases, casino net wins, OC payouts and balance changes', () => {
  const sale = moneyEntry(log(1226, 'Bazaar sell', { items: [{ id: 264, qty: 24 }], cost_each: 3861, cost_total: 92664 }), 'itemSales');
  assert.equal(sale.amount, 92664);
  assert.deepEqual(sale.items, [{ id: 264, qty: 24, amount: 92664 }]);
  const market = moneyEntry(log(1113, 'Item market sell', { items: [{ id: 1, qty: 1 }], cost_each: 1000 }), 'itemSales', { marketFee: 0.05 });
  assert.equal(market.amount, 950);
  assert.ok(market.estimated);
  const buy = moneyEntry(log(4201, 'Item abroad buy', { item: 1484, quantity: 24, cost_each: 30845, cost_total: 740280 }), 'itemBuys');
  assert.equal(buy.amount, 740280);
  assert.equal(moneyEntry(log(8305, 'Casino roulette win', { bet_amount: 2000, won_amount: 4000 }), 'gambleIn').amount, 2000);
  assert.equal(moneyEntry(log(8306, 'Casino roulette lose', { bet_amount: 2000, result: 0 }), 'gambleOut').amount, 2000);
  const oc = moneyEntry(log(6795, 'Faction payout money balance receive', {
    scenario: 'Best of the Lot', role: 'Muscle', balance_change: 215000, balance_before: 31882743, balance_after: 32097743, percentage: 20,
  }), 'factionOc');
  assert.equal(oc.amount, 215000);
  assert.equal(oc.note, 'Best of the Lot (Muscle)');
  const topUp = moneyEntry(log(6738, 'Faction money balance change receive', { user: 1, balance_before: 13399502, balance_after: 26335626 }), 'factionOther');
  assert.equal(topUp.amount, 12936124);
  const takenBack = moneyEntry(log(6738, 'Faction money balance change receive', { balance_before: 500, balance_after: 200 }), 'factionOther');
  assert.equal(takenBack.amount, -300);
  assert.equal(moneyEntry(log(5937, 'Property rental market rent owner', { property: 13, rent: 26000000, days: 30, happy: 4225 }), 'otherIn').amount, 26000000);
  assert.equal(moneyEntry(log(1, 'x', { money: 5 }), 'ignore'), null);
});

test('moneyEntries counts logs with no amount by type', () => {
  const logs = [log(9015, 'Crime success money gain (new)', { money_gained: 610 }), log(9015, 'Crime success money gain (new)', { nerve: 3 })];
  const { entries, missing } = moneyEntries(logs, () => 'crimes');
  assert.equal(entries.length, 1);
  assert.equal(missing.get(9015), 1);
});

test('periodRange works in TCT days and months', () => {
  const now = Date.UTC(2026, 11, 14, 15, 0, 0) / 1000; // 14 Dec 2026 15:00 TCT
  const day = 86400;
  const midnight = Date.UTC(2026, 11, 14) / 1000;
  assert.deepEqual(periodRange('today', now), { from: midnight, to: now + 1 });
  assert.deepEqual(periodRange('yesterday', now), { from: midnight - day, to: midnight });
  assert.deepEqual(periodRange('7', now), { from: now - 7 * day, to: now + 1 });
  assert.deepEqual(periodRange('thisMonth', now), { from: Date.UTC(2026, 11, 1) / 1000, to: now + 1 });
  assert.deepEqual(periodRange('lastMonth', now), { from: Date.UTC(2026, 10, 1) / 1000, to: Date.UTC(2026, 11, 1) / 1000 });
  assert.deepEqual(periodRange('all', now), { from: null, to: now + 1 });
  assert.deepEqual(periodRange('custom', now, { start: '2026-12-01', end: '2026-12-03' }),
    { from: Date.UTC(2026, 11, 1) / 1000, to: Date.UTC(2026, 11, 4) / 1000 });
});

test('summarise totals income and outgoings by group, with items and OC scenarios as sources', () => {
  const e = (group, amount, timestamp, extra = {}) => ({ group, amount, timestamp, title: group, items: [], ...extra });
  const entries = [
    e('itemSales', 900, 100, { items: [{ id: 7, qty: 3, amount: 900 }] }),
    e('itemBuys', 2000, 150, { items: [{ id: 9, qty: 1, amount: 2000 }] }),
    e('factionOc', 500, 200, { note: 'Best of the Lot (Muscle)' }),
    e('crimes', 100, 300),
    e('crimes', 50, 5000), // outside the range
  ];
  const t = summarise(entries, { from: 0, to: 1000 }, { itemName: (id) => ({ 7: 'Donator Pack', 9: 'Erotic DVD' }[id]) });
  assert.equal(t.income, 1500);
  assert.equal(t.outgoings, 2000);
  assert.equal(t.net, -500);
  assert.deepEqual(t.in.map((r) => r.key), ['itemSales', 'factionOc', 'crimes']);
  assert.equal(t.in[0].sources[0].label, 'Donator Pack');
  assert.equal(t.in[0].sources[0].qty, 3);
  assert.equal(t.out[0].sources[0].label, 'Erotic DVD');
  assert.equal(t.in[1].sources[0].label, 'Best of the Lot (Muscle)');
});

test('periodRange picks the faction week containing a date', () => {
  const now = Date.UTC(2026, 11, 14, 15) / 1000; // Monday 14 Dec 2026
  // Weeks starting Monday 00:00 TCT: 2 Dec (a Wednesday) is in the week of Monday 30 Nov.
  assert.deepEqual(periodRange('week', now, { start: '2026-12-02', weekDay: 1, weekHour: 0 }),
    { from: Date.UTC(2026, 10, 30) / 1000, to: Date.UTC(2026, 11, 7) / 1000 });
  // The current week ends now.
  assert.deepEqual(periodRange('week', now, { start: '2026-12-14', weekDay: 1, weekHour: 0 }),
    { from: Date.UTC(2026, 11, 14) / 1000, to: now + 1 });
});

test('withoutItems takes Donator Packs out of item sales and purchases', () => {
  const entries = [
    { group: 'itemSales', amount: 1200, timestamp: 1, items: [{ id: 283, qty: 1, amount: 1000 }, { id: 7, qty: 2, amount: 200 }] },
    { group: 'itemSales', amount: 2000, timestamp: 2, items: [{ id: 283, qty: 2, amount: 2000 }] },
    { group: 'itemBuys', amount: 500, timestamp: 3, items: [{ id: 283, qty: 1, amount: 500 }] },
    { group: 'crimes', amount: 50, timestamp: 4, items: [] },
  ];
  const { entries: kept, removed } = withoutItems(entries, [283]);
  assert.deepEqual(kept.map((e) => [e.group, e.amount]), [['itemSales', 200], ['crimes', 50]]);
  assert.deepEqual(removed, { in: 3000, out: 500, qty: { in: 3, out: 1 } });
});

test('buckets totals by day or faction week, filling empty ones, with a running total', () => {
  const t = (d, h = 10) => Date.UTC(2026, 11, d, h) / 1000;
  const entries = [
    { group: 'crimes', amount: 100, timestamp: t(1) }, { group: 'itemBuys', amount: 300, timestamp: t(3) },
    { group: 'mugs', amount: 50, timestamp: t(8) }, { group: 'ignore', amount: 999, timestamp: t(8) },
  ];
  const range = { from: Date.UTC(2026, 11, 1) / 1000, to: Date.UTC(2026, 11, 9) / 1000 };
  const days = buckets(entries, range, 'day');
  assert.equal(days.length, 8);
  assert.deepEqual(days.slice(0, 3).map((d) => [d.net, d.total]), [[100, 100], [0, 100], [-300, -200]]);
  assert.deepEqual(days.slice(0, 3).map((d) => [d.totalIn, d.totalOut]), [[100, 0], [100, 0], [100, 300]]);
  const weeks = buckets(entries, range, 'week', { weekDay: 1, weekHour: 0 }); // Mondays: 30 Nov, 7 Dec
  assert.deepEqual(weeks.map((w) => [w.start, w.income, w.outgoings]),
    [[Date.UTC(2026, 10, 30) / 1000, 100, 300], [Date.UTC(2026, 11, 7) / 1000, 50, 0]]);
  assert.equal(autoBucket({ from: 0, to: 31 * 86400 }), 'day');
  assert.equal(autoBucket({ from: 0, to: 32 * 86400 }), 'week');
  assert.equal(autoBucket({ from: null, to: 90 * 86400 }, 0), 'week');
});
