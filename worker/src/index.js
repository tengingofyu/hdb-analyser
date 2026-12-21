// hdb-analyser Cloudflare Worker (deployed as hdb-schools-parity)
//
// One route: GET /search — authenticated proxy for OneMap's elastic/search
// geocoder (see the /search section below for the full contract).
//
// History: this Worker originally proxied OneMap's private School Query API
// (GET /?postalcode=&hbn=, plus /_stats). OneMap closed that API to website
// sessions only (2026-11), and the app switched to linking to OneMap
// SchoolQuery instead, so the schools route and its stats were removed.
//
// Anything other than GET /search (and its CORS preflight) returns 404.

const ALLOWED_ORIGIN = 'https://tengingofyu.github.io';
const UPSTREAM_TIMEOUT_MS = 10_000;

// Per-IP rate limit. CORS lock stops browser abuse from other origins, but any
// scripted caller can spoof Origin, so we still need an origin-independent
// abuse control. 30 req/min per IP is generous for a legit page user (a real
// search only fires 1 lookup per postal change) and hard-blocks scraping runs.
const RATE_LIMIT_PER_MINUTE = 30;
const RATE_LIMIT_WINDOW_SECONDS = 60;

// Daily counters (search_requests, search_upstream) are kept in the Cache API
// for this many days; /search uses them for its daily upstream cap.
const STATS_RETENTION_DAYS = 8;

function corsHeaders() {
  return {
    'access-control-allow-origin': ALLOWED_ORIGIN,
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-max-age': '86400',
    'vary': 'Origin',
  };
}

function jsonResponse(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...corsHeaders(),
      ...extra,
    },
  });
}

function errorResponse(code, message, status) {
  return jsonResponse(status, { error: code, message });
}

function utcDateKey(d = new Date()) {
  // YYYY-MM-DD in UTC. Keys change atomically at UTC midnight, giving the
  // circuit breaker its natural daily reset.
  return d.toISOString().slice(0, 10);
}

// Server-side Origin/Referer check. Complements the ACAO lock: a browser at
// any origin other than ours can't READ our response, but a scripted caller
// with spoofed CORS still could. Requiring a matching Origin OR Referer header
// filters casual (non-browser) traffic without breaking any real user. Spoofing
// is trivial for a determined attacker — this is a rung, not a fence.
function originAllowed(request) {
  const origin = request.headers.get('origin') || '';
  const referer = request.headers.get('referer') || '';
  if (origin === ALLOWED_ORIGIN) return true;
  if (referer && referer.startsWith(ALLOWED_ORIGIN + '/')) return true;
  // Preflight: browsers send Origin on OPTIONS too. If it matches, allow.
  // If not, block preflight so cross-origin fetch never even attempts the GET.
  return false;
}

// Coarse per-IP rate limit backed by the Cache API. Not atomically-correct —
// two requests inside a sub-second window can both read the same count and
// each increment to N+1 — but that's fine for abuse control. Under legitimate
// load the counter still reflects roughly-current traffic; under an attack
// the counter crosses the limit within a few requests and stays over it.
async function checkRateLimit(ip, ctx) {
  if (!ip) return { ok: true, count: 0 }; // no IP header (unusual but possible)
  const key = new Request(
    `https://ratelimit.internal/ip/${encodeURIComponent(ip)}`,
    { method: 'GET' }
  );
  const cache = caches.default;
  const cached = await cache.match(key);
  let count = 0;
  if (cached) {
    try { count = parseInt(await cached.text(), 10) || 0; } catch(e) {}
  }
  if (count >= RATE_LIMIT_PER_MINUTE) {
    return { ok: false, count };
  }
  const next = count + 1;
  const cachedResp = new Response(String(next), {
    headers: { 'cache-control': `public, max-age=${RATE_LIMIT_WINDOW_SECONDS}` },
  });
  ctx.waitUntil(cache.put(key, cachedResp));
  return { ok: true, count: next };
}

// Daily counters (requests, upstream_misses) keyed by UTC date, stored in the
// Cache API for STATS_RETENTION_DAYS. Same race semantics as the rate limiter —
// best-effort under concurrent load, but plenty accurate for a soft cap and for
// end-of-day reporting.
function counterKey(kind, date) {
  return new Request(`https://stats.internal/day/${date}/${kind}`, { method: 'GET' });
}

async function readCounter(kind, date) {
  const cached = await caches.default.match(counterKey(kind, date));
  if (!cached) return 0;
  try { return parseInt(await cached.text(), 10) || 0; } catch (e) { return 0; }
}

async function bumpCounter(kind, date, ctx, delta = 1) {
  const current = await readCounter(kind, date);
  const next = current + delta;
  const resp = new Response(String(next), {
    headers: { 'cache-control': `public, max-age=${STATS_RETENTION_DAYS * 86400}` },
  });
  ctx.waitUntil(caches.default.put(counterKey(kind, date), resp));
  return next;
}

// ── /search: authenticated OneMap geocoder proxy ───────────────────────────
//
// OneMap's elastic/search started returning 401 without a token (Dec 2026).
// The page can't hold a token (public repo), so the Worker logs in with the
// ONEMAP_EMAIL / ONEMAP_PASSWORD secrets, keeps the JWT in module scope, and
// forwards the search. OneMap's JSON is returned byte-for-byte so the client's
// parsing (results[0].BLK_NO / ROAD_NAME / LATITUDE / LONGITUDE) is unchanged.
//
//   GET /search?searchVal=141095
//   200  OneMap body verbatim  { found, totalNumPages, pageNum, results: [...] }
//   400  { error: "bad_search" }
//   403  forbidden_origin (no CORS headers at all)
//   429  rate_limited (shared per-IP limiter with the schools route)
//   502  { error: "upstream_status" | "upstream_timeout" | "upstream_error" |
//          "upstream_bad_json" | "auth_failed", upstream_status? }
//   503  { error: "daily_upstream_cap" } | { error: "not_configured" }
//
// Token and credentials are never logged and never appear in any response body.
const SEARCH_URL         = 'https://www.onemap.gov.sg/api/common/elastic/search';
const TOKEN_URL          = 'https://www.onemap.gov.sg/api/auth/post/getToken';
const TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;   // refresh when < 10 min left
const SEARCH_CACHE_TTL_SECONDS = 24 * 60 * 60;
const SEARCH_DAILY_UPSTREAM_CAP = 5_000;
// 6-digit postal, or a short address string from a fixed character set.
const SEARCH_VAL_RE = /^(?:\d{6}|[A-Za-z0-9 #\-\/.,]{1,60})$/;

// Module-scope token cache: survives across requests within one isolate.
// tokenPromise de-duplicates concurrent refreshes.
let tokenCache = { token: null, expMs: 0 };
let tokenPromise = null;

function jwtExpMs(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const exp = JSON.parse(atob(part + '='.repeat((4 - part.length % 4) % 4))).exp;
    return typeof exp === 'number' ? exp * 1000 : 0;
  } catch (e) { return 0; }
}

async function fetchNewToken(env) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify({ email: env.ONEMAP_EMAIL, password: env.ONEMAP_PASSWORD }),
  });
  if (!r.ok) {
    const err = new Error('getToken failed'); err.upstreamStatus = r.status; throw err;
  }
  const j = await r.json();
  if (!j || typeof j.access_token !== 'string') {
    const err = new Error('getToken returned no access_token'); err.upstreamStatus = r.status; throw err;
  }
  // Prefer the JWT's own exp; fall back to OneMap's expiry_timestamp (seconds).
  const expMs = jwtExpMs(j.access_token) || (Number(j.expiry_timestamp) * 1000) || 0;
  tokenCache = { token: j.access_token, expMs };
  return j.access_token;
}

async function getToken(env, { force = false } = {}) {
  if (!force && tokenCache.token && tokenCache.expMs - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return tokenCache.token;
  }
  if (!tokenPromise) {
    tokenPromise = fetchNewToken(env).finally(() => { tokenPromise = null; });
  }
  return tokenPromise;
}

function searchUpstream(searchVal, token, signal) {
  const url = `${SEARCH_URL}?searchVal=${encodeURIComponent(searchVal)}&returnGeom=Y&getAddrDetails=Y&pageNum=1`;
  return fetch(url, {
    headers: { 'Authorization': token, 'Accept': 'application/json', 'User-Agent': 'hdb-analyser-worker/1' },
    signal,
  });
}

async function handleSearch(request, env, ctx, url) {
  if (!originAllowed(request)) {
    // Deliberately no CORS headers: a foreign origin gets nothing it can read.
    return new Response(JSON.stringify({ error: 'forbidden_origin' }), {
      status: 403, headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  const today = utcDateKey();
  ctx.waitUntil(bumpCounter('search_requests', today, ctx));

  const searchVal = (url.searchParams.get('searchVal') || '').trim();
  if (!SEARCH_VAL_RE.test(searchVal) || !/[A-Za-z0-9]/.test(searchVal) ||
      (/^\d+$/.test(searchVal) && searchVal.length !== 6)) {
    return errorResponse('bad_search', 'searchVal must be a 6-digit postal or a short address (<=60 chars of A-Z 0-9 space # - / . ,)', 400);
  }
  if (!env.ONEMAP_EMAIL || !env.ONEMAP_PASSWORD) {
    return errorResponse('not_configured', 'Search is not configured', 503);
  }

  const ip = request.headers.get('cf-connecting-ip') || '';
  const rl = await checkRateLimit(ip, ctx);
  if (!rl.ok) {
    const resp = errorResponse('rate_limited', `Rate limit exceeded (${RATE_LIMIT_PER_MINUTE}/min per IP)`, 429);
    resp.headers.set('retry-after', String(RATE_LIMIT_WINDOW_SECONDS));
    return resp;
  }

  const cacheKey = new Request(`https://cache.internal/search?v=${encodeURIComponent(searchVal.toUpperCase())}`, { method: 'GET' });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set('x-cache', 'HIT');
    for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
    return new Response(cached.body, { status: 200, headers });
  }

  if (await readCounter('search_upstream', today) >= SEARCH_DAILY_UPSTREAM_CAP) {
    return errorResponse('daily_upstream_cap', `Daily search cap reached (${SEARCH_DAILY_UPSTREAM_CAP}).`, 503);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream;
  try {
    let token = await getToken(env);
    ctx.waitUntil(bumpCounter('search_upstream', today, ctx));
    upstream = await searchUpstream(searchVal, token, controller.signal);
    if (upstream.status === 401) {
      // Token revoked/expired early: refresh once and retry once.
      token = await getToken(env, { force: true });
      upstream = await searchUpstream(searchVal, token, controller.signal);
    }
  } catch (e) {
    clearTimeout(timer);
    if (e.upstreamStatus !== undefined) {
      return jsonResponse(502, { error: 'auth_failed', upstream_status: e.upstreamStatus });
    }
    return jsonResponse(502, { error: e.name === 'AbortError' ? 'upstream_timeout' : 'upstream_error' });
  }
  clearTimeout(timer);

  if (!upstream.ok) {
    return jsonResponse(502, { error: 'upstream_status', upstream_status: upstream.status });
  }
  const text = await upstream.text();
  let payload;
  try { payload = JSON.parse(text); } catch (e) {
    return jsonResponse(502, { error: 'upstream_bad_json', upstream_status: upstream.status });
  }
  if (!payload || !Array.isArray(payload.results)) {
    return jsonResponse(502, { error: 'upstream_shape', upstream_status: upstream.status });
  }

  const response = new Response(text, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...corsHeaders(),
      'cache-control': `public, max-age=${SEARCH_CACHE_TTL_SECONDS}`,
      'x-cache': 'MISS',
    },
  });
  // Cache only real hits; an empty result could be transient upstream weirdness.
  if (payload.results.length > 0) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/search') {
      if (request.method === 'GET') return handleSearch(request, env, ctx, url);
      // Preflight: answer for our origin only. (The app's GET is a simple
      // request and needs none, but a browser may still send one.)
      if (request.method === 'OPTIONS') {
        if (!originAllowed(request)) {
          return new Response(JSON.stringify({ error: 'forbidden_origin' }), {
            status: 403, headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        return new Response(null, {
          status: 204,
          headers: { ...corsHeaders(), 'access-control-allow-headers': request.headers.get('access-control-request-headers') || '' },
        });
      }
      return errorResponse('method_not_allowed', 'Only GET and OPTIONS are supported', 405);
    }
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404, headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  },
};
