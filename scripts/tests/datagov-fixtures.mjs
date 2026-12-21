// datagov-fixtures.mjs — frozen data.gov.sg resale data + frozen clock for local tests.
//
// Why: the app reads LIVE resale transactions (sort=month desc, client-side
// cutoff = "now" − monthsBack). As months pass, the 12-month windows behind
// the harness assertions drift and tests fail on market data, not code.
//
// How: every page created on the browser gets
//   1. a clock frozen at AS_OF (Date/Date.now shifted; timers unaffected), and
//   2. request interception for data.gov.sg datastore_search: the request is
//      answered from a committed fixture holding the REAL rows for that
//      filter set, as they stood at AS_OF (rows with month > AS_OF dropped),
//      then sorted/paginated exactly like the live endpoint.
//
// The fixture is a recording of live data.gov.sg rows made on RECORDED_ON.
// Rows are never edited; only the month <= AS_OF cut is applied. (Caveat:
// transactions registered late for months <= AS_OF that only appeared after
// AS_OF are included — the data is "as of AS_OF's months", recorded later.)
//
// Record / refresh (live network, slow, rate-limited):
//   RECORD_FIXTURES=1 node tests/<suite>.mjs
// Replay (default): no data.gov.sg traffic; a filter set with no recording
// is a hard failure, reported by assertNoMissingFixtures().

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AS_OF = '2026-07-30T12:00:00+08:00';   // date the harness assertions were written
export const RECORDED_ON = '2026-12-21';
const AS_OF_MONTH = '2026-07';
const LOWEST_MONTH = '2022-07';                     // AS_OF − 48 months: covers every monthsBack option (≤36) + widening
const DATASET = 'd_8b84c4ee58e3cfc0ece0d773c8ca6abc';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_FILE = path.join(HERE, 'fixtures', `datagov-hdb-resale_recorded-${RECORDED_ON}_asof-${AS_OF_MONTH}.json.gz`);

const RECORD = process.env.RECORD_FIXTURES === '1';
let store = null;          // { meta, sets: { [canonicalFilters]: rows[] } }
let dirty = false;
const missing = new Set();

function loadStore() {
  if (store) return store;
  if (fs.existsSync(FIXTURE_FILE)) store = JSON.parse(zlib.gunzipSync(fs.readFileSync(FIXTURE_FILE)).toString('utf8'));
  else store = { meta: { dataset: DATASET, recorded_on: RECORDED_ON, as_of: AS_OF, months: [LOWEST_MONTH, AS_OF_MONTH] }, sets: {} };
  return store;
}

function saveStore() {
  if (!dirty) return;
  fs.mkdirSync(path.dirname(FIXTURE_FILE), { recursive: true });
  // Stable key order so re-recording produces minimal diffs.
  const sets = Object.fromEntries(Object.keys(store.sets).sort().map(k => [k, store.sets[k]]));
  fs.writeFileSync(FIXTURE_FILE, zlib.gzipSync(JSON.stringify({ meta: store.meta, sets }), { level: 9 }));
  dirty = false;
}

function canonicalFilters(raw) {
  if (!raw) return '{}';
  const f = JSON.parse(raw);
  return JSON.stringify(Object.fromEntries(Object.keys(f).sort().map(k => [k, f[k]])));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Pull every row for a filter set from the live endpoint, newest first, down to
// LOWEST_MONTH. Keeps only months in [LOWEST_MONTH, AS_OF_MONTH].
async function recordSet(filtersKey) {
  const rows = [];
  let offset = 0;
  const limit = 1000;
  for (;;) {
    let url = `https://data.gov.sg/api/action/datastore_search?resource_id=${DATASET}&limit=${limit}&offset=${offset}&sort=month%20desc`;
    if (filtersKey !== '{}') url += `&filters=${encodeURIComponent(filtersKey)}`;
    let json;
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url);
      json = await r.json().catch(() => null);
      if (json?.result?.records) break;
      if (attempt >= 6) throw new Error(`record failed for ${filtersKey}: ${JSON.stringify(json).slice(0, 200)}`);
      await sleep(10000 * (attempt + 1));            // 429 / TOO_MANY_REQUESTS backoff
    }
    const recs = json.result.records;
    for (const r of recs) if (r.month >= LOWEST_MONTH && r.month <= AS_OF_MONTH) rows.push(r);
    if (recs.length < limit || recs[recs.length - 1].month < LOWEST_MONTH) break;
    offset += limit;
    await sleep(1500);
  }
  return rows;
}

async function answer(url) {
  const u = new URL(url);
  const key = canonicalFilters(u.searchParams.get('filters'));
  const s = loadStore();
  if (!s.sets[key]) {
    if (!RECORD) { missing.add(key); return { status: 500, body: { success: false, error: `FIXTURE MISSING for filters ${key}` } }; }
    s.sets[key] = await recordSet(key);
    dirty = true;
    saveStore();
  }
  const limit = +u.searchParams.get('limit') || 100;
  const offset = +u.searchParams.get('offset') || 0;
  const rows = s.sets[key];                         // stored newest-first, month <= AS_OF_MONTH
  return { status: 200, body: { success: true, result: { resource_id: DATASET, limit, offset, total: rows.length, records: rows.slice(offset, offset + limit) } } };
}

// Install on every page the browser creates from now on (wraps newPage, like local-origin.mjs).
export function useFrozenDataGov(browser) {
  const asOfMs = Date.parse(AS_OF);
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await page.evaluateOnNewDocument((t) => {
      const Real = Date, shift = t - Real.now();
      class FrozenDate extends Real {
        constructor(...a) { if (a.length === 0) super(Real.now() + shift); else super(...a); }
        static now() { return Real.now() + shift; }
      }
      globalThis.Date = FrozenDate;
    }, asOfMs);
    await page.setRequestInterception(true);
    page.on('request', async req => {
      if (req.isInterceptResolutionHandled()) return;
      if (!/^https:\/\/data\.gov\.sg\/api\/action\/datastore_search\?/.test(req.url())) return req.continue();
      try {
        const { status, body } = await answer(req.url());
        await req.respond({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
      } catch (e) {
        await req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false, error: String(e.message || e) }) });
      }
    });
    return page;
  };
}

// Call at the end of a suite: a replay that needed an unrecorded filter set is a failure.
export function assertNoMissingFixtures() {
  if (!missing.size) return true;
  console.log(`\n✘ ${missing.size} data.gov.sg filter set(s) have no fixture (run with RECORD_FIXTURES=1):`);
  for (const k of missing) console.log('   ' + k);
  return false;
}
