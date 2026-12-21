# hdb-analyser Worker (`hdb-schools-parity`)

A Cloudflare Worker (free tier) with one route: an authenticated proxy for OneMap's
`elastic/search` geocoder. The app turns a postal code into a block, street and
coordinates through it.

OneMap's search has required an auth token since December 2026. The page is public,
so it can't hold one. The Worker logs in with two Worker secrets, keeps the token in
memory, and returns OneMap's JSON unchanged.

The Worker name is historical. It used to proxy OneMap's private School Query API.
OneMap restricted that API to website sessions (2026-11), the app switched to linking
to OneMap SchoolQuery, and the schools route was removed.

## Endpoint

```
GET https://hdb-schools-parity.hdb-analyser.workers.dev/search?searchVal=<value>
```

- `searchVal`: a 6-digit postal code, or an address of up to 60 characters from
  `A-Z a-z 0-9 space # - / . ,`. An all-digit value must be exactly 6 digits.
- The Worker adds `returnGeom=Y&getAddrDetails=Y&pageNum=1` and sends the token in
  an `Authorization` header.
- `200`: OneMap's body byte-for-byte: `{ found, totalNumPages, pageNum, results: [{ BLK_NO, ROAD_NAME, POSTAL, LATITUDE, LONGITUDE, ... }] }`.

| HTTP | `error` | when |
|---|---|---|
| 400 | `bad_search` | `searchVal` fails validation |
| 403 | `forbidden_origin` | `Origin`/`Referer` is not the Pages origin. No CORS headers are sent. |
| 404 | `not_found` | any path other than `/search` |
| 405 | `method_not_allowed` | not GET or OPTIONS |
| 429 | `rate_limited` | more than 30 requests/min from one IP (`Retry-After: 60`) |
| 502 | `auth_failed` | getToken failed (`upstream_status` included) |
| 502 | `upstream_status` / `upstream_timeout` / `upstream_error` / `upstream_bad_json` / `upstream_shape` | OneMap search failed |
| 503 | `daily_upstream_cap` / `not_configured` | 5,000 upstream calls a UTC day reached / secrets missing |

## Token

- Secrets: `ONEMAP_EMAIL`, `ONEMAP_PASSWORD`. Set them with `npx wrangler secret put <NAME>`
  and type the value at the hidden prompt. Never put them in the repo, logs or chat.
- The token is cached in module scope and fetched again when under 10 minutes remain.
  A 401 from search forces a fresh login and one retry.
- The token and credentials never appear in a response body or log.

## Caching and limits

- Successful searches with at least one result are cached for 24 h in the Cache API,
  keyed by the upper-cased `searchVal` (`x-cache: HIT | MISS`). Errors and empty
  results are never cached.
- 30 requests/min per IP (`cf-connecting-ip`); 5,000 upstream calls per UTC day.

## CORS

`Access-Control-Allow-Origin: https://tengingofyu.github.io` only. Local harness runs
send that origin through `scripts/tests/local-origin.mjs`.

## Deploy

```
cd worker
npm install
npx wrangler deploy
```

(After `npx wrangler login`, or with `CLOUDFLARE_API_TOKEN` set.)
