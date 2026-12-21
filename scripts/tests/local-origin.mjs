// local-origin.mjs — lets local harness runs reach the Worker.
//
// The Worker's server-side gate only accepts requests whose Origin (or
// Referer) is the Pages origin. A local build served from localhost:8765
// sends Origin: http://localhost:8765 and gets 403 — which, since postal
// geocoding moved behind the Worker (/search), would fail every case.
//
// For localhost targets only, every new page sends the Pages Origin.
// Pair with --disable-web-security so the page can read the response
// (the Worker's ACAO names the Pages origin, not localhost). Prod runs
// (prod-verify) never use this: they are already on the real origin.
export const PAGES_ORIGIN = 'https://tengingofyu.github.io';

export function usePagesOriginForLocal(browser, url) {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) return;
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await page.setExtraHTTPHeaders({ origin: PAGES_ORIGIN });
    return page;
  };
}
