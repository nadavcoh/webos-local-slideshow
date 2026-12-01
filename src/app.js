/* ============================================================
 * Ambient Photos — app.js
 *
 * Flow:
 *   1. On load, check for a persisted Supabase session (supabase-js
 *      handles this itself via localStorage — see CONFIG.SUPABASE_*
 *      client options below). If one exists, skip straight to the
 *      slideshow.
 *   2. Otherwise run the pairing flow: generate a UUID, show a QR
 *      pointing at the web app's /tv-login?session=<uuid> page, and
 *      poll that web app's /api/auth/tv-poll endpoint every few
 *      seconds. The phone completes GitHub SSO via Supabase there and
 *      hands the resulting access/refresh tokens back through a
 *      short-lived Vercel KV record, keyed by that same UUID.
 *   3. Once tokens arrive, hydrate a local Supabase session with
 *      supabase.auth.setSession(). From here on, supabase-js manages
 *      token refresh on its own.
 *   4. Slideshow photos are NOT a pre-fetched playlist in the sense of
 *      one big upfront list, but they aren't fetched strictly
 *      one-at-a-time either: a small forward queue
 *      (CONFIG.PREFETCH_DEPTH) keeps a few upcoming photos already
 *      fetched, image-preloaded, AND reverse-geocoded (coords -> place
 *      name, via Nominatim), so skipping ahead doesn't wait on a fresh
 *      round trip. A separate in-memory history buffer makes manual
 *      Left (previous) possible on top of that.
 *
 * CONFIG VALUES: loaded from window.APP_CONFIG if present (see
 * secrets.local.js.example — copy it to secrets.local.js, gitignored,
 * for local testing with `npx serve .` from this directory), else
 * fall back to the placeholder strings below, which the GitHub Action
 * substitutes at build time. Either way, nothing sensitive is
 * committed to the repo. The Supabase anon key is the one exception
 * to "sensitive" — it's meant to be public/embedded client-side, same
 * as photo-match-next; RLS policies on wa/hashes do the actual
 * access control (see README.md for the policies this app needs).
 *
 * SECURITY MODEL CHANGE from the old pairing-backend: there's no
 * shared secret gating the pairing URL anymore. A stranger who finds
 * this TV's QR/URL can only reach the GitHub sign-in page — the
 * web app's tv-handoff endpoint rejects anyone whose GitHub user id
 * isn't the allowed one, so getting to that page buys
 * them nothing.
 * ============================================================ */

/* ---------------------- CONFIG ---------------------- */

const localConfig = (typeof window !== "undefined" && window.APP_CONFIG) || {};

const CONFIG = {
  // Base URL of the deployed Next.js web app (tv-handoff/tv-poll/tv-login).
  WEBAPP_URL: localConfig.WEBAPP_URL || "https://YOUR-WEBAPP.vercel.app",

  SUPABASE_URL: localConfig.SUPABASE_URL || "https://YOUR-PROJECT.supabase.co",
  SUPABASE_ANON_KEY: localConfig.SUPABASE_ANON_KEY || "YOUR_SUPABASE_ANON_KEY",

  // Local HTTP server serving the actual photo bytes.
  PHOTO_SERVER_URL: localConfig.PHOTO_SERVER_URL || "http://YOUR-PHOTO-SERVER:PORT",

  PAIRING_POLL_INTERVAL_MS: 3 * 1000,
  PAIRING_POLL_TIMEOUT_MS: 10 * 60 * 1000, // how long the TV waits for the phone to finish

  // Slideshow behavior
  SLIDE_INTERVAL_MS: 15 * 1000, // 15 seconds per requirement
  HISTORY_MAX: 50, // how many recently-shown photos Left/Right can browse back through
  PREFETCH_DEPTH: 3, // how many upcoming photos to have fetched + image-preloaded ahead of time

  // Shows the wa id + meta.filename as a small on-screen overlay (see
  // renderPhoto) — handy for correlating what's on screen against
  // ares-inspect/LAN-server logs while debugging (e.g. the HEIC
  // decode work — also see debugShowPhoto() near the bottom of this
  // file), but it's raw debug info, not really "ambient" content —
  // flip to false once you're done troubleshooting and just want
  // date + location.
  SHOW_FILENAME_OVERLAY: true,

  // Live clock (current time + date) in the top-right corner. Uses the
  // TV's own locale and timezone settings, so 12h/24h and date order
  // follow whatever the TV is set to. Set false to hide it entirely.
  SHOW_CLOCK: true,

  // wa.filetype values considered "an image" — adjust here if the
  // actual stored values turn out to differ (see README.md note).
  IMAGE_FILETYPES: ["Image", "image/jpeg"],

  // JPEG quality used when re-encoding a decoded HEIC photo (see "HEIC
  // handling" below) — 0..1, passed straight to canvas.toBlob().
  HEIC_JPEG_QUALITY: 0.9,

  // Decoded HEIC photos are downscaled to fit inside this box before being
  // re-encoded as JPEG. The TV is 1920x1080, so full-resolution (12MP+)
  // output is pure memory cost: every displayed/preloaded <img> is decoded
  // to a full RGBA bitmap (~48MB at 12MP), which is what crashes the app
  // (and sometimes the TV) after a while.
  MAX_PHOTO_WIDTH: 3840, // 4K TV; drop to 1920x1080 if memory crashes return
  MAX_PHOTO_HEIGHT: 2160,

  // The HEIC worker's WASM heap only ever grows, so the worker is torn down
  // and restarted after this many decodes to hand the memory back.
  HEIC_WORKER_RECYCLE_EVERY: 8,

  // Diagnostics (see the DIAGNOSTICS section): timestamped console logging
  // of startup/photo-pipeline timing, plus a persisted breadcrumb trail so
  // the last log lines before a crash survive and are printed on next launch.
  DEBUG_LOG: true,
  DEBUG_BREADCRUMBS: 80, // log lines kept in localStorage
  DEBUG_HEARTBEAT_MS: 30 * 1000, // periodic memory/queue snapshot
};


/* ---------------------- DIAGNOSTICS ---------------------- */

// All timestamps are ms since the page started loading (performance.now()
// is relative to navigation start), so "+1234ms" reads as "1.2s after
// launch". Every dlog() line goes to the console AND into a small ring
// buffer persisted in localStorage: if the app (or the whole TV) dies, the
// next launch prints the tail of the previous session's log as a warning.
// The debug lines are not shown on screen. Read them with `ares-inspect`;
// from its console, dumpDebug() prints the previous + current session.
const DBG_KEY = "ambient.debug.current";
const DBG_PREV_KEY = "ambient.debug.previousUnclean";
const dbgLines = [];
let dbgClean = false;
let firstPhotoLogged = false;

function dbgSave() {
  try {
    localStorage.setItem(DBG_KEY, JSON.stringify({ clean: dbgClean, at: new Date().toISOString(), lines: dbgLines }));
  } catch (_) {
    /* storage full/unavailable — logging must never break the app */
  }
}

function dlog(msg) {
  if (!CONFIG.DEBUG_LOG) return;
  const line = `[+${Math.round(performance.now())}ms] ${msg}`;
  console.log(line);
  dbgLines.push(line);
  if (dbgLines.length > CONFIG.DEBUG_BREADCRUMBS) dbgLines.shift();
  dbgSave();
}

/** Elapsed ms since `t0` (a performance.now() reading), as a string. */
function msSince(t0) {
  return `${Math.round(performance.now() - t0)}ms`;
}

function markCleanExit(reason) {
  dlog(`clean exit (${reason})`);
  dbgClean = true;
  dbgSave();
}

/** If the previous run never recorded a clean exit, keep its last log lines
 *  (under DBG_PREV_KEY) and print them. "Not clean" means: crash, out-of-
 *  memory kill, TV power loss, or webOS simply closing the app without
 *  firing pagehide — the breadcrumbs tell you which (e.g. a decode was in
 *  flight and heap was climbing = memory). */
(function reportPreviousSession() {
  try {
    const raw = localStorage.getItem(DBG_KEY);
    if (!raw) return;
    const prev = JSON.parse(raw);
    if (prev && prev.clean === false && prev.lines && prev.lines.length) {
      localStorage.setItem(DBG_PREV_KEY, raw);
      console.warn(
        `PREVIOUS SESSION DID NOT RECORD A CLEAN EXIT (last log written ${prev.at}). ` +
          `Last ${prev.lines.length} lines:\n${prev.lines.join("\n")}`
      );
    } else {
      console.log("Previous session ended cleanly.");
    }
  } catch (_) {
    /* ignore corrupt breadcrumbs */
  }
})();

/** Console helper: prints the stored previous-unclean session and the
 *  current one. Call dumpDebug() from the ares-inspect console. */
window.dumpDebug = function dumpDebug() {
  let prev = null;
  try {
    prev = JSON.parse(localStorage.getItem(DBG_PREV_KEY));
  } catch (_) {
    /* none */
  }
  console.log(`--- previous unclean session (${prev ? prev.at : "none recorded"}) ---\n${prev ? prev.lines.join("\n") : ""}`);
  console.log(`--- current session ---\n${dbgLines.join("\n")}`);
};

function dmem() {
  const mb = (n) => Math.round(n / 1048576);
  const parts = [];
  const m = performance.memory; // Chromium-only, non-standard; absent on some builds
  if (m) parts.push(`jsHeap ${mb(m.usedJSHeapSize)}MB used / ${mb(m.totalJSHeapSize)}MB total (limit ${mb(m.jsHeapSizeLimit)}MB)`);
  const blobs = history.concat(upcoming).filter((x) => x && x.displayUrl && x.displayUrl.startsWith("blob:")).length;
  parts.push(`history ${history.length}, queue ${upcoming.length}, blobUrls ${blobs}`);
  parts.push(`heicWorker ${heicWorker ? "up" : "down"} (decodes ${heicDecodeCount}, crashes ${heicWorkerCrashes})`);
  return parts.join(" | ");
}

window.addEventListener("error", (e) => dlog(`window.onerror: ${e.message} @ ${(e.filename || "").split("/").pop()}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => dlog(`unhandledrejection: ${(e.reason && e.reason.message) || e.reason}`));
window.addEventListener("pagehide", () => markCleanExit("pagehide"));
document.addEventListener("visibilitychange", () => dlog(`visibility: ${document.visibilityState}`));

dlog(`app.js executing — script loading/parsing took ${Math.round(performance.now())}ms since launch`);
dlog(
  `env: ${navigator.userAgent} | screen ${screen.width}x${screen.height} | inner ${window.innerWidth}x${window.innerHeight} | dpr ${window.devicePixelRatio}`
);
try {
  // Which blocking <script>s cost the most before app.js could even start?
  performance
    .getEntriesByType("resource")
    .filter((r) => r.initiatorType === "script" || /\.js(\?|$)/.test(r.name))
    .forEach((r) => dlog(`  script ${r.name.split("/").slice(-2).join("/")}: ${Math.round(r.duration)}ms (ended +${Math.round(r.responseEnd)}ms)`));
} catch (_) {
  /* Resource Timing unavailable */
}

/* ---------------------- SUPABASE CLIENT ---------------------- */

// supabase-js UMD build (loaded via <script> in index.html) exposes a
// global `supabase` object with createClient — shadow-renamed here to
// `supabaseLib` so it doesn't collide with our own `supabaseClient`.
// eslint-disable-next-line no-undef
const supabaseLib = window.supabase;

const supabaseClient = supabaseLib.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true, // supabase-js manages its own localStorage keys
    autoRefreshToken: true,
    detectSessionInUrl: false, // no OAuth redirect ever lands on the TV itself
  },
});

/* ---------------------- DOM ---------------------- */

const el = {
  boot: document.getElementById("boot-screen"),
  pairing: document.getElementById("pairing-screen"),
  slideshow: document.getElementById("slideshow-screen"),

  connectStep: document.getElementById("pairing-step-connect"),
  connectQr: document.getElementById("connect-qr"),
  connectUrl: document.getElementById("connect-url"),
  connectStatus: document.getElementById("connect-status"),

  pairingError: document.getElementById("pairing-error"),

  layerA: document.getElementById("layer-a"),
  layerB: document.getElementById("layer-b"),
  overlayDate: document.getElementById("overlay-date"),
  overlayLocation: document.getElementById("overlay-location"),
  overlayFilename: document.getElementById("overlay-filename"),

  clock: document.getElementById("clock"),
  clockTime: document.getElementById("clock-time"),
  clockDate: document.getElementById("clock-date"),

  menuOverlay: document.getElementById("menu-overlay"),
  menuMain: document.getElementById("menu-main"),
  menuConfirm: document.getElementById("menu-confirm"),
  menuExit: document.getElementById("menu-exit"),
  menuLogout: document.getElementById("menu-logout"),
  menuConfirmNo: document.getElementById("menu-confirm-no"),
  menuConfirmYes: document.getElementById("menu-confirm-yes"),

  keepalive: document.getElementById("keepalive"),
};

function showScreen(name) {
  el.boot.classList.add("hidden");
  el.pairing.classList.add("hidden");
  el.slideshow.classList.add("hidden");
  ({ boot: el.boot, pairing: el.pairing, slideshow: el.slideshow })[name].classList.remove("hidden");
}

function showError(message) {
  el.pairingError.textContent = message;
  el.pairingError.classList.remove("hidden");
}

function hideError() {
  el.pairingError.classList.add("hidden");
  el.pairingError.textContent = "";
}

/** RFC 4122 v4 UUID, without relying on crypto.randomUUID (unavailable on
 *  older Chromium builds that some webOS versions ship with). Used here
 *  as the TV's pairing session id — treat it like a short-lived credential. */
function uuidv4() {
  const bytes = new Uint8Array(16);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

/* ============================================================
 * STEP A — Pairing (TV <-> mobile handoff via the web app + KV)
 * ============================================================ */

/** Polls the web app until /api/auth/tv-poll has tokens waiting for this session id. */
function pollTvHandoff(tvSessionId) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + CONFIG.PAIRING_POLL_TIMEOUT_MS;
    const poll = async () => {
      if (Date.now() > deadline) {
        reject(new Error("Pairing timed out before it was completed. Please try again."));
        return;
      }
      try {
        const res = await fetch(`${CONFIG.WEBAPP_URL}/api/auth/tv-poll?sessionId=${tvSessionId}`);
        if (res.status === 200) {
          const body = await res.json();
          resolve({ access_token: body.access_token, refresh_token: body.refresh_token });
          return;
        }
        // 202 (pending) or a transient error — keep polling either way.
      } catch (networkErr) {
        // keep polling through transient network errors
      }
      setTimeout(poll, CONFIG.PAIRING_POLL_INTERVAL_MS);
    };
    poll();
  });
}

/** Runs the full pairing UI + polling sequence, hydrates a Supabase
 *  session from the resulting tokens, and returns that session. */
async function runPairing() {
  showScreen("pairing");
  el.connectStep.classList.remove("hidden");
  hideError();
  el.connectStatus.textContent = "Preparing…";

  const tvSessionId = uuidv4();
  const loginUrl = `${CONFIG.WEBAPP_URL}/tv-login?session=${tvSessionId}`;

  el.connectUrl.textContent = loginUrl.replace(/^https?:\/\//, "");
  el.connectQr.innerHTML = "";
  // eslint-disable-next-line no-undef
  new QRCode(el.connectQr, { text: loginUrl, width: 960, height: 960 }); // 4K layout: 2x the old 480px
  el.connectStatus.textContent = "Waiting for sign-in on your phone…";

  const tokens = await pollTvHandoff(tvSessionId);

  const { data, error } = await supabaseClient.auth.setSession({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
  });
  if (error) throw error;

  el.connectStep.classList.add("hidden");
  return data.session;
}

/* ============================================================
 * STEP B — Photo data (wa + hashes tables)
 * ============================================================ */

/**
 * Fetches a single photo's metadata by its wa id — that's `wa.id`,
 * the `wa` table's own primary key, NOT `id_hash` (which is just the
 * join key to `hashes` and was never meant to be user-facing)
 * directly, rather than picking a random one. Used by the
 * debugShowPhoto() console helper (see the bottom of this file) to
 * pull up one specific photo — e.g. to re-inspect exactly the file a
 * previous decode failure named — by the same id shown in the
 * overlay/logged to console.
 */
async function fetchPhotoByWaId(waId) {
  const { data: waRows, error: waError } = await supabaseClient.from("wa").select("id, id_hash").eq("id", waId).limit(1);

  if (waError) throw waError;
  const waRow = waRows && waRows[0];
  if (!waRow) throw new Error(`No wa row found for id ${waId}.`);
  if (!waRow.id_hash) throw new Error(`wa row ${waId} has no id_hash.`);

  return fetchPhotoByWaRow(waRow);
}

/**
 * Shared tail end for both fetchRandomPhoto() and fetchPhotoByWaId()
 * above: given a `wa` row (just its `id` and `id_hash`), fetches the
 * joined `hashes` row and attaches both the wa `id` (as `meta.waId`,
 * shown on screen and logged) and `id_hash` (as `meta.hashId`). The
 * latter used to be purely an internal join key, but the photo server
 * now needs it too: several `wa` rows can share the same `filename`
 * (WhatsApp's own download naming isn't unique), and duplicates are
 * disambiguated on disk as "name.jpg", "name(1).jpg", "name(2).jpg" —
 * the server picks the right one by matching each candidate's EXIF
 * date against this specific hashes row's timestamp, which requires
 * knowing which hashes row (i.e. which hash_id) is being requested.
 */
async function fetchPhotoByWaRow(waRow) {
  const th = performance.now();
  const { data: hashRows, error: hashError } = await supabaseClient
    .from("hashes")
    // lat/lon are plain columns; the place name lives in the small
    // location_names lookup table (hashes.location_name_id -> location_names),
    // embedded here via PostgREST. location_names needs its own RLS policy
    // (see README) or this embed silently comes back null.
    .select("filename, lat, lon, timestamp, location_names(value)")
    .eq("id", waRow.id_hash)
    .limit(1);

  if (hashError) throw hashError;
  const meta = hashRows && hashRows[0];
  if (!meta) throw new Error(`No hashes row found for wa id ${waRow.id} (id_hash ${waRow.id_hash}).`);
  // Flatten the embed so the rest of the app keeps reading meta.location_name.
  meta.location_name = meta.location_names ? meta.location_names.value : null;
  delete meta.location_names;

  meta.waId = waRow.id;
  meta.hashId = waRow.id_hash;
  // Logged at fetch time (not render time) so that if anything later
  // in the pipeline throws — HEIC decode, geocoding, whatever — the
  // console already shows which photo was in flight, right above the
  // error. Covers both the random path and debugShowPhoto(), since
  // both funnel through this one function.
  dlog(`Fetched wa id ${waRow.id} — ${meta.filename} (hashes query ${msSince(th)})`);
  return meta;
}

/**
 * Picks one random eligible row from `wa` and returns its joined
 * metadata from `hashes`. PostgREST's query builder has no direct
 * "order by random()", so this is a count-then-random-offset pair of
 * requests rather than one round trip. Fine here: each result is only
 * needed once every SLIDE_INTERVAL_MS, not in a tight loop.
 */
async function fetchRandomPhoto() {
  const tq = performance.now();
  const { count, error: countError } = await supabaseClient
    .from("wa")
    .select("id_hash", { count: "exact", head: true })
    .not("id_hash", "is", null)
    .eq("processed", true)
    .in("filetype", CONFIG.IMAGE_FILETYPES);

  if (countError) throw countError;
  if (!count) throw new Error("No eligible photos found in the wa table.");

  dlog(`query: wa count = ${count} (${msSince(tq)})`);
  const offset = Math.floor(Math.random() * count);

  const { data: waRows, error: waError } = await supabaseClient
    .from("wa")
    .select("id, id_hash")
    .not("id_hash", "is", null)
    .eq("processed", true)
    .in("filetype", CONFIG.IMAGE_FILETYPES)
    .order("id_hash", { ascending: true }) // deterministic order so the offset is meaningful
    .range(offset, offset);

  if (waError) throw waError;
  const waRow = waRows && waRows[0];
  if (!waRow || !waRow.id_hash) throw new Error("Random wa row had no id_hash.");
  dlog(`query: wa row at offset ${offset} = id ${waRow.id} (${msSince(tq)} since start of picking)`);

  return fetchPhotoByWaRow(waRow);
}

/**
 * location_names.value (reached via hashes.location_name_id) looks like:
 *   "Holon\nEstimated location - \nLearn more"
 * The actual place name is the first line; the rest is Google Photos'
 * own UI boilerplate, not meaningful metadata.
 */
function parseLocationName(raw) {
  if (!raw) return "";
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const name = lines[0] || "";
  const lower = name.toLowerCase();
  // Google Photos shows "Add a location" when nothing's tagged, and
  // some rows carry the literal string "Unknown location" — neither
  // is a real place name, so treat both the same as an empty field
  // (formatLocation falls back to reverse-geocoded coords, then to
  // nothing).
  if (lower === "add a location" || lower === "unknown location") return "";
  return name;
}

/** hashes.lat / hashes.lon (float8 columns) as {lat, lng}, or null when the
 *  photo has no location. (Used to be parsed out of a Google Maps URL stored
 *  in hashes.location.) */
function metaCoords(meta) {
  if (meta.lat == null || meta.lon == null) return null;
  return { lat: meta.lat, lng: meta.lon };
}

/**
 * Reverse geocoding (coords -> place name) via Nominatim's free public
 * API (OpenStreetMap data, no API key, CORS-enabled — confirmed
 * against their own usage docs rather than assumed). Two things their
 * usage policy asks for that matter here:
 *   - Max ~1 request/second. `geocodeChain` serializes every call
 *     (even concurrent ones from prefetching several photos in a row)
 *     through one queue, each waiting out GEOCODE_MIN_INTERVAL_MS
 *     since the last actual request — not per-caller, app-wide.
 *   - Identify the application. Browsers block scripts from setting a
 *     custom User-Agent header (it's on the fetch spec's forbidden
 *     header list), so this relies on the Referer header the browser
 *     sends automatically instead, which does identify this app's own
 *     domain — the commonly-accepted workaround for browser-side
 *     Nominatim usage.
 * `zoom=18` (confirmed against Nominatim's own docs) asks for
 * building-level detail — their highest. `extractPlaceName()` then
 * picks the most specific level actually present in the response
 * (a named feature, then a street address, then a neighbourhood,
 * falling back to city/country) rather than only ever reading the
 * city-level fields.
 * `geocodeCache` is keyed to ~11m buckets (4 decimal places) — tight
 * enough that neighboring buildings/streets don't collide and share a
 * cached name now that results are this specific, while still
 * deduping near-identical GPS readings (a few meters of jitter) from
 * repeated shots at the same spot.
 */
const geocodeCache = new Map(); // "lat,lng" (4dp, ~11m) -> place name string | null
const GEOCODE_MIN_INTERVAL_MS = 1100;
let lastGeocodeAt = 0;
let geocodeChain = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractPlaceName(nominatimJson) {
  const address = nominatimJson && nominatimJson.address;
  if (!address) return null;

  // Every level Nominatim returned, most specific first — not just
  // the single most specific one. Per-level values, most to least
  // specific:
  const name = nominatimJson.name || null; // a landmark/business/named road, if the coordinate resolved to one
  const street = [address.house_number, address.road].filter(Boolean).join(" ") || null;
  const neighborhood = address.neighbourhood || address.suburb || address.quarter || null;
  const city = address.city || address.town || address.village || address.municipality || null;
  const country = address.country || null;

  // Joined together and deduplicated (a level can repeat another —
  // e.g. a city-state where `city` and `country` come back the same)
  // rather than picking just one.
  const parts = [name, street, neighborhood, city, country].filter(Boolean);
  const deduped = parts.filter((part, i) => parts.indexOf(part) === i);

  return deduped.length ? deduped.join(", ") : null;
}

function reverseGeocode(coords) {
  const key = `${coords.lat.toFixed(4)},${coords.lng.toFixed(4)}`;
  if (geocodeCache.has(key)) return Promise.resolve(geocodeCache.get(key));

  const run = async () => {
    const wait = GEOCODE_MIN_INTERVAL_MS - (Date.now() - lastGeocodeAt);
    if (wait > 0) await sleep(wait);
    lastGeocodeAt = Date.now();
    const tg = performance.now();

    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${coords.lat}&lon=${coords.lng}&zoom=18&addressdetails=1`
      );
      if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
      const place = extractPlaceName(await res.json());
      geocodeCache.set(key, place);
      dlog(`geocode ${key} -> ${place || "(none)"} (throttle wait ${Math.max(0, Math.round(wait))}ms + request ${msSince(tg)})`);
      return place;
    } catch (err) {
      console.error("Reverse geocoding failed:", err);
      geocodeCache.set(key, null); // don't re-hit the same failing coords on every prefetch
      return null;
    }
  };

  // Chained (not Promise.all'd) so overlapping prefetches still hit
  // Nominatim one at a time, in order, regardless of how many photos
  // are being prefetched concurrently.
  const task = geocodeChain.then(run, run);
  geocodeChain = task.catch(() => {});
  return task;
}

/**
 * Combines the human-entered location_name (if present and not
 * Google Photos' "Add a location" placeholder) with a place name
 * reverse-geocoded from the raw coordinates — shown together rather
 * than one as a fallback for the other, since they're often different
 * levels of detail (Google Photos' own "Holon" vs. a fuller "Holon,
 * Israel" from the coordinates). `meta.geocodedPlace` is attached
 * during prefetch (see fetchAndPreloadOne) so this itself stays
 * synchronous — formatLocation is called from the render path, which
 * shouldn't be blocked on a network request.
 */
function formatLocation(meta) {
  const name = parseLocationName(meta.location_name);
  const geocoded = meta.geocodedPlace;

  const parts = [];
  if (name) parts.push(name);
  // Skip the geocoded part if it's just a more verbose restatement of
  // the same place (e.g. name "Holon", geocoded "Holon, Israel").
  if (geocoded && !(name && geocoded.toLowerCase().startsWith(name.toLowerCase()))) {
    parts.push(geocoded);
  }
  if (parts.length > 0) return parts.join(" · ");

  // Geocoding hasn't resolved (still in flight, or failed) and there's
  // no location_name either — last-resort raw coordinates.
  const coords = metaCoords(meta);
  if (coords) return `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`;

  return "";
}

function formatTimestamp(meta) {
  if (!meta.timestamp) return "";
  const d = new Date(meta.timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

function photoImageUrl(meta) {
  // hash_id lets the server pick the right file when meta.filename maps
  // to more than one on-disk file (see the comment on fetchPhotoByWaRow
  // for why that happens and how the server resolves it). Harmless to
  // send even when the filename turns out to be unique — the server
  // only uses it if there's more than one candidate.
  const base = `${CONFIG.PHOTO_SERVER_URL}/${encodeURIComponent(meta.filename)}`;
  return meta.hashId ? `${base}?hash_id=${encodeURIComponent(meta.hashId)}` : base;
}

/* ============================================================
 * HEIC handling
 *
 * webOS's Chromium build has no native HEIC decoder (that codec is
 * WebKit/Safari-only) — a plain <img> silently fails on these even
 * though the LAN photo server serves the bytes fine (200 OK, visible
 * in its own access log). `wa.filetype` doesn't distinguish HEIC from
 * JPEG (WhatsApp media rows are just generically "Image"), so these
 * reach the browser and only fail once it tries to decode them.
 *
 * Rather than converting at ingest time or on the LAN server, this
 * decodes HEIC -> JPEG right here on the TV, in a Web Worker, using a
 * locally vendored WASM build of libheif (vendor/libheif/) — see
 * CLAUDE.md for the full reasoning on why the TV rather than the
 * server. If the worker can't start at all (untested: some webOS
 * builds restrict Worker creation from a file:// origin, which is how
 * this app actually runs once installed), everything below falls
 * back to running the same decode on the main thread instead — slower
 * and briefly blocking, but still correct. Watch `ares-inspect` the
 * first time this runs on the real TV for either the worker-crashed
 * console.error below or "Could not start HEIC worker" to know which
 * path it's actually taking.
 * ============================================================ */

function isHeic(filename) {
  return /\.hei[cf]$/i.test(filename || "");
}

let heicWorker = null;
let heicWorkerBroken = false;
let heicRequestId = 0;
let heicDecodeCount = 0; // decodes since the current worker started
let heicWorkerCrashes = 0;
const heicPending = new Map(); // id -> {resolve, reject}

/** Lazily starts the HEIC decode worker on first use. Returns null
 *  (rather than throwing) once the worker is known to be unusable, so
 *  callers can fall back to decoding on the main thread instead. */
function getHeicWorker() {
  if (heicWorkerBroken) return null;
  if (heicWorker) return heicWorker;

  try {
    heicWorker = new Worker("heic-worker.js");
  } catch (err) {
    console.error("Could not start HEIC worker, decoding on the main thread instead:", err);
    heicWorkerBroken = true;
    return null;
  }

  dlog("HEIC worker started");
  heicWorker.onmessage = (e) => {
    const { id, width, height, buffer, error } = e.data;
    const pending = heicPending.get(id);
    if (!pending) return; // stale/unknown id — ignore
    heicPending.delete(id);
    if (error) pending.reject(new Error(error));
    else pending.resolve({ width, height, buffer });
  };

  // If the worker dies mid-flight (crash, uncaught exception loading
  // the vendored bundle, etc.), every request currently in flight for
  // it can never resolve — reject them explicitly rather than hanging
  // a prefetch forever, and mark the worker broken so later HEIC
  // photos fall back to the main thread instead of retrying a dead
  // worker every time.
  // NOTE: despite the comment above, a crash does NOT fall back to
  // main-thread decoding any more: a worker that died is most likely out
  // of memory, and repeating the same decode on the main thread is what
  // takes the whole TV down. A fresh worker is started for the next photo
  // instead; after repeated crashes HEIC photos are skipped (see
  // decodeHeicToJpegBlob). Main-thread decoding is only used when the
  // Worker can't be constructed at all.
  heicWorker.onerror = (err) => {
    heicWorkerCrashes++;
    dlog(`HEIC worker CRASHED (#${heicWorkerCrashes}): ${(err && err.message) || err} | ${dmem()}`);
    console.error(`HEIC worker crashed (#${heicWorkerCrashes}):`, (err && err.message) || err);
    if (heicWorker) heicWorker.terminate();
    heicWorker = null;
    heicDecodeCount = 0;
    heicPending.forEach(({ reject }) => reject(new Error("HEIC worker crashed.")));
    heicPending.clear();
  };

  return heicWorker;
}

function decodeHeicViaWorker(worker, arrayBuffer) {
  const id = ++heicRequestId;
  return new Promise((resolve, reject) => {
    heicPending.set(id, { resolve, reject });
    // Transfer the buffer into the worker rather than copying it —
    // it's a few MB for a typical phone photo.
    worker.postMessage({ id, bytes: arrayBuffer }, [arrayBuffer]);
  })
    .then(rgbaToJpegBlob)
    .then(
      (blob) => { recycleHeicWorkerIfDue(); return blob; },
      (err) => { recycleHeicWorkerIfDue(); throw err; }
    );
}

/** Restarts the worker every HEIC_WORKER_RECYCLE_EVERY decodes (when idle)
 *  so its ever-growing WASM heap is released back to the system. */
function recycleHeicWorkerIfDue() {
  heicDecodeCount++;
  if (heicWorker && heicPending.size === 0 && heicDecodeCount >= CONFIG.HEIC_WORKER_RECYCLE_EVERY) {
    dlog(`HEIC worker recycled after ${heicDecodeCount} decodes`);
    heicWorker.terminate();
    heicWorker = null;
    heicDecodeCount = 0;
  }
}

/** Same decode, run on the main thread — the fallback path when the
 *  Worker itself couldn't start (see getHeicWorker). window.libheif
 *  here comes from the same vendored bundle loaded via <script> in
 *  index.html, and — same caveat as heic-worker.js — is a factory
 *  function that must be called and awaited to get the actual
 *  initialized module, not an already-ready object. Cached the same
 *  way, but as a separate promise: this runs in a different JS
 *  context (main thread vs. Worker) than heic-worker.js's own copy,
 *  so the two can't share state even though they load the identical
 *  vendored file. */
let mainThreadLibheifModulePromise = null;
function getMainThreadLibheifModule() {
  if (!mainThreadLibheifModulePromise) {
    // eslint-disable-next-line no-undef
    mainThreadLibheifModulePromise = libheif();
  }
  return mainThreadLibheifModulePromise;
}

async function decodeHeicOnMainThread(arrayBuffer) {
  const heif = await getMainThreadLibheifModule();
  const decoder = new heif.HeifDecoder();
  const images = decoder.decode(new Uint8Array(arrayBuffer));
  const image = images && images[0];
  if (!image) throw new Error("No image found in HEIC data.");

  const width = image.get_width();
  const height = image.get_height();
  const rgba = new Uint8ClampedArray(width * height * 4);

  const decoded = await new Promise((resolve, reject) => {
    image.display({ data: rgba, width, height }, (displayData) => {
      if (!displayData) reject(new Error("libheif image.display() failed."));
      else resolve({ width, height, buffer: rgba.buffer });
    });
  });
  return rgbaToJpegBlob(decoded);
}

/** Shared final step for both decode paths above: paint raw RGBA
 *  pixels onto a plain <canvas> and re-encode as JPEG. This needs the
 *  main thread either way (no OffscreenCanvas dependency — see
 *  heic-worker.js's header comment), but it's a native browser
 *  operation, not JS-level pixel work, so it's cheap relative to the
 *  actual HEIF decode. */
function rgbaToJpegBlob({ width, height, buffer }) {
  dlog(`HEIC decoded: ${width}x${height} (${Math.round((width * height * 4) / 1048576)}MB raw RGBA)`);
  const full = document.createElement("canvas");
  full.width = width;
  full.height = height;
  full.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);

  // Downscale to the screen size (never upscale) — see MAX_PHOTO_WIDTH.
  const scale = Math.min(1, CONFIG.MAX_PHOTO_WIDTH / width, CONFIG.MAX_PHOTO_HEIGHT / height);
  let out = full;
  if (scale < 1) {
    out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(width * scale));
    out.height = Math.max(1, Math.round(height * scale));
    const ctx = out.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(full, 0, 0, out.width, out.height);
  }

  // Canvas backing stores aren't reliably freed on webOS until the canvas
  // is shrunk — do that as soon as the JPEG has been produced.
  const release = () => {
    full.width = full.height = 0;
    out.width = out.height = 0;
  };

  return new Promise((resolve, reject) => {
    out.toBlob(
      (blob) => {
        release();
        if (blob) {
          dlog(`JPEG re-encoded: ${Math.round(blob.size / 1024)}KB`);
          resolve(blob);
        } else reject(new Error("canvas.toBlob() produced no JPEG blob."));
      },
      "image/jpeg",
      CONFIG.HEIC_JPEG_QUALITY
    );
  });
}

function decodeHeicToJpegBlob(arrayBuffer) {
  if (heicWorkerCrashes >= 5) {
    return Promise.reject(new Error("HEIC decoding disabled after repeated worker crashes."));
  }
  const worker = getHeicWorker();
  return worker ? decodeHeicViaWorker(worker, arrayBuffer) : decodeHeicOnMainThread(arrayBuffer);
}

/** Sniffs the actual format of bytes that were fetched because the
 *  filename said HEIC — confirmed in practice: at least one WhatsApp-
 *  sourced file (`IMG_7354.HEIC`) is named `.HEIC` but is already
 *  JPEG-encoded (`FF D8 FF E0...`), almost certainly WhatsApp's own
 *  HEIC->JPEG conversion (for cross-platform compatibility) having
 *  kept the original filename. So this can't just validate — it
 *  needs to say what to actually do next:
 *    - {kind: "heic"}                  — genuine ISO-BMFF/HEIF container (has
 *                                         the "ftyp" box at offset 4) — decode it.
 *    - {kind: "browser-native", mime}  — already JPEG/PNG despite the
 *                                         extension — no decode needed at all.
 *    - throws                          — not an image we can do anything
 *                                         with (HTML error page, empty body,
 *                                         genuinely unrecognized bytes) — with
 *                                         a guess and a hex dump, rather than
 *                                         only libheif's much less legible
 *                                         internal parse error ("No 'ftyp'
 *                                         box...") after a wasted decode. */
function sniffHeicNamedFile(bytes, url) {
  const view = new Uint8Array(bytes);
  const isFtyp = view.length >= 8 && view[4] === 0x66 && view[5] === 0x74 && view[6] === 0x79 && view[7] === 0x70; // "ftyp"
  if (isFtyp) return { kind: "heic" };

  if (view[0] === 0xff && view[1] === 0xd8) return { kind: "browser-native", mime: "image/jpeg" };
  if (view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47) return { kind: "browser-native", mime: "image/png" };

  const hex = Array.from(view.slice(0, 16))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");

  let guess = "unrecognized format";
  if (view.length === 0) guess = "empty response body";
  else if (/^\s*(<!doctype|<html)/i.test(String.fromCharCode(...view.slice(0, 15))))
    guess = "looks like an HTML page, not an image — wrong URL, or the LAN server returned an error page with a 200 status?";

  throw new Error(
    `${url} doesn't look like a valid HEIF/HEIC file (no 'ftyp' box at offset 4), nor a JPEG/PNG we can just display directly — ${guess}. First ${
      view.length < 16 ? view.length : 16
    } bytes: ${hex || "(none)"}; ${view.length} bytes total.`
  );
}

/** Returns the URL renderPhoto/preloadImage should actually use: the
 *  LAN server URL directly for anything the browser can decode
 *  natively, or a locally-decoded blob: URL for HEIC/HEIF (or for a
 *  HEIC-named file that turns out to already be JPEG/PNG — see
 *  sniffHeicNamedFile). The caller is responsible for eventually
 *  revoking that blob URL (see revokeDisplayUrl) — it isn't cleaned
 *  up automatically, and this app runs unattended for weeks at a time. */
async function resolvePhotoDisplayUrl(meta) {
  const rawUrl = photoImageUrl(meta);
  if (!isHeic(meta.filename)) return rawUrl;

  const tDl = performance.now();
  const res = await fetch(rawUrl);
  if (!res.ok) throw new Error(`Photo server returned ${res.status} for ${meta.filename}`);
  const bytes = await res.arrayBuffer();
  dlog(`${meta.filename}: downloaded ${(bytes.byteLength / 1048576).toFixed(1)}MB in ${msSince(tDl)}`);

  const sniff = sniffHeicNamedFile(bytes, rawUrl);
  if (sniff.kind === "browser-native") {
    // Already fetched the bytes — no need to re-fetch via the raw URL
    // and no need to decode; just wrap what we have with the right
    // mime type and use it exactly like any other browser-native image.
    console.log(`${meta.filename} is named HEIC but is actually ${sniff.mime} — using it directly, no decode needed.`);
    return URL.createObjectURL(new Blob([bytes], { type: sniff.mime }));
  }

  const tDec = performance.now();
  const jpegBlob = await decodeHeicToJpegBlob(bytes);
  dlog(`${meta.filename}: HEIC decode+re-encode took ${msSince(tDec)} | ${dmem()}`);
  return URL.createObjectURL(jpegBlob);
}

/** Releases a blob: URL created by resolvePhotoDisplayUrl. Safe to
 *  call on any meta, HEIC-derived or not — a no-op on a plain server
 *  URL. Must be called exactly once a photo is truly done with
 *  (evicted from history, or discarded on logout): call it too early
 *  and a still-visible/still-navigable-back-to <img> goes blank;
 *  never call it and the app slowly leaks memory over its normal
 *  weeks-at-a-time uptime. */
function revokeDisplayUrl(meta) {
  if (meta && meta.displayUrl && meta.displayUrl.startsWith("blob:")) {
    URL.revokeObjectURL(meta.displayUrl);
  }
}

/* ============================================================
 * STEP C — Slideshow engine
 * ============================================================ */

let visibleLayer = el.layerA;
let hiddenLayer = el.layerB;
let slideTimer = null;

// Each photo is fetched fresh rather than drawn from a pre-loaded
// playlist, so a small rolling buffer is what makes manual "previous"
// possible — otherwise there'd be nothing to go back to.
let history = [];
let historyIndex = -1; // pointer into history; -1 = nothing shown yet

// Forward-looking counterpart to `history`: photos already fetched
// from Supabase AND already image-preloaded, ready to display
// instantly. Without this, every skip (manual or auto-advance) would
// have to wait on a full round trip plus an image load before
// anything appeared. `renderPhoto` still calls `preloadImage` itself
// when consuming from here, but since the browser already has the
// image cached from the prefetch, that resolves near-instantly.
let upcoming = [];
let toppingUpQueue = false; // guards against overlapping top-up calls

/** Local HTTP server is assumed unauthenticated on the home LAN, so a
 *  plain <img> load (no Bearer-token blob workaround like the old
 *  Google Photos code needed) is enough. */
function preloadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const tImg = performance.now();
    img.onload = () => {
      const mp = (img.naturalWidth * img.naturalHeight) / 1e6;
      dlog(`image loaded: ${url.startsWith("blob:") ? "blob" : url.split("?")[0].split("/").pop()} ${img.naturalWidth}x${img.naturalHeight} (${mp.toFixed(1)}MP ≈ ${Math.round(mp * 4)}MB decoded) in ${msSince(tImg)}`);
      resolve(url);
    };
    img.onerror = () => reject(new Error(`Image failed to load: ${url}`));
    img.src = url;
  });
}

/** Resolves the URL renderPhoto should actually display — decoding
 *  HEIC to a blob: URL first if needed (see resolvePhotoDisplayUrl)
 *  — and confirms the browser can load it, storing the result on
 *  `meta.displayUrl`. Split out from fetchAndPreloadOne so it can run
 *  concurrently with reverseGeocode below, same as the plain
 *  preloadImage() call this replaces did before HEIC support existed. */
async function resolveAndPreload(meta) {
  const displayUrl = await resolvePhotoDisplayUrl(meta);
  await preloadImage(displayUrl);
  meta.displayUrl = displayUrl;
}

/** Fetches one random photo's metadata, preloads its (possibly
 *  HEIC-decoded) image, and reverse-geocodes its coordinates (if any)
 *  — all before resolving, so everything renderPhoto/formatLocation
 *  need is already on `meta` by the time this photo is actually
 *  shown. Image resolution/preload and geocoding are independent
 *  network calls to different services, so they run concurrently
 *  rather than one after another. */
async function fetchAndPreloadOne({ blockOnGeocode = true } = {}) {
  const meta = await fetchRandomPhoto();
  const coords = metaCoords(meta);
  const geocodePromise = coords ? reverseGeocode(coords) : Promise.resolve(null);

  if (!blockOnGeocode) {
    // First-photo fast path: Nominatim is throttled to ~1 req/sec and can
    // be slow, and the image doesn't depend on it. Show the photo as soon
    // as it's loaded; the place name fills into the overlay when it lands.
    geocodePromise.then((place) => {
      meta.geocodedPlace = place;
      if (history[historyIndex] === meta) {
        el.overlayLocation.textContent = formatLocation(meta);
      }
    });
    await resolveAndPreload(meta);
    return meta;
  }

  const [, geocodedPlace] = await Promise.all([resolveAndPreload(meta), geocodePromise]);
  meta.geocodedPlace = geocodedPlace;
  return meta;
}

/** Tops the prefetch queue back up to CONFIG.PREFETCH_DEPTH, one photo
 *  at a time. Fire-and-forget from callers — never awaited on the
 *  critical path of showing the current slide. Stops (rather than
 *  retrying in a tight loop) on the first failure; the next slide
 *  advance calls this again anyway. */
async function topUpQueue() {
  if (toppingUpQueue) return;
  toppingUpQueue = true;
  try {
    while (upcoming.length < CONFIG.PREFETCH_DEPTH) {
      try {
        const ready = await fetchAndPreloadOne();
        upcoming.push(ready);
        dlog(`prefetch: ready ${ready.waId} ${ready.filename} (queue ${upcoming.length}/${CONFIG.PREFETCH_DEPTH})`);
      } catch (err) {
        dlog(`prefetch FAILED: ${(err && err.message) || err}`);
        console.error("Prefetch failed, will retry on next advance:", err);
        break;
      }
    }
  } finally {
    toppingUpQueue = false;
  }
}

/** Returns the next not-yet-shown photo: from the prefetch queue if
 *  it's ready, or fetched inline as a fallback (e.g. right at boot,
 *  before the first top-up has had time to finish). */
async function takeNextUpcoming({ fast = false } = {}) {
  if (upcoming.length > 0) {
    dlog(`slide: taking from prefetch queue (${upcoming.length} ready)`);
    return upcoming.shift();
  }
  dlog(`slide: prefetch queue EMPTY — fetching inline${fast ? " (fast first-photo path)" : ""}`);
  try {
    return await fetchAndPreloadOne({ blockOnGeocode: !fast });
  } catch (err) {
    console.error("Failed to fetch next photo:", err);
    return null;
  }
}

/** Loads and crossfades in a specific photo's metadata. Returns false
 *  (without throwing) if the image failed to load, so callers can
 *  move on rather than getting stuck on one broken row. */
async function renderPhoto(meta) {
  // meta.displayUrl is set during prefetch (see resolveAndPreload) —
  // for HEIC photos this is a blob: URL from the on-TV decode.
  // Falling back to the raw server URL here would just reproduce the
  // original "Image failed to load" bug for those photos, so only
  // fall back to it for metas that somehow skipped prefetch entirely.
  const url = meta.displayUrl || photoImageUrl(meta);
  try {
    await preloadImage(url);
  } catch (e) {
    console.error(e);
    dlog(`render FAILED for wa id ${meta.waId} ${meta.filename}: ${e.message}`);
    return false;
  }

  hiddenLayer.src = url;
  el.overlayDate.textContent = formatTimestamp(meta);
  el.overlayLocation.textContent = formatLocation(meta);
  el.overlayFilename.textContent = CONFIG.SHOW_FILENAME_OVERLAY ? `${meta.waId} — ${meta.filename}` : "";

  // Crossfade: fade the new layer in, fade the old one out, then swap roles.
  hiddenLayer.classList.add("visible");
  visibleLayer.classList.remove("visible");
  [visibleLayer, hiddenLayer] = [hiddenLayer, visibleLayer];
  dlog(`render: wa id ${meta.waId} ${meta.filename} on screen | ${dmem()}`);
  if (!firstPhotoLogged) {
    firstPhotoLogged = true;
    dlog("*** FIRST PHOTO ON SCREEN ***");
  }

  // hiddenLayer is now the layer that just faded out. Once the crossfade is
  // done, drop its image so the browser can free that photo's decoded
  // bitmap (otherwise two full bitmaps stay resident indefinitely).
  const faded = hiddenLayer;
  setTimeout(() => {
    if (!faded.classList.contains("visible")) faded.removeAttribute("src");
  }, 2500);
  return true;
}

async function showNextSlide({ fast = false } = {}) {
  let meta;
  let consumedFromQueue = false;

  if (historyIndex < history.length - 1) {
    // Stepped backward manually earlier — walk forward through the
    // buffered history before touching the prefetch queue at all.
    historyIndex++;
    meta = history[historyIndex];
  } else {
    meta = await takeNextUpcoming({ fast });
    if (!meta) {
      dlog("slide: no photo available this tick; will retry on next timer tick");
      return false; // next timer tick retries
    }
    consumedFromQueue = true;
    history.push(meta);
    // Evicting from history is the one place a shown photo is truly
    // discarded (see revokeDisplayUrl) — release its blob: URL, if any.
    if (history.length > CONFIG.HISTORY_MAX) revokeDisplayUrl(history.shift());
    historyIndex = history.length - 1;
  }

  const ok = await renderPhoto(meta);
  if (consumedFromQueue) topUpQueue(); // fire-and-forget; refill what was just consumed
  if (!ok) return showNextSlide({ fast }); // skip a broken row, try another immediately
  return true;
}

async function showPrevSlide() {
  if (historyIndex <= 0) return; // nothing earlier buffered yet
  historyIndex--;
  const ok = await renderPhoto(history[historyIndex]);
  if (!ok) showPrevSlide();
}

function restartSlideTimer() {
  clearInterval(slideTimer);
  slideTimer = setInterval(showNextSlide, CONFIG.SLIDE_INTERVAL_MS);
}

/** Manual navigation from the remote — jumps immediately and resets the
 *  auto-advance clock so it doesn't fire right on top of the manual one. */
function goToNextSlide() {
  showNextSlide();
  restartSlideTimer();
}

function goToPrevSlide() {
  showPrevSlide();
  restartSlideTimer();
}

/* ---------------------- Live clock ---------------------- */

let clockTimer = null;

function renderClock() {
  const now = new Date();
  el.clockTime.textContent = now.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  el.clockDate.textContent = now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

/** Idempotent — safe to call every time the slideshow (re)starts. Ticks
 *  every second rather than scheduling for the next minute boundary so a
 *  TV suspend/resume or system clock change can never leave it stale;
 *  the text only changes once a minute anyway. */
function startClock() {
  if (!CONFIG.SHOW_CLOCK) {
    el.clock.classList.add("hidden");
    return;
  }
  el.clock.classList.remove("hidden");
  renderClock();
  clearInterval(clockTimer);
  clockTimer = setInterval(renderClock, 1000);
}

function stopClock() {
  clearInterval(clockTimer);
  clockTimer = null;
}

function startSlideshow() {
  dlog("startSlideshow: slideshow screen + clock shown; fetching first photo");
  showScreen("slideshow");
  startClock();
  restartSlideTimer();
  // First photo gets the network to itself (no competing prefetch, no
  // waiting on geocoding); only once it's on screen do we start
  // filling the prefetch queue.
  showNextSlide({ fast: true }).then(topUpQueue, topUpQueue); // not .finally — old webOS Chromium lacks it
}

/* ============================================================
 * STEP D — Remote-control menu (exit, log out)
 * ============================================================ */

/** "Exit": closes the app. webOS closes a web app via window.close().
 *  The screensaver subscription is cancelled first (see "Screensaver
 *  suppression" in CLAUDE.md for why). In a desktop browser opened by
 *  the user, window.close() is a no-op and the slideshow just carries
 *  on — nothing is torn down before the call for that reason. */
function exitApp() {
  hideMenu();
  cancelScreenSaverBridge();
  markCleanExit("exitApp");
  window.close();
}

/** "Log Out" (reached through the menu's "Are you sure?" step, which
 *  defaults to No): clears the Supabase session and drops back to the
 *  sign-in QR, same as a fresh first run. There's no "Repick Photos"
 *  equivalent anymore — photos come from the wa/hashes tables rather
 *  than a per-session picker selection, so there's nothing to repick.
 *  (Right-arrow already works as an ad hoc "skip this one" during
 *  manual browsing — flag if a dedicated "shuffle" button is wanted
 *  instead.) */
async function logOut() {
  clearInterval(slideTimer);
  stopClock();
  // `upcoming` is intentionally left alone here — those photos (and
  // any blob: URLs already decoded for them) are still valid and get
  // shown after re-pairing; `history` is what's actually discarded.
  history.forEach(revokeDisplayUrl);
  history = [];
  historyIndex = -1;

  await supabaseClient.auth.signOut();

  hideError();
  boot();
}

let menuHideTimer = null;
const MENU_AUTO_HIDE_MS = 8000;
let menuView = "main"; // "main" (Exit / Log Out) or "confirm" (the log-out "Are you sure?")

function menuIsOpen() {
  return !el.menuOverlay.classList.contains("hidden");
}

function setMenuView(view) {
  menuView = view;
  el.menuMain.classList.toggle("hidden", view !== "main");
  el.menuConfirm.classList.toggle("hidden", view !== "confirm");
}

/** Opens on the main menu with Exit (the first button) focused, so
 *  OK again exits. Always resets to the main view, so an auto-hide
 *  while the log-out confirmation was up never reopens on it. */
function showMenu() {
  clearTimeout(menuHideTimer);
  setMenuView("main");
  el.menuOverlay.classList.remove("hidden");
  el.menuExit.focus();
  menuHideTimer = setTimeout(hideMenu, MENU_AUTO_HIDE_MS);
}

/** Log Out asks first, with No focused — a stray OK press cancels. */
function openLogoutConfirm() {
  setMenuView("confirm");
  el.menuConfirmNo.focus();
}

function closeLogoutConfirm() {
  setMenuView("main");
  el.menuLogout.focus();
}

/** The d-pad doesn't move focus between buttons on its own on webOS,
 *  so step through the visible panel's buttons by hand (no wrap). */
function moveMenuFocus(step) {
  const panel = menuView === "confirm" ? el.menuConfirm : el.menuMain;
  const buttons = Array.from(panel.querySelectorAll(".menu-btn"));
  const i = buttons.indexOf(document.activeElement);
  const next = i === -1 ? 0 : Math.max(0, Math.min(buttons.length - 1, i + step));
  buttons[next].focus();
}

function hideMenu() {
  clearTimeout(menuHideTimer);
  el.menuOverlay.classList.add("hidden");
}

/**
 * webOS's remote Back button is unreliable to detect by `e.key` alone —
 * different firmware/remote combos report it as `Backspace`, `Escape`,
 * or (most commonly on actual LG TVs) `e.key === "GoBack"` /
 * `"Unidentified"` with `e.keyCode === 461`. Check all of them rather
 * than trusting one. If Back still doesn't fire, use `ares-inspect` to
 * open remote DevTools and check the real `e.key`/`e.keyCode` values
 * this specific remote sends, then add them here.
 */
function isBackKey(e) {
  return e.keyCode === 461 || e.key === "GoBack" || e.key === "Backspace" || e.key === "Escape";
}

document.addEventListener("keydown", (e) => {
  if (el.slideshow.classList.contains("hidden")) return; // only during playback

  if (menuIsOpen()) {
    clearTimeout(menuHideTimer);
    menuHideTimer = setTimeout(hideMenu, MENU_AUTO_HIDE_MS);

    // Ignore key auto-repeat: holding OK to open the menu must not also
    // activate the button that just took focus (Exit, or Yes).
    if (e.repeat) {
      e.preventDefault();
      return;
    }

    if (isBackKey(e)) {
      // Back steps out of the log-out confirmation first, then dismisses.
      if (menuView === "confirm") closeLogoutConfirm();
      else hideMenu();
      e.preventDefault();
      return;
    }

    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      moveMenuFocus(1);
      e.preventDefault();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      moveMenuFocus(-1);
      e.preventDefault();
    }
    // Enter/OK activates the focused button natively.
    return;
  }

  // Menu closed: Left/Right browse photos manually; Back is a no-op
  // (nothing open to dismiss); anything else opens the menu.
  if (e.key === "ArrowRight") {
    goToNextSlide();
    e.preventDefault();
  } else if (e.key === "ArrowLeft") {
    goToPrevSlide();
    e.preventDefault();
  } else if (isBackKey(e)) {
    e.preventDefault();
  } else {
    showMenu();
    e.preventDefault();
  }
});

el.menuExit.addEventListener("click", exitApp);

el.menuLogout.addEventListener("click", openLogoutConfirm);

// "No" dismisses the whole menu rather than returning to it, so
// backing out of a log-out lands straight on the slideshow.
el.menuConfirmNo.addEventListener("click", hideMenu);

el.menuConfirmYes.addEventListener("click", () => {
  hideMenu();
  logOut();
});

/* ============================================================
 * Screensaver suppression (webOS TV)
 * ============================================================ */

/**
 * Primary mechanism: an invisible 1x1, muted, looping local video.
 * webOS explicitly exempts active video playback from the screensaver
 * at the OS level (see appinfo.json's "enablePigScreenSaver" docs) —
 * unlike the tvpower Luna service below, this needs no special
 * permission, so it isn't at the mercy of what a third-party .ipk is
 * allowed to call. Self-heals if the video is ever paused (some
 * webOS versions pause background <video> elements briefly during
 * transitions) by immediately resuming it.
 */
function startKeepaliveVideo() {
  if (!el.keepalive) return;
  const tryPlay = () => el.keepalive.play().catch((err) => console.error("Keepalive video play() failed:", err));
  el.keepalive.addEventListener("pause", tryPlay);
  el.keepalive.addEventListener("ended", tryPlay); // loop should handle this, but just in case
  tryPlay();
}

/**
 * Secondary, best-effort mechanism: webOS's own screensaver-defer Luna
 * handshake. This is likely what silently failed before — this call
 * (com.webos.service.tvpower) is a privileged system service, and a
 * plain third-party .ipk (not homebrew-rooted, not LG-signed) is often
 * denied access to it outright by the platform's ACG permission system,
 * with no visible error unless you're watching for it. Now logs both
 * the registration result and every deferral, so `ares-inspect` will
 * show plainly whether this is actually being allowed to run — check
 * those logs before assuming this half of the fix is the problem.
 *   1. Subscribe to registerScreenSaverRequest.
 *   2. Each time it calls back with state: "Active" (i.e. "about to
 *      start"), reply via responseScreenSaverRequest with ack: false,
 *      which defers it — and it'll ask again next cycle, so this just
 *      keeps saying no indefinitely for as long as the app is running.
 * Only exists inside the real webOS runtime (`WebOSServiceBridge`) —
 * this no-ops harmlessly when testing in a desktop browser via
 * `npx serve .`, so it's safe to always call.
 */
let screenSaverBridge = null;

/** Drops the screensaver subscription (best effort). Called before the
 *  app closes so the tvpower service isn't left mid-handshake. */
function cancelScreenSaverBridge() {
  if (!screenSaverBridge) return;
  try {
    screenSaverBridge.cancel();
  } catch (e) {
    console.error("Could not cancel the screensaver subscription:", e);
  }
  screenSaverBridge = null;
}

function suppressScreenSaverViaLuna() {
  if (typeof WebOSServiceBridge === "undefined") return; // not running on a real webOS TV

  try {
    const bridge = new WebOSServiceBridge();
    screenSaverBridge = bridge;
    bridge.onservicecallback = (msg) => {
      let message;
      try {
        message = JSON.parse(msg);
      } catch (e) {
        return;
      }

      if (message.returnValue === false) {
        // This is the "didn't work" case — almost certainly a denied
        // permission (ACG) rather than a code bug. errorCode/errorText
        // (when present) will say so explicitly.
        console.error("tvpower registerScreenSaverRequest denied:", message);
        return;
      }

      if (message.state === "Active") {
        bridge.call(
          "luna://com.webos.service.tvpower/power/responseScreenSaverRequest",
          JSON.stringify({
            clientName: "ambientPhotos",
            ack: false, // false = "not now" — keep deferring
            timestamp: message.timestamp,
          })
        );
      }
    };
    bridge.call(
      "luna://com.webos.service.tvpower/power/registerScreenSaverRequest",
      JSON.stringify({ subscribe: true, clientName: "ambientPhotos" })
    );
  } catch (e) {
    console.error("Screensaver suppression failed to register:", e);
  }
}

/* ============================================================
 * DEBUGGING — console helpers, callable from ares-inspect
 * ============================================================ */

/**
 * Pulls up one specific photo by its wa id (`wa.id` — the value shown
 * in the on-screen overlay and logged by fetchPhotoByWaRow() whenever
 * any photo is fetched — NOT id_hash, which stays internal) and
 * displays it immediately, bypassing the normal random selection.
 * Looks the row up in `wa` first to resolve its id_hash, then
 * continues exactly like the random path from there (see
 * fetchPhotoByWaId()). For re-inspecting exactly the file a previous
 * console error named, without waiting for random chance to show it
 * again.
 *
 * Call from the ares-inspect console with whatever value the on-screen
 * overlay or a console log line showed for that photo's wa id — e.g.
 * `debugShowPhoto(4821)` (check the overlay/console for the actual
 * value and type; it's whatever `wa.id`'s column type is).
 *
 * This is a one-off preview, not a queue operation: it doesn't touch
 * `history` or `upcoming`, so Left/Right browsing and the prefetch
 * queue are unaffected, and the normal slide timer will move on to
 * whatever's next in `upcoming` at its next interval as usual — this
 * just paints one photo in the meantime.
 */
window.debugShowPhoto = function debugShowPhoto(waId) {
  return (async () => {
    const meta = await fetchPhotoByWaId(waId);
    const coords = metaCoords(meta);
    await Promise.all([
      resolveAndPreload(meta),
      coords
        ? reverseGeocode(coords).then((place) => {
            meta.geocodedPlace = place;
          })
        : Promise.resolve(),
    ]);
    await renderPhoto(meta);
    console.log(`[debugShowPhoto] Rendered wa id ${meta.waId} — ${meta.filename}.`);
    return meta;
  })().catch((err) => {
    console.error(`[debugShowPhoto] Failed for wa id ${waId}:`, err);
    throw err;
  });
};

/* ============================================================
 * BOOT SEQUENCE
 * ============================================================ */

async function boot() {
  dlog("boot: start");
  showScreen("boot");
  try {
    const tSess = performance.now();
    const { data } = await supabaseClient.auth.getSession();
    dlog(`boot: getSession done in ${msSince(tSess)} (session ${data.session ? "found" : "NONE — pairing needed"})`);
    let session = data.session;

    if (!session) {
      session = await runPairing();
    }

    if (!session) {
      throw new Error("Sign-in did not produce a usable session.");
    }

    startSlideshow();
  } catch (err) {
    console.error(err);
    dlog(`boot: FAILED — ${(err && err.message) || err}`);
    showScreen("pairing");
    showError(err.message || "Something went wrong during setup.");
  }
}

suppressScreenSaverViaLuna(); // best-effort; check console via ares-inspect if in doubt
startKeepaliveVideo(); // primary mechanism — needs no special permission
boot();
setInterval(() => dlog(`heartbeat ${dmem()}`), CONFIG.DEBUG_HEARTBEAT_MS);
