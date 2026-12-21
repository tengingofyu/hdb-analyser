// live-smoke.mjs — REPORT-ONLY smoke run against LIVE data.gov.sg and the real clock.
//
// The gating harness runs on frozen fixtures (datagov-fixtures.mjs), so it can't see
// market drift or a data.gov.sg / Worker outage. This script drives a few real postals
// with no fixtures and prints what the app does today, next to what the frozen
// harness asserts. It NEVER fails: exit code is always 0. Read the output, don't gate on it.
//
//   node tests/live-smoke.mjs                      # local build at localhost:8765
//   URL=https://tengingofyu.github.io/hdb-analyser/ node tests/live-smoke.mjs

import puppeteer from 'puppeteer-core';
import { usePagesOriginForLocal } from './local-origin.mjs';

const URL = process.env.URL || 'http://localhost:8765/index.html';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const CASES = [
  { postal: '650118', flatType: '4 ROOM', floor: 10, frozenExpect: 'block 118 BT BATOK WEST AVE 6 has 4 ROOM sales in the 12-month window (exact-match 1.2)' },
  { postal: '560472', flatType: '4 ROOM', floor: 10, frozenExpect: 'regression estimate on block 472 (regression A1, prod 2.3 accepts either state)' },
  { postal: '560201', flatType: '3 ROOM', floor: 10, frozenExpect: 'sparse block → trend widens 12→24 months (regression B3)' },
  { postal: '141095', flatType: '3 ROOM', floor: 10, frozenExpect: '(not in frozen harness) Block 95 Dawson Rd resolves via Worker /search' },
];

let browser;
try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-web-security'] });
  usePagesOriginForLocal(browser, URL);
  console.log(`LIVE SMOKE (report-only) · ${new Date().toISOString().slice(0, 10)} · ${URL}\n`);
  for (const c of CASES) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
      await page.goto(URL, { waitUntil: 'networkidle2', timeout: 30000 });
      await page.type('#postal', c.postal);
      await page.select('#quick_flat_type', c.flatType);
      await page.type('#quick_floor', String(c.floor));
      await page.click('#quickBtn');
      await page.waitForFunction(() => document.getElementById('quickResult')?.style.display !== 'none'
        || /not found|has no/i.test(document.getElementById('resolved-tag')?.textContent || ''), { timeout: 60000 });
      const s = await page.evaluate(() => ({
        resolved: document.getElementById('resolved-tag')?.innerText.replace(/\s+/g, ' ').trim(),
        source: document.getElementById('qr-source')?.textContent?.trim(),
        hero: document.getElementById('qr-hero-price')?.textContent?.trim(),
        range: document.getElementById('qr-hero-range')?.textContent?.trim(),
      }));
      console.log(`■ ${c.postal} ${c.flatType} f${c.floor}`);
      console.log(`    resolved : ${s.resolved}`);
      console.log(`    pool     : ${s.source || '-'}`);
      console.log(`    hero     : ${s.hero || '-'} ${s.range ? '· ' + s.range : ''}`);
      console.log(`    frozen harness expects: ${c.frozenExpect}`);
      if (errors.length) console.log(`    page errors: ${errors.join(' | ')}`);
    } catch (e) {
      console.log(`■ ${c.postal}: could not complete (${e.message.split('\n')[0]})`);
    }
    await page.close();
  }
} catch (e) {
  console.log(`live smoke could not run: ${e.message}`);
} finally {
  if (browser) await browser.close();
  console.log('\n(report-only: exit 0 regardless)');
  process.exit(0);
}
