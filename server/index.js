'use strict';

const express = require('express');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3001;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

// Tankerkönig = official MTS-K source for German petrol prices (E5/E10/Diesel).
// Get a free key at https://creativecommons.tankerkoenig.de and set it as an
// env var on the proxy service. The public demo key returns real station
// locations but fixed demo prices, so it only proves connectivity.
const TANKERKOENIG_API_KEY =
  process.env.TANKERKOENIG_API_KEY || '00000000-0000-0000-0000-000000000002';
const TANKERKOENIG_DEMO_KEY = '00000000-0000-0000-0000-000000000002';

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Response caching ─────────────────────────────────────────────────────────
//
// Cloudflare sits in front of Render, so `s-maxage` lets it answer repeats
// without touching the origin at all — which also hides the free tier's cold
// start on those paths. `max-age` lets the browser skip the ~300 ms round trip
// entirely when a user flips between radii or tabs.
//
// The windows are shorter than the server-side caches on purpose: those can be
// invalidated by a refresh, an HTTP cache cannot.
const CACHE_CONTROL = {
  '/stations': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
  '/geocode': 'public, max-age=3600, s-maxage=86400',
  '/prices': 'public, max-age=120, s-maxage=300, stale-while-revalidate=900',
};

app.use((req, res, next) => {
  const policy = CACHE_CONTROL[req.path];
  if (policy) res.setHeader('Cache-Control', policy);
  else res.setHeader('Cache-Control', 'no-store');
  next();
});

// Shrinks the JSON payloads, which run to tens of kB at a 50 km radius.
try {
  app.use(require('compression')());
} catch {
  console.warn('[server] compression not installed — responses are sent uncompressed');
}

// ── Rate limit ───────────────────────────────────────────────────────────────
//
// The proxy is unauthenticated and fans out to third parties who each impose
// their own limits — Nominatim allows one request a second, and a single
// visitor typing in the search field can outpace that on their own. A fixed
// window per client keeps one caller from spending everyone's budget.

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 120;
const rateBuckets = new Map();

function clientKey(req) {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = clientKey(req);
  const bucket = rateBuckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else if (bucket.count >= RATE_LIMIT_MAX) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).json({ error: 'too many requests' });
  } else {
    bucket.count++;
  }

  // Sweep expired buckets so the map cannot grow without bound
  if (rateBuckets.size > 5000) {
    for (const [k, b] of rateBuckets) if (now >= b.resetAt) rateBuckets.delete(k);
  }
  next();
}

app.use(rateLimit);

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parsePrice(text) {
  if (!text) return null;
  const m = String(text).replace(/,/g, '.').match(/(\d+\.\d{2,4})/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return n >= 0.5 && n <= 5.0 ? n : null;
}

// ── gibgas.de (CNG-specific, ~90%+ price coverage) ───────────────────────────
// Uses their internal server.php?gimme=radius_pois API
function parseGibgasData(data) {
  if (!data?.vector || !data?.pois) return [];
  return data.vector.flatMap((id) => {
    const poi = data.pois[id];
    if (!poi?.lat || !poi?.lng || !poi?.info) return [];

    // Detect "Out of Order" status
    const isOutOfOrder = /außer betrieb|störung|defekt|geschlossen|no service/i.test(poi.info);

    const pm = poi.info.match(/<span class="preis">([\d,]+)\s*€\/kg<\/span>/);
    const price = pm ? parsePrice(pm[1]) : null;

    const dm = poi.info.match(/<span class="preisvon">([\d.]+)<\/span>/);
    return [{
      lat: parseFloat(poi.lat),
      lng: parseFloat(poi.lng),
      price,
      priceDate: dm?.[1] ?? null,
      status: isOutOfOrder ? 'out_of_order' : 'active',
      source: 'gibgas'
    }];
  });
}

// ── Bounded in-memory cache ──────────────────────────────────────────────────
// Insertion-ordered Map: the first key is the oldest, so eviction is O(1).
const MAX_CACHE_ENTRIES = 500;

function cacheSet(map, key, data) {
  map.delete(key); // re-insert so the key moves to the end
  map.set(key, { ts: Date.now(), data });
  while (map.size > MAX_CACHE_ENTRIES) map.delete(map.keys().next().value);
}

/** Returns { data, stale } or null when the key was never cached. */
function cacheGet(map, key, ttlMs) {
  const entry = map.get(key);
  if (!entry) return null;
  return { data: entry.data, stale: Date.now() - entry.ts > ttlMs };
}

// ── In-memory cache for /prices (TTL: 15 min) ────────────────────────────────
const priceCache = new Map();
const PRICE_CACHE_TTL = 15 * 60 * 1000;

// benzinType belongs in the key: E5, E10 and diesel are different products at
// different prices, so leaving it out made the grades collide — whichever was
// requested first was served to all of them for the next 15 minutes.
function priceCacheKey(lat, lon, r, fuel, benzinType) {
  const grade = normalizeFuel(fuel) === 'benzin' ? `_${benzinType ?? 'e5'}` : '';
  return `${fuel}${grade}_${Number(lat).toFixed(2)}_${Number(lon).toFixed(2)}_${Math.round(r)}`;
}

function readPriceCache(lat, lon, r, fuel, benzinType) {
  const hit = cacheGet(priceCache, priceCacheKey(lat, lon, r, fuel, benzinType), PRICE_CACHE_TTL);
  return hit && !hit.stale ? hit.data : null;
}

function writePriceCache(lat, lon, r, fuel, benzinType, data) {
  cacheSet(priceCache, priceCacheKey(lat, lon, r, fuel, benzinType), data);
}

// ── Station discovery via Overpass (OSM) ─────────────────────────────────────
//
// Overpass is a free public service that regularly returns 504 under load. The
// app used to call it straight from the browser, so an Overpass outage meant an
// empty station list for every user. Routing it through here lets one warm
// cache serve everyone, and stale data is served indefinitely while Overpass is
// down — OSM station data changes on a scale of months, not minutes.

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.osm.jp/api/interpreter',
  'https://overpass.openstreetmap.ru/api/interpreter',
];

const stationCache = new Map();
const STATION_CACHE_TTL = 24 * 60 * 60 * 1000;
const OVERPASS_MIRROR_TIMEOUT_MS = 12_000;
const OVERPASS_TOTAL_BUDGET_MS = 26_000;
// How long a request waits for live data before answering from the snapshot
const OVERPASS_GRACE_MS = 4_000;

// Last-resort dataset: a snapshot of OSM fuel:cng stations for DE/AT/CH,
// refreshed by `npm run seed`. It guarantees the app returns stations even on
// a cold start while every Overpass mirror is down.
let osmSeed = {};
try {
  osmSeed = require('./osm-seed.json');
} catch {
  console.warn('[stations] no osm-seed.json bundled — cold starts depend on Overpass');
}

function seedStations(lat, lon, radiusKm, fuel) {
  const list = osmSeed?.[fuel];
  if (!Array.isArray(list)) return [];
  return list
    .filter((s) => haversineKm(Number(lat), Number(lon), s.lat, s.lng) <= radiusKm)
    .map((s) => ({ ...s, fuel }));
}

function overpassFuelFilter(fuel) {
  return normalizeFuel(fuel) === 'benzin' ? '["fuel:octane_95"="yes"]' : '["fuel:cng"="yes"]';
}

function parseOverpassElements(elements, fuel) {
  if (!Array.isArray(elements)) return [];
  return elements.flatMap((el) => {
    const t = el.tags ?? {};
    const lat = el.type === 'node' ? el.lat : el.center?.lat;
    const lng = el.type === 'node' ? el.lon : el.center?.lon;
    if (lat == null || lng == null) return [];
    return [{
      id: `osm-${el.type}-${el.id}`,
      name: t.name ?? t.brand ?? t.operator ?? null,
      address: [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' '),
      city: t['addr:city'] ?? t['addr:town'] ?? t['addr:village'] ?? '',
      lat,
      lng,
      openingHours: t['opening_hours'] ?? null,
      fuel: normalizeFuel(fuel),
    }];
  });
}

async function queryOverpass(lat, lon, radiusKm, fuel) {
  const filter = overpassFuelFilter(fuel);
  const around = `(around:${Math.round(radiusKm * 1000)},${lat},${lon})`;
  const q =
    '[out:json][timeout:30];' +
    `(node["amenity"="fuel"]${filter}${around};` +
    `way["amenity"="fuel"]${filter}${around};` +
    `relation["amenity"="fuel"]${filter}${around};);` +
    'out center tags;';

  let lastErr;
  const deadline = Date.now() + OVERPASS_TOTAL_BUDGET_MS;
  // Sequential, not parallel: mirrors are a shared free resource. A per-mirror
  // timeout plus an overall budget keeps a full sweep bounded, because trying
  // five dead mirrors at 25 s each would outlast any client timeout.
  for (const mirror of OVERPASS_MIRRORS) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const { data } = await axios.get(mirror, {
        params: { data: q },
        timeout: Math.min(OVERPASS_MIRROR_TIMEOUT_MS, remaining),
        headers: { 'User-Agent': 'cng-proxy/2.0 (station discovery)' },
      });
      if (!data || !Array.isArray(data.elements)) throw new Error('invalid Overpass payload');
      return parseOverpassElements(data.elements, fuel);
    } catch (err) {
      lastErr = err;
      console.error(`[stations] ${new URL(mirror).host} failed: ${err.message}`);
    }
  }
  throw lastErr ?? new Error('all Overpass mirrors failed');
}

// One refresh per cache key at a time: without this, every request arriving
// during a 26 s Overpass sweep would start its own.
const stationRefreshes = new Map();

function refreshStations(key, lat, lon, radius, fuel) {
  const running = stationRefreshes.get(key);
  if (running) return running;

  const task = queryOverpass(lat, lon, radius, fuel)
    .then((stations) => {
      cacheSet(stationCache, key, stations);
      return stations;
    })
    .catch((err) => {
      console.error(`[stations] refresh failed for ${key}: ${err.message}`);
      return null;
    })
    .finally(() => stationRefreshes.delete(key));

  stationRefreshes.set(key, task);
  return task;
}

function stationCacheKey(lat, lon, radius, fuel) {
  // Snap to a ~1 km grid so nearby users share one cache entry
  return `${fuel}_${Number(lat).toFixed(2)}_${Number(lon).toFixed(2)}_${radius}`;
}

/**
 * Stations around a point, without ever blocking on Overpass.
 *
 * Used by the route planner, which samples a journey at many points: waiting
 * out the grace window at each one would add minutes to a single plan. The
 * cache, the snapshot and the Italian register are all local, so this answers
 * immediately and leaves the refresh running behind it.
 */
function stationsNear(lat, lon, radiusKm, fuel) {
  const radius = Math.min(Math.round(radiusKm), 60);
  const key = stationCacheKey(lat, lon, radius, fuel);
  const hit = cacheGet(stationCache, key, STATION_CACHE_TTL);
  if (hit?.stale) refreshStations(key, lat, lon, radius, fuel);

  const base = hit?.data?.length ? hit.data : seedStations(lat, lon, radius, fuel);
  return withItalyDiscovery(base, lat, lon, radius, fuel);
}

app.get('/stations', async (req, res) => {
  const { lat, lon, r = 25, fuel } = req.query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' });
  const normalizedFuel = normalizeFuel(fuel);
  const radius = Math.min(Math.round(Number(r) || 25), 60);
  const key = stationCacheKey(lat, lon, radius, normalizedFuel);

  const hit = cacheGet(stationCache, key, STATION_CACHE_TTL);
  if (hit && !hit.stale) return res.json(hit.data);

  const refresh = refreshStations(key, lat, lon, radius, normalizedFuel);
  const cached = hit?.data?.length ? hit.data : seedStations(lat, lon, radius, normalizedFuel);
  // Italy's official register stands on its own, so it also covers the case
  // where OSM has nothing at all to fall back on.
  const fallback = withItalyDiscovery(cached, lat, lon, radius, normalizedFuel);

  // Give Overpass a short head start before falling back. A healthy mirror
  // answers in 2-3 s, so this normally returns live data; when every mirror is
  // down the sweep costs 26 s, which no client waits for, and answering from
  // the snapshot beats the empty list they used to get. Returning the snapshot
  // immediately in all cases was wrong the other way: clients cache for 20 min,
  // so a healthy Overpass never reached that session.
  const stations = await Promise.race([
    refresh,
    fallback.length
      ? new Promise((resolve) => setTimeout(() => resolve(null), OVERPASS_GRACE_MS))
      : refresh,
  ]);

  if (stations) return res.json(withItalyDiscovery(stations, lat, lon, radius, normalizedFuel));
  if (fallback.length) {
    console.warn(`[stations] serving ${fallback.length} fallback stations for ${key}`);
    return res.json(fallback);
  }
  res.status(503).json({ error: 'station discovery unavailable' });
});

// ── Place search ─────────────────────────────────────────────────────────────
//
// Two geocoders, because they are good at different things:
//
// Photon (OSM, by Komoot) does prefix matching, which is what a search field
// needs — "Brunec" finds Bruneck. Nominatim's /search matches whole terms, so
// a half-typed name finds nothing useful: "Brun" returns hamlets literally
// called Brun and never Bruneck. Nominatim stays as the fallback because it is
// the more complete gazetteer once a full name is typed.
//
// Both run through the proxy rather than the browser so their usage policies
// are actually met: descriptive User-Agent, throttling, cached results. Place
// coordinates barely change, so a long TTL costs nothing.

const geocodeCache = new Map();
const GEOCODE_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
// "No such place" is far less durable than a hit: it is equally the signature
// of an upstream outage, and a week-long entry would keep that prefix dead long
// after the service recovered.
const GEOCODE_EMPTY_TTL = 5 * 60 * 1000;
const NOMINATIM_MIN_INTERVAL_MS = 1100;
// At 1.1 s apiece a deep queue would hold responses open for minutes, so the
// tail is rejected rather than silently parked.
const NOMINATIM_MAX_QUEUE = 12;
// The app's coverage area: DE/AT/CH plus Italy (South Tyrol) and the small
// neighbours travellers cross into.
const GEOCODE_COUNTRIES = 'de,at,ch,it,li,lu,nl,be,fr,cz,pl,dk,si';
// minLon,minLat,maxLon,maxLat — DACH plus Italy down to Sicily
const PLACE_BBOX = '5.5,35.4,19.5,55.5';

let nominatimChain = Promise.resolve();
let lastNominatimCall = 0;
let nominatimQueued = 0;

/** Serialises Nominatim calls and spaces them out, as their policy requires. */
function scheduleNominatim(task) {
  if (nominatimQueued >= NOMINATIM_MAX_QUEUE) {
    return Promise.reject(new Error('geocoder busy'));
  }
  nominatimQueued++;

  const run = nominatimChain.then(async () => {
    const wait = lastNominatimCall + NOMINATIM_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimCall = Date.now();
    return task();
  });
  // Keep the chain alive even when one call rejects
  nominatimChain = run.then(() => undefined, () => undefined).finally(() => { nominatimQueued--; });
  return run;
}

/**
 * Turns a Nominatim hit into a short label plus a disambiguating detail line,
 * because display_name is a comma-salad far too long for a suggestion row.
 */
function toPlace(hit) {
  const lat = parseFloat(hit.lat);
  const lng = parseFloat(hit.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const a = hit.address ?? {};
  const name =
    a.city ?? a.town ?? a.village ?? a.hamlet ?? a.municipality ??
    a.suburb ?? a.county ?? String(hit.display_name ?? '').split(',')[0].trim();

  // County/state give the context that tells two same-named towns apart
  const detail = [a.county, a.state, a.country].filter(Boolean);
  const unique = detail.filter((part, i) => part !== name && detail.indexOf(part) === i);

  return {
    label: name || String(hit.display_name ?? '').split(',')[0].trim(),
    detail: unique.join(', '),
    lat,
    lng,
  };
}

// Settlements first: someone searching for a town wants the town, not a street
// of the same name in another country.
const PLACE_TYPE_RANK = { city: 0, town: 1, municipality: 1, village: 2, district: 3, locality: 4 };

/** Converts one Photon GeoJSON feature into the compact shape the app uses. */
function photonToPlace(feature) {
  const [lng, lat] = feature?.geometry?.coordinates ?? [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const p = feature.properties ?? {};
  const label = p.name;
  if (!label) return null;

  const detail = [p.district && p.district !== label ? p.district : null, p.state, p.country]
    .filter(Boolean)
    .filter((part, i, arr) => part !== label && arr.indexOf(part) === i);

  return {
    label,
    detail: detail.join(', '),
    lat,
    lng,
    _rank: PLACE_TYPE_RANK[p.type] ?? 9,
  };
}

/**
 * Ranks settlements above streets and drops near-duplicates. One town often
 * surfaces several times — its bilingual name, a district of the same name,
 * the boundary and the centre — so later entries sitting on top of one already
 * kept are discarded; the first of each group is the best-ranked.
 */
function rankPlaces(features, limit) {
  const ranked = (features ?? [])
    .map(photonToPlace)
    .filter(Boolean)
    .sort((a, b) => a._rank - b._rank);

  const kept = [];
  for (const place of ranked) {
    // Proximity alone is not enough: a town's boundary centroid and its centre
    // can sit well over 3 km apart and still be the same answer to the user.
    const duplicate = kept.some(
      (k) =>
        haversineKm(k.lat, k.lng, place.lat, place.lng) < 3 ||
        (k.label === place.label && k.detail === place.detail)
    );
    if (duplicate) continue;
    kept.push(place);
    if (kept.length === limit) break;
  }
  return kept.map(({ _rank, ...place }) => place);
}

async function searchPhoton(q, limit) {
  const { data } = await axios.get('https://photon.komoot.io/api/', {
    params: {
      q,
      limit: Math.min(limit * 3, 25), // room to drop streets and duplicates
      lang: 'de',
      bbox: PLACE_BBOX,
    },
    timeout: 9000,
    headers: { 'User-Agent': 'cng-app/2.0 (CNG station finder)' },
  });
  return rankPlaces(data?.features, limit);
}

async function searchNominatim(q, limit) {
  const { data } = await scheduleNominatim(() =>
    axios.get('https://nominatim.openstreetmap.org/search', {
      params: {
        q,
        format: 'json',
        limit,
        addressdetails: 1,
        countrycodes: GEOCODE_COUNTRIES,
        'accept-language': 'de',
      },
      timeout: 10_000,
      headers: { 'User-Agent': 'cng-app/2.0 (CNG station finder; contact via github.com/samabdelkhalek-code)' },
    })
  );
  return (Array.isArray(data) ? data : []).map(toPlace).filter(Boolean);
}

app.get('/geocode', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 6, 1), 10);
  if (q.length < 2) return res.json([]);

  const key = `${q.toLowerCase()}_${limit}`;
  // An empty entry expires quickly so an outage cannot block a prefix for a week
  const hit = cacheGet(geocodeCache, key, GEOCODE_CACHE_TTL);
  const emptyHit = cacheGet(geocodeCache, key, GEOCODE_EMPTY_TTL);
  if (hit && !hit.stale && (hit.data.length > 0 || !emptyHit.stale)) return res.json(hit.data);

  let places = [];
  let photonFailed = false;
  try {
    places = await searchPhoton(q, limit);
  } catch (err) {
    photonFailed = true;
    console.error('[geocode] Photon failed:', err.message);
  }

  let nominatimFailed = false;
  if (places.length === 0) {
    try {
      places = await searchNominatim(q, limit);
    } catch (err) {
      nominatimFailed = true;
      console.error('[geocode] Nominatim failed:', err.message);
    }
  }

  if (places.length === 0 && photonFailed && nominatimFailed) {
    // Both upstreams are down — this says nothing about the query, so neither
    // cache it nor present it as "no such place".
    if (hit) return res.json(hit.data);
    return res.status(502).json({ error: 'place search unavailable' });
  }

  cacheSet(geocodeCache, key, places);
  res.json(places);
});

// ── gibgas sampling ──────────────────────────────────────────────────────────
//
// gibgas.de ignores the `r` parameter: every call returns the 12 POIs nearest
// to the given point. A single query therefore cannot cover a 20 or 50 km
// radius, which is why larger radii used to surface barely more stations than
// 10 km. Querying from a ring of offset centres widens the coverage; results
// are de-duplicated downstream by the coordinate grid in `upsert`.

function sampleCenters(lat, lon, radiusKm) {
  const centers = [{ lat: Number(lat), lon: Number(lon) }];
  if (radiusKm <= 12) return centers;

  const rings = radiusKm <= 25
    ? [{ dist: radiusKm * 0.65, count: 4 }]
    : [{ dist: radiusKm * 0.45, count: 6 }, { dist: radiusKm * 0.8, count: 6 }];

  const latRad = (Number(lat) * Math.PI) / 180;
  for (const { dist, count } of rings) {
    for (let i = 0; i < count; i++) {
      const bearing = (2 * Math.PI * i) / count;
      const dLat = (dist / 111.32) * Math.cos(bearing);
      const dLon = (dist / (111.32 * Math.max(Math.cos(latRad), 0.1))) * Math.sin(bearing);
      centers.push({ lat: Number(lat) + dLat, lon: Number(lon) + dLon });
    }
  }
  return centers;
}

async function fetchGibgasAround(lat, lon, radiusKm) {
  const centers = sampleCenters(lat, lon, radiusKm);
  const results = await Promise.allSettled(
    centers.map((c) =>
      axios.get('https://www.gibgas.de/server.php', {
        params: { gimme: 'radius_pois', lat: c.lat.toFixed(5), lng: c.lon.toFixed(5), r: Math.round(radiusKm) },
        timeout: 12_000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; cng-proxy/2.0)', Accept: 'application/json' },
      })
    )
  );

  const merged = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const entry of parseGibgasData(r.value.data)) {
      // Offset centres can reach past the requested area; keep a small buffer
      if (haversineKm(Number(lat), Number(lon), entry.lat, entry.lng) <= radiusKm + 2) merged.push(entry);
    }
  }
  return merged;
}

// ── Osservaprezzi carburanti (Italien, MIMIT) ────────────────────────────────
//
// Neither gibgas nor E-Control covers Italy, so South Tyrol had no price source
// at all: around Bruneck, OSM knew four CNG stations and only one cleared the
// two-source rule. The ministry publishes every station and its prices as open
// data, which closes that gap — "Metano" is the Italian term for CNG.
//
// The two CSVs are ~7.5 MB together and are refreshed once a day, so they are
// parsed into a small index of CNG stations and cached for six hours.

const MIMIT_BASE = 'https://www.mimit.gov.it/images/exportCSV';
const MIMIT_CACHE_TTL = 6 * 60 * 60 * 1000;
const mimitCache = new Map();

/** Splits a MIMIT CSV: a header line to skip, then pipe-separated columns. */
function parseMimitCsv(text) {
  const lines = String(text).split('\n');
  const header = lines[1]?.split(';').length > 1 ? ';' : '|';
  const cols = lines[1]?.split(header).map((c) => c.trim()) ?? [];
  return lines.slice(2).flatMap((line) => {
    if (!line.trim()) return [];
    const parts = line.split(header);
    if (parts.length < cols.length) return [];
    const row = {};
    cols.forEach((c, i) => { row[c] = parts[i]?.trim(); });
    return [row];
  });
}

/** MIMIT reports "01/10/2026 20:00:06"; the app shows dates as DD.MM.YYYY. */
function mimitPriceDate(dtComu) {
  const m = String(dtComu ?? '').match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/** Builds the list of stations selling Metano (= CNG) with price and date. */
function buildMimitIndex(anagraficaCsv, prezziCsv) {
  const prices = new Map();
  for (const row of parseMimitCsv(prezziCsv)) {
    if (!/metano/i.test(row.descCarburante ?? '')) continue;
    const price = parsePrice(row.prezzo);
    if (price === null) continue;
    // Several pumps per station: keep the cheapest quoted price
    const existing = prices.get(row.idImpianto);
    if (existing == null || price < existing.price) {
      prices.set(row.idImpianto, { price, priceDate: mimitPriceDate(row.dtComu) });
    }
  }

  const stations = [];
  for (const row of parseMimitCsv(anagraficaCsv)) {
    const quote = prices.get(row.idImpianto);
    if (quote == null) continue;
    const lat = parseFloat(row.Latitudine);
    const lng = parseFloat(row.Longitudine);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    stations.push({
      lat,
      lng,
      price: quote.price,
      priceDate: quote.priceDate,
      status: 'active',
      source: 'mimit',
    });
  }
  return stations;
}

// Cold-start fallback, refreshed by `npm run seed` alongside the OSM snapshot.
// Without it the very first Italian request after a restart would have no
// prices at all, and Render's free tier spins the service down constantly.
let mimitSeed = [];
try {
  mimitSeed = require('./it-cng-seed.json');
} catch {
  console.warn('[prices] no it-cng-seed.json bundled — Italy is uncovered until the first refresh');
}

async function downloadMimitIndex() {
  const [anagrafica, prezzi] = await Promise.all([
    axios.get(`${MIMIT_BASE}/anagrafica_impianti_attivi.csv`, { timeout: 60_000, responseType: 'text' }),
    axios.get(`${MIMIT_BASE}/prezzo_alle_8.csv`, { timeout: 60_000, responseType: 'text' }),
  ]);
  const stations = buildMimitIndex(anagrafica.data, prezzi.data);
  if (!stations.length) throw new Error('no Metano stations parsed');
  cacheSet(mimitCache, 'cng', stations);
  console.log(`[prices] MIMIT: indexed ${stations.length} Metano stations`);
  return stations;
}

let mimitRefresh = null;
let mimitRetryAfter = 0;
// Each attempt pulls ~7.5 MB; without a pause a broken upstream would make
// every Italian request start the download again.
const MIMIT_RETRY_BACKOFF_MS = 10 * 60 * 1000;

/** Starts a refresh unless one is running or a recent one failed. */
function ensureMimitIndex() {
  if (mimitRefresh) return mimitRefresh;
  if (Date.now() < mimitRetryAfter) return null;

  mimitRefresh = downloadMimitIndex()
    .then((stations) => {
      mimitRetryAfter = 0;
      return stations;
    })
    .catch((err) => {
      mimitRetryAfter = Date.now() + MIMIT_RETRY_BACKOFF_MS;
      console.error(`[prices] MIMIT refresh failed, pausing ${MIMIT_RETRY_BACKOFF_MS / 60000} min:`, err.message);
      return null;
    })
    .finally(() => { mimitRefresh = null; });
  return mimitRefresh;
}

/**
 * The index as it stands right now. The two CSVs weigh ~7.5 MB and took 93 s
 * to fetch on a cold cache, far longer than any client waits — awaiting them
 * left the app with no price source at all and therefore an empty list. So the
 * freshest data on hand is returned at once and the download runs behind it.
 */
function mimitStations() {
  const hit = cacheGet(mimitCache, 'cng', MIMIT_CACHE_TTL);
  if (!hit || hit.stale) ensureMimitIndex();
  return hit?.data?.length ? hit.data : mimitSeed;
}

// Same window the client uses to pair a station with a price (src/services/gibgas.ts)
const MATCH_KM = 1.0;

// Rough bounding box for Italy incl. South Tyrol; skip the work elsewhere.
function nearItaly(lat, lon) {
  return Number(lat) >= 35.4 && Number(lat) <= 47.3 && Number(lon) >= 6.5 && Number(lon) <= 18.7;
}

function fetchItalyCNG(lat, lon, radiusKm, fuel) {
  if (normalizeFuel(fuel) !== 'cng' || !nearItaly(lat, lon)) return [];
  return mimitStations().filter(
    (s) => haversineKm(Number(lat), Number(lon), s.lat, s.lng) <= radiusKm
  );
}

/**
 * Italian stations as a *discovery* source, not just a price source.
 *
 * Discovery was OSM-only, so Italy depended on Overpass twice over: directly,
 * and through a snapshot whose box stopped at 45.8°N. Whenever Overpass was
 * down — which is most of the time — every Italian location south of South
 * Tyrol answered 503, although MIMIT listed dozens of stations in each city
 * with exact coordinates.
 *
 * MIMIT is the ministry's price register: a station appears there because it
 * declared a Metano price, which operators are legally required to report. For
 * "does this sell CNG" that is a stronger attestation than the volunteer OSM
 * tag the two-source rule normally checks, and it is the evidence the rule was
 * written to demand. Entries OSM also knows keep both sources; the rest stand
 * on the register alone.
 */
function italyDiscovery(lat, lon, radiusKm, fuel) {
  return fetchItalyCNG(lat, lon, radiusKm, fuel).map((s) => ({
    id: `mimit-${s.lat.toFixed(5)}-${s.lng.toFixed(5)}`,
    name: null,
    address: '',
    city: '',
    lat: s.lat,
    lng: s.lng,
    openingHours: null,
    fuel: normalizeFuel(fuel),
  }));
}

/** Adds Italian register stations that OSM does not already cover. */
function withItalyDiscovery(osmStations, lat, lon, radiusKm, fuel) {
  const extra = italyDiscovery(lat, lon, radiusKm, fuel).filter(
    (s) => !osmStations.some((o) => haversineKm(o.lat, o.lng, s.lat, s.lng) < MATCH_KM)
  );
  return extra.length ? [...osmStations, ...extra] : osmStations;
}

// ── E-Control (Österreich) ────────────────────────────────────────────────────
function normalizeFuel(fuel) {
  return fuel === 'benzin' ? 'benzin' : 'cng';
}

function fuelConfig(fuel) {
  return normalizeFuel(fuel) === 'benzin'
    ? { econtrol: 'SUP', ct: 1 }
    : { econtrol: 'GAS', ct: 31 };
}

// E-Control only covers Austria — skip if clearly in Germany (lat > 47.6)
async function fetchEControl(lat, lon, fuel = 'cng') {
  if (Number(lat) > 47.6) return [];
  try {
    const cfg = fuelConfig(fuel);
    const url = `https://api.e-control.at/sprit/1.0/search/gas-stations/by-address?latitude=${lat}&longitude=${lon}&fuelType=${cfg.econtrol}&includeClosed=true`;
    const { data } = await axios.get(url, { timeout: 8000, headers: { 'User-Agent': 'cng-app/1.0' } });
    return (data || []).map(s => ({
      lat: s.location.latitude,
      lng: s.location.longitude,
      price: s.prices?.[0]?.amount ?? null,
      status: s.open === false ? 'closed' : 'active',
      source: 'econtrol'
    }));
  } catch (err) {
    console.error('[prices] E-Control failed:', err.message);
    return [];
  }
}

// ── Tankerkönig (German petrol prices, E5/E10/Diesel) ────────────────────────
// rad is capped at 25 km by the API. Returns one entry per station with the
// requested fuel's current price and open status.

// Pure parser, split out for testing. Tankerkönig returns `price: false` for
// stations that don't sell the requested fuel or are closed.
//
// The public demo key returns real station locations but a fixed placeholder
// price for every station. In that mode we keep the stations (they are genuine
// second-source confirmation that the station sells the fuel) and drop the
// price, so the UI shows "k.A." instead of a made-up number.
function parseTankerkoenigStations(data, demoMode = false) {
  if (!data?.ok || !Array.isArray(data.stations)) return [];
  return data.stations
    .map((s) => ({
      lat: s.lat,
      lng: s.lng,
      price: demoMode
        ? null
        : typeof s.price === 'number' && s.price > 0
          ? s.price
          : parsePrice(s.price),
      status: s.isOpen === false ? 'closed' : 'active',
      source: 'tankerkoenig',
    }))
    .filter((s) => s.lat != null && s.lng != null);
}

// Reflects what the last Tankerkönig call actually achieved, so /health can
// report whether a configured key really works instead of merely being set.
let tankerkoenigStatus =
  TANKERKOENIG_API_KEY === TANKERKOENIG_DEMO_KEY ? 'stations only (demo key)' : 'configured, not yet used';

async function fetchTankerkoenigWithKey(lat, lon, rad, type, apiKey) {
  const url = `https://creativecommons.tankerkoenig.de/json/list.php?lat=${lat}&lng=${lon}&rad=${rad}&sort=dist&type=${type}&apikey=${apiKey}`;
  const { data } = await axios.get(url, { timeout: 9000, headers: { 'User-Agent': 'cng-app/1.0' } });
  if (!data?.ok) throw new Error(data?.message || 'Tankerkönig rejected the request');
  return parseTankerkoenigStations(data, apiKey === TANKERKOENIG_DEMO_KEY);
}

/**
 * Benzin stations from Tankerkönig (MTS-K data, CC BY 4.0).
 *
 * A configured key yields real prices. If that key is rejected — wrong,
 * expired, or over quota — we fall back to the public demo key, which returns
 * genuine station locations with a placeholder price that
 * `parseTankerkoenigStations` strips. That keeps Benzin showing confirmed
 * stations instead of emptying the tab because of a bad key.
 */
async function fetchTankerkoenig(lat, lon, r = 10, benzinType = 'e5') {
  const rad = Math.min(Number(r) || 10, 25); // API hard limit
  const type = ['e5', 'e10', 'diesel'].includes(benzinType) ? benzinType : 'e5';
  const usingRealKey = TANKERKOENIG_API_KEY !== TANKERKOENIG_DEMO_KEY;

  try {
    const stations = await fetchTankerkoenigWithKey(lat, lon, rad, type, TANKERKOENIG_API_KEY);
    tankerkoenigStatus = usingRealKey ? 'live' : 'stations only (demo key)';
    return stations;
  } catch (err) {
    console.error('[prices] Tankerkönig failed:', err.message);
    if (!usingRealKey) {
      tankerkoenigStatus = `demo key failed: ${err.message}`;
      return [];
    }
    tankerkoenigStatus = `key rejected (${err.message}) — falling back to stations only`;
  }

  try {
    console.warn('[prices] falling back to the Tankerkönig demo key (stations only)');
    return await fetchTankerkoenigWithKey(lat, lon, rad, type, TANKERKOENIG_DEMO_KEY);
  } catch (err) {
    console.error('[prices] Tankerkönig demo fallback failed:', err.message);
    return [];
  }
}

app.get('/gibgas', async (req, res) => {
  const { lat, lon, r = 25 } = req.query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' });
  try {
    const { data } = await axios.get('https://www.gibgas.de/server.php', {
      params: { gimme: 'radius_pois', lat, lng: lon, r },
      timeout: 12_000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; cng-proxy/2.0)', Accept: 'application/json' },
    });
    res.json(parseGibgasData(data));
  } catch (err) {
    const status = err.response?.status ?? 502;
    res.status(status).json({ error: err.message });
  }
});

// ── clever-tanken (CNG/Erdgas and Benzin, kept as supplementary) ─────────────
app.get('/ct', async (req, res) => {
  const { lat, lon, r, fuel } = req.query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' });

  const url = `https://www.clever-tanken.de/tankstelle_liste_json?lat=${lat}&lon=${lon}&r=${r ?? 25}&kraftstoff=${fuelConfig(fuel).ct}`;
  try {
    const { data } = await axios.get(url, {
      timeout: 12_000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; cng-proxy/2.0)',
        Accept: 'application/json, text/plain, */*',
      },
    });
    res.json(data);
  } catch (err) {
    const status = err.response?.status ?? 502;
    res.status(status).json({ error: err.message });
  }
});

// ── /prices: aggregate prices from all sources ────────────────────────────────
// Returns array of { lat, lng, price, priceDate?, status, source }
/**
 * Aggregates every price source that covers a point, newest-ranked first.
 * Split out of the /prices route so the route planner can reuse it for each
 * sample along a journey.
 */
async function collectPrices(lat, lon, radius, normalizedFuel, benzinType = 'e5') {
  const cached = readPriceCache(lat, lon, radius, normalizedFuel, benzinType);
  if (cached) return cached;

  // key = "lat3_lng3" (3dp ≈ 110m grid), value = best price entry
  const priceMap = new Map();

  const upsert = (entry) => {
    if (!entry?.lat || !entry?.lng) return;
    const key = `${Number(entry.lat).toFixed(3)}_${Number(entry.lng).toFixed(3)}`;
    const existing = priceMap.get(key);
    if (!existing) {
      priceMap.set(key, entry);
    } else {
      // Official registries outrank scraped directories in their own country
      const sourceRank = { tankerkoenig: 4, econtrol: 3, mimit: 3, gibgas: 2 };
      if (entry.status === 'out_of_order') {
        priceMap.set(key, { ...entry, price: existing.price || entry.price });
      } else if ((sourceRank[entry.source] || 0) > (sourceRank[existing.source] || 0)) {
        // A higher-ranked source without a price must not erase a known one
        priceMap.set(key, entry.price == null && existing.price != null ? { ...entry, price: existing.price } : entry);
      }
    }
  };

  const tasks = [
    // gibgas.de — CNG primary, ~90%+ coverage Germany/AT
    normalizedFuel === 'cng' ? fetchGibgasAround(lat, lon, radius) : Promise.resolve([]),
    // E-Control — Austria only (lat ≤ 47.6); skipped for German locations
    fetchEControl(lat, lon, normalizedFuel),
    // Tankerkönig — German petrol stations. With the demo key it still confirms
    // which stations exist and sell the fuel; only the prices are withheld.
    normalizedFuel === 'benzin'
      ? fetchTankerkoenig(lat, lon, radius, benzinType)
      : Promise.resolve([]),
    // Osservaprezzi (MIMIT) — Italy incl. South Tyrol, the only CNG source there
    fetchItalyCNG(lat, lon, radius, normalizedFuel),
  ];

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'fulfilled') for (const entry of r.value) upsert(entry);
  }

  const result = [...priceMap.values()];
  if (result.length > 0) writePriceCache(lat, lon, radius, normalizedFuel, benzinType, result);
  return result;
}

app.get('/prices', async (req, res) => {
  const { lat, lon, r = 25, fuel, benzinType = 'e5' } = req.query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' });
  const normalizedFuel = normalizeFuel(fuel);
  const radius = Math.round(Number(r) || 25);
  res.json(await collectPrices(lat, lon, radius, normalizedFuel, benzinType));
});

// ── Journey planning ─────────────────────────────────────────────────────────
//
// Answers "where do I refuel on the way?" — which needs a route, the stations
// beside it, and a notion of how far each one pulls you off course.

/**
 * Pulls a destination out of a Google Maps link.
 *
 * Sharing from the Maps app yields a maps.app.goo.gl short link that carries no
 * coordinates until it is followed, so short forms are resolved first and the
 * expanded URL re-parsed. Long URLs carry the position in one of several
 * places; `!3d…!4d` is the place marker itself, while `@` is only the viewport
 * centre, so the marker wins when both are present.
 */
function parseMapsUrl(url) {
  const u = String(url ?? '');
  const marker = u.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  const viewport = u.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  const query = u.match(/[?&](?:q|destination|daddr)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  const hit = marker ?? query ?? viewport;

  let label = null;
  const place = u.match(/\/maps\/place\/([^/@?]+)/);
  if (place) {
    try {
      label = decodeURIComponent(place[1].replace(/\+/g, ' ')).trim();
    } catch {
      label = place[1].replace(/\+/g, ' ').trim();
    }
  }

  if (!hit) return label ? { label, lat: null, lng: null } : null;
  return { label, lat: parseFloat(hit[1]), lng: parseFloat(hit[2]) };
}

const SHORT_MAPS_HOSTS = /^(maps\.app\.goo\.gl|goo\.gl|g\.co|maps\.google\.[a-z.]+)$/i;

function isMapsUrl(url) {
  try {
    const { hostname } = new URL(String(url));
    return SHORT_MAPS_HOSTS.test(hostname) || /(^|\.)google\.[a-z.]+$/i.test(hostname);
  } catch {
    return false;
  }
}

/** Follows a short link far enough to expose the coordinates it stands for. */
async function expandMapsUrl(url) {
  const res = await axios.get(url, {
    maxRedirects: 5,
    timeout: 10_000,
    validateStatus: (code) => code < 500,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; cng-proxy/2.0)' },
  });
  return res.request?.res?.responseUrl || res.request?.path || url;
}

app.get('/resolve', async (req, res) => {
  const url = String(req.query.url ?? '').trim();
  if (!url) return res.status(400).json({ error: 'url required' });
  if (!isMapsUrl(url)) return res.status(400).json({ error: 'not a Google Maps link' });

  try {
    let parsed = parseMapsUrl(url);
    if (!parsed || parsed.lat == null) {
      parsed = parseMapsUrl(await expandMapsUrl(url)) ?? parsed;
    }
    if (!parsed) return res.status(422).json({ error: 'no destination found in that link' });

    // A link that names a place but hides its coordinates still resolves
    // through the geocoder we already run.
    if (parsed.lat == null && parsed.label) {
      const [place] = await searchPhoton(parsed.label, 1).catch(() => []);
      if (place) return res.json(place);
      return res.status(422).json({ error: 'could not locate that place' });
    }

    res.json({
      label: parsed.label || `${parsed.lat.toFixed(4)}, ${parsed.lng.toFixed(4)}`,
      detail: 'aus Google Maps',
      lat: parsed.lat,
      lng: parsed.lng,
    });
  } catch (err) {
    console.error('[resolve] failed:', err.message);
    res.status(502).json({ error: 'could not read that link' });
  }
});

// OSRM's public server needs no key. Routes are cached because the geometry
// between two towns does not change.
const routeCache = new Map();
const ROUTE_CACHE_TTL = 24 * 60 * 60 * 1000;

async function fetchRoute(fromLat, fromLon, toLat, toLon) {
  const key = [fromLat, fromLon, toLat, toLon].map((n) => Number(n).toFixed(3)).join('_');
  const hit = cacheGet(routeCache, key, ROUTE_CACHE_TTL);
  if (hit && !hit.stale) return hit.data;

  const url =
    `https://router.project-osrm.org/route/v1/driving/` +
    `${Number(fromLon)},${Number(fromLat)};${Number(toLon)},${Number(toLat)}` +
    `?overview=simplified&geometries=geojson`;
  const { data } = await axios.get(url, {
    timeout: 15_000,
    headers: { 'User-Agent': 'cng-app/2.0 (route planning)' },
  });
  if (data?.code !== 'Ok' || !data.routes?.length) throw new Error(data?.code || 'no route');

  const r = data.routes[0];
  const route = {
    distanceKm: r.distance / 1000,
    durationMin: r.duration / 60,
    // GeoJSON is [lon, lat]; the app works in [lat, lng] everywhere else.
    points: r.geometry.coordinates.map(([lon, lat]) => ({ lat, lng: lon })),
  };
  cacheSet(routeCache, key, route);
  return route;
}

/**
 * Walks the route and returns points roughly `stepKm` apart, so a long journey
 * is sampled evenly rather than wherever OSRM happened to place a vertex.
 */
function sampleRoute(points, stepKm) {
  if (points.length === 0) return [];
  const out = [points[0]];
  let since = 0;
  for (let i = 1; i < points.length; i++) {
    since += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    if (since >= stepKm) {
      out.push(points[i]);
      since = 0;
    }
  }
  const last = points[points.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

/** Shortest distance from a station to the route, and how far along it sits. */
function routeOffset(points, lat, lng) {
  let best = Infinity;
  let along = 0;
  let travelled = 0;
  for (let i = 0; i < points.length; i++) {
    if (i > 0) {
      travelled += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    }
    const d = haversineKm(lat, lng, points[i].lat, points[i].lng);
    if (d < best) {
      best = d;
      along = travelled;
    }
  }
  return { offsetKm: best, alongKm: along };
}

app.get('/route', async (req, res) => {
  const { fromLat, fromLon, toLat, toLon, fuel, benzinType = 'e5' } = req.query;
  for (const [name, v] of Object.entries({ fromLat, fromLon, toLat, toLon })) {
    if (v === undefined || Number.isNaN(Number(v))) {
      return res.status(400).json({ error: `${name} required` });
    }
  }
  const normalizedFuel = normalizeFuel(fuel);
  const corridorKm = Math.min(Math.max(Number(req.query.corridor) || 10, 1), 30);

  let route;
  try {
    route = await fetchRoute(fromLat, fromLon, toLat, toLon);
  } catch (err) {
    console.error('[route] OSRM failed:', err.message);
    return res.status(502).json({ error: `no route found: ${err.message}` });
  }

  // One lookup per sample would be far too many calls on a long journey, so the
  // route is sampled at twice the corridor width — close enough that the
  // circles overlap and nothing beside the road is missed.
  const stepKm = Math.max(corridorKm * 2, 20);
  const samples = sampleRoute(route.points, stepKm);
  const radius = Math.ceil(stepKm);

  const perSample = await Promise.all(
    samples.map(async (p) => {
      const [stations, prices] = await Promise.all([
        stationsNear(p.lat, p.lng, radius, normalizedFuel),
        collectPrices(p.lat, p.lng, radius, normalizedFuel, benzinType).catch(() => []),
      ]);
      return { stations, prices };
    })
  );

  const prices = perSample.flatMap((s) => s.prices);
  const seen = new Map();

  for (const station of perSample.flatMap((s) => s.stations)) {
    const { offsetKm, alongKm } = routeOffset(route.points, station.lat, station.lng);
    if (offsetKm > corridorKm) continue;

    // The same two-source rule the list screen applies: a station counts only
    // when a price source confirms it.
    const match = prices.find((p) => haversineKm(station.lat, station.lng, p.lat, p.lng) < MATCH_KM);
    if (!match) continue;

    const key = `${station.lat.toFixed(4)}_${station.lng.toFixed(4)}`;
    const existing = seen.get(key);
    if (existing && existing.offsetKm <= offsetKm) continue;

    seen.set(key, {
      id: station.id,
      name: station.name,
      address: station.address,
      city: station.city,
      lat: station.lat,
      lng: station.lng,
      openingHours: station.openingHours ?? null,
      price: match.price ?? null,
      priceDate: match.priceDate ?? null,
      status: match.status ?? 'active',
      source: match.source,
      offsetKm: Math.round(offsetKm * 10) / 10,
      // Leaving the route and rejoining it, which is what the stop really costs
      detourKm: Math.round(offsetKm * 2 * 10) / 10,
      alongKm: Math.round(alongKm),
    });
  }

  const stations = [...seen.values()].sort((a, b) => a.alongKm - b.alongKm);
  res.json({
    route: { distanceKm: route.distanceKm, durationMin: route.durationMin, points: route.points },
    corridorKm,
    stations,
  });
});

app.get('/health', (_req, res) =>
  res.json({
    ok: true,
    sources: ['gibgas', 'econtrol(AT)', 'tankerkoenig', 'mimit(IT)'],
    tankerkoenigKey: TANKERKOENIG_API_KEY === TANKERKOENIG_DEMO_KEY ? 'demo' : 'configured',
    benzinPrices: tankerkoenigStatus,
    priceCacheEntries: priceCache.size,
    stationCacheEntries: stationCache.size,
    seedStations: Object.fromEntries(
      Object.entries(osmSeed).map(([fuel, list]) => [fuel, Array.isArray(list) ? list.length : 0])
    ),
  })
);

// ── AXON Agent Endpoints ──────────────────────────────────────────────────────

app.get('/v1/agent-info', (_req, res) =>
  res.json({
    name: 'cng-station-agent',
    version: '1.0.0',
    description: 'Finds cheapest CNG and petrol stations near a location in Germany and Austria. Returns prices, coordinates and status.',
    actions: ['find_cheapest_cng', 'find_cheapest_benzin', 'get_stations'],
    price_per_cu: 100,
    currency: 'picoSUI',
    coverage: ['DE', 'AT'],
  })
);

app.use(express.json());

app.post('/v1/agent-task', async (req, res) => {
  const { session_id, action, params = {} } = req.body || {};

  if (!action) return res.status(400).json({ error: 'action required' });

  const lat  = params.lat  || params.latitude;
  const lon  = params.lon  || params.longitude || params.lng;
  const r    = params.radius || params.r || 25;

  if (!lat || !lon) {
    return res.status(422).json({ error: 'lat and lon (or latitude/longitude) required in params' });
  }

  const fuelMap = {
    find_cheapest_cng:    'cng',
    find_cheapest_benzin: 'benzin',
    get_stations:         params.fuel || 'cng',
  };

  const fuel = fuelMap[action];
  if (!fuel) {
    return res.status(400).json({
      error: `Unknown action '${action}'. Available: ${Object.keys(fuelMap).join(', ')}`,
    });
  }

  const t0 = Date.now();
  try {
    // Reuse the /prices logic by making an internal request
    const mockReq = { query: { lat, lon, r, fuel } };
    const stations = await new Promise((resolve, reject) => {
      const mockRes = {
        json: resolve,
        status(code) { return { json: reject }; },
      };
      // Call the prices handler directly
      require('http').get(
        `http://localhost:${PORT}/prices?lat=${lat}&lon=${lon}&r=${r}&fuel=${fuel}`,
        (response) => {
          let data = '';
          response.on('data', chunk => data += chunk);
          response.on('end', () => resolve(JSON.parse(data)));
        }
      ).on('error', reject);
    });

    const active = stations.filter(s => s.status !== 'out_of_order' && s.price != null);
    active.sort((a, b) => a.price - b.price);

    const elapsed = Date.now() - t0;
    const computeUnits = 1;

    return res.json({
      session_id,
      result: {
        fuel,
        radius_km: Number(r),
        total_stations: stations.length,
        active_with_price: active.length,
        cheapest: active.slice(0, 5).map(s => ({
          lat: s.lat,
          lng: s.lng,
          price_eur_per_kg: s.price,
          status: s.status,
          source: s.source,
        })),
        coverage_note: 'Sources: gibgas.de, clever-tanken, E-Control, Tankerkönig',
      },
      compute_units: computeUnits,
      elapsed_ms: elapsed,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Only start the server when run directly (not when required by tests).
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`CNG proxy listening on :${PORT}`);
    // Warm the Italian index so the first request after a cold start is served
    // from fresh data rather than the bundled snapshot.
    ensureMimitIndex();
  });
}

module.exports = {
  app,
  parsePrice,
  normalizeFuel,
  fuelConfig,
  parseGibgasData,
  parseTankerkoenigStations,
  parseOverpassElements,
  overpassFuelFilter,
  seedStations,
  haversineKm,
  sampleCenters,
  priceCacheKey,
  parseMimitCsv,
  buildMimitIndex,
  mimitPriceDate,
  nearItaly,
  italyDiscovery,
  stationsNear,
  parseMapsUrl,
  isMapsUrl,
  sampleRoute,
  routeOffset,
  withItalyDiscovery,
  photonToPlace,
  toPlace,
  rankPlaces,
  clientKey,
  RATE_LIMIT_MAX,
  MATCH_KM,
  cacheSet,
  cacheGet,
  MAX_CACHE_ENTRIES,
};
