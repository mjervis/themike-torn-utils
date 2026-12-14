// Decides what actually needs fetching from Torn, using what's already saved in the browser.
// Keeps repeat loads down to a handful of calls instead of ~50.
// Player-specific data (inventory, logs, sync state) is saved per player id, so two people
// sharing a browser never see each other's data.

import { STORES, meta } from './db.js';
import { INVENTORY_CATEGORIES, TornApiError } from './api.js';

export const TTL = {
  catalog: 15 * 60,          // market values move, but not minute to minute
  logTypes: 7 * 24 * 3600,   // practically static
  inventory: 60 * 60,        // Torn caches inventory for an hour per category anyway
  bazaar: 5 * 60,            // listings sell, so not for long; Update always re-reads it
  bars: 60,                  // energy and happy tick up every few minutes
};

// Re-read a little before the last sync point so logs written late aren't missed; ids de-duplicate.
const OVERLAP = 5 * 60;
const INCREMENTAL_MAX_PAGES = 50;

const nowSec = () => Math.floor(Date.now() / 1000);

/** Return a cached value if younger than ttl seconds, otherwise fetch and cache it. */
async function cached(db, key, ttl, fetcher, { force = false, now = nowSec() } = {}) {
  const hit = await meta.get(db, key);
  if (!force && hit && now - hit.at < ttl) return { value: hit.value, at: hit.at, fromCache: true };
  const value = await fetcher();
  await meta.set(db, key, { at: now, value });
  return { value, at: now, fromCache: false };
}

/** SHA-256 of the key, so we can remember which player a key belongs to without storing the key. */
export async function keyFingerprint(key) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return [...bytes.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The player a key belongs to; looked up once per key, then remembered. */
export async function identify(db, client, fingerprint) {
  const known = await meta.get(db, `player:${fingerprint}`);
  if (known) return { ...known, fromCache: true };
  const me = await client.me();
  await meta.set(db, `player:${fingerprint}`, me);
  return { ...me, fromCache: false };
}

export function loadCatalog(db, client, opts) {
  return cached(db, 'cache:catalog', TTL.catalog, () => client.items(), opts);
}

export function loadLogTypes(db, client, opts) {
  return cached(db, 'cache:logtypes', TTL.logTypes, () => client.logTypes(), opts);
}

export function loadGyms(db, client, opts) {
  return cached(db, 'cache:gyms', TTL.logTypes, () => client.gyms(), opts);
}

/** Full inventory: every category, shared with the pages that read only a few (see loadInventoryCategories). */
export function loadInventory(db, client, player, opts = {}) {
  return loadInventoryCategories(db, client, player, INVENTORY_CATEGORIES, opts);
}

/** Energy, happy and other bars, shared by the pages that need them; they change by the minute. */
export function loadBars(db, client, player, opts) {
  return cached(db, `cache:bars:${player}`, TTL.bars, () => client.bars(), opts);
}

export function loadBazaar(db, client, player, { force, now } = {}) {
  return cached(db, `cache:bazaar:${player}`, TTL.bazaar, () => client.bazaar(), { force, now });
}

// Inventory is saved per category so every page shares one read of each: the Inventory page reads
// them all, the Energy and Training pages only Drug, Energy Drink, Booster (and Candy).
const inventoryKey = (player, cat) => `cache:inventory:${player}:cat:${cat}`;
// Before v2 the full inventory was saved as one entry, and each page's categories as another.
const legacyInventoryKey = (player) => `cache:inventory:${player}`;

const combine = (entries) => ({
  value: { items: entries.flatMap((e) => e.value) },
  at: Math.min(...entries.map((e) => e.at)),
});

/**
 * Inventory for the given categories. Categories saved within the TTL (by any page) are reused;
 * only the rest are fetched, one request each, and saved for the other pages. `at` is when the
 * oldest of them was read.
 */
export async function loadInventoryCategories(db, client, player, categories, { force = false, onCategory, now = nowSec() } = {}) {
  const saved = await Promise.all(categories.map((cat) => meta.get(db, inventoryKey(player, cat))));
  const stale = categories.filter((cat, i) => force || !saved[i] || now - saved[i].at >= TTL.inventory);
  let rejected = 0;
  for (const [i, cat] of stale.entries()) {
    onCategory?.(cat, i + 1, stale.length);
    let items;
    try {
      ({ items } = await client.inventory({ categories: [cat], bypassCache: force }));
    } catch (err) {
      if (err.code !== 21) throw err;
      rejected++; // category no longer exists in Torn: save it as empty
      items = [];
    }
    const entry = { at: now, value: items };
    await meta.set(db, inventoryKey(player, cat), entry);
    saved[categories.indexOf(cat)] = entry;
  }
  if (stale.length && rejected === categories.length) throw new TornApiError(21, 'Torn rejected every inventory category');
  return { ...combine(saved), fromCache: !stale.length };
}

/**
 * The inventory saved for the given categories, without any API calls, or null if none is saved.
 * Falls back to an inventory saved before it was kept per category, filtered by `keep`.
 */
export async function savedInventory(db, player, categories = INVENTORY_CATEGORIES, { keep = () => true } = {}) {
  const saved = (await Promise.all(categories.map((cat) => meta.get(db, inventoryKey(player, cat))))).filter(Boolean);
  if (saved.length) return combine(saved);
  const legacy = await meta.get(db, legacyInventoryKey(player));
  return legacy ? { value: { items: legacy.value.items.filter(keep) }, at: legacy.at } : null;
}

// v2: the first release asked for every log type in one request, got nothing back from Torn and
// recorded that as a complete (empty) history. A new key version makes those types rescan.
const syncKey = (player, typeId) => `logsync:v2:${player}:${typeId}`;

async function syncStates(db, player, ids) {
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await meta.get(db, syncKey(player, id))])));
}

/**
 * Bring the saved log history up to date for the given log type ids and return every saved
 * log of those types for this player.
 *  - Types seen before: one combined incremental fetch of anything newer than the last sync.
 *  - New types: a backfill of up to `maxPages` pages (100 logs each), newest first.
 * With `since` (unix seconds), only logs from then on are needed: new types are read back to
 * `since` rather than as far as possible, types saved from a later point have the gap filled,
 * and only logs from `since` on are returned.
 */
export async function syncLogs(db, client, player, typeIds, { maxPages = 20, since, onProgress, now = nowSec() } = {}) {
  const ids = [...new Set(typeIds)];
  const states = await syncStates(db, player, ids);
  const known = ids.filter((id) => states[id]);
  const fresh = ids.filter((id) => !states[id]);
  let added = 0;

  if (known.length) {
    const from = Math.min(...known.map((id) => states[id].newest)) - OVERLAP;
    const logs = await client.logs(known, {
      from, maxPages: INCREMENTAL_MAX_PAGES,
      onPage: (n) => onProgress?.(`Checking for new logs… ${n}`),
    });
    added += await saveNew(db, player, logs);
    for (const id of known) states[id] = { ...states[id], newest: now };
  }

  // Saved only from after `since` (e.g. the week start moved earlier): read the missing stretch.
  const gap = since == null ? [] : known.filter((id) => !states[id].complete && states[id].oldest > since);
  if (gap.length) {
    const logs = await client.logs(gap, {
      from: since, to: Math.max(...gap.map((id) => states[id].oldest)), maxPages: INCREMENTAL_MAX_PAGES,
      onPage: (n) => onProgress?.(`Reading earlier logs… ${n}`),
    });
    added += await saveNew(db, player, logs);
    for (const id of gap) states[id] = { ...states[id], oldest: since };
  }

  if (fresh.length) {
    const logs = await client.logs(fresh, {
      from: since, maxPages,
      onPage: (n, p) => onProgress?.(`Reading log history… ${n} found (request ${p})`),
    });
    added += await saveNew(db, player, logs);
    const capped = logs.length >= maxPages * 100;
    const oldest = since != null && !capped ? since : logs.length ? Math.min(...logs.map((l) => l.timestamp)) : now;
    const complete = since == null && !capped;
    for (const id of fresh) states[id] = { newest: now, oldest, complete };
  }

  await db.putMany(STORES.meta, ids.map((id) => ({ key: syncKey(player, id), value: states[id] })));
  const saved = await savedLogs(db, player, ids);
  return { logs: since == null ? saved : saved.filter((l) => l.timestamp >= since), added };
}

/** Fetch further back in time for types whose history isn't complete yet. */
export async function backfillOlder(db, client, player, typeIds, { maxPages = 20, onProgress } = {}) {
  const ids = [...new Set(typeIds)];
  const states = await syncStates(db, player, ids);
  const todo = ids.filter((id) => states[id] && !states[id].complete);
  if (!todo.length) return { added: 0, complete: true, logs: await savedLogs(db, player, ids) };

  const to = Math.min(...todo.map((id) => states[id].oldest));
  const logs = await client.logs(todo, {
    to, maxPages,
    onPage: (n, p) => onProgress?.(`Reading older logs… ${n} found (request ${p})`),
  });
  const added = await saveNew(db, player, logs);
  const oldest = logs.length ? Math.min(...logs.map((l) => l.timestamp)) : to;
  const complete = logs.length < maxPages * 100;
  await db.putMany(STORES.meta, todo.map((id) => ({
    key: syncKey(player, id), value: { ...states[id], oldest: Math.min(oldest, states[id].oldest), complete },
  })));
  return { added, complete, logs: await savedLogs(db, player, ids) };
}

async function saveNew(db, player, logs) {
  if (!logs.length) return 0;
  const existing = new Set((await db.getAll(STORES.logs)).map((l) => l.id));
  const fresh = logs.filter((l) => !existing.has(l.id))
    .map((l) => ({ id: l.id, player, timestamp: l.timestamp, details: l.details, data: l.data }));
  await db.putMany(STORES.logs, fresh);
  return fresh.length;
}

export async function savedLogs(db, player, typeIds) {
  const wanted = new Set(typeIds);
  return (await db.getAll(STORES.logs))
    .filter((l) => l.player === player && wanted.has(l.details?.id))
    .sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Oldest log date saved for the given types, whether every type's history is complete, and when
 * the least recently synced type was last brought up to date.
 */
export async function historyCoverage(db, player, typeIds) {
  const states = Object.values(await syncStates(db, player, typeIds));
  const present = states.filter(Boolean);
  const partial = present.filter((s) => !s.complete);
  return {
    oldest: present.length ? Math.min(...present.map((s) => s.oldest)) : null,
    // Every type's logs are all saved from here on (null when every type's history is complete).
    completeFrom: partial.length ? Math.max(...partial.map((s) => s.oldest)) : null,
    newest: present.length ? Math.min(...present.map((s) => s.newest)) : null,
    complete: present.length > 0 && present.length === typeIds.length && present.every((s) => s.complete),
  };
}

// ---------- snapshots ----------

export async function savedSnapshots(db, player) {
  return (await db.getAll(STORES.snapshots)).filter((s) => s.player === player);
}

export async function saveSnapshotFor(db, player, snap) {
  const row = { ...snap, player, key: `${player}:${snap.date}` };
  await db.putMany(STORES.snapshots, [row]);
  return row;
}
