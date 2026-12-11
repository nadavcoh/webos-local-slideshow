# CLAUDE.md — session recovery notes

This file exists so a new Claude session can get oriented on this
project quickly, without re-reading the whole chat history. It
summarizes *why* things are built the way they are — the README covers
*how* to set them up.

## What this is

An ambient photo slideshow for an LG webOS 4K TV, pulling from a
personal photo database rather than a live Google Photos album. Dark
16:9 "lean-back" UI, 15s crossfades, timestamp + full-detail location
overlay (name/street/neighbourhood/city/country, all levels Nominatim
returns — see "Reverse geocoding is deliberately maximal" below), plus
an optional wa-id + filename overlay, on by default — see
`CONFIG.SHOW_FILENAME_OVERLAY`, mainly useful while debugging (also
see `window.debugShowPhoto()`, below). Installed on the TV from a
webOS homebrew repo that `deploy-repo.yml` publishes (the same repo also hosts the
kids' player from `nadavcoh/kidtube-tv`, see "Second app" below); the earlier Action that
pushed the app to the TV over Tailscale (`deploy-webos.yml`) was removed on
2026-11-25 — see "Removed workflow: `deploy-webos.yml` (historical)" below.

## Architecture, and why it isn't the Google Photos thing anymore

This project originally ran on the Google Photos Picker API via a
`pairing-backend/` OAuth bridge — see "History: the Google Photos
era" below for why that existed and why it was retired. As of the
current architecture:

- **Auth**: Supabase (GitHub SSO), restricted to a single allowed
  GitHub user id (`29537286`, same pattern as `photo-match-next`;
  `tv-handoff` checks the user's GitHub identity, env `ALLOWED_GITHUB_ID`).
- **Photo data**: a `wa` table (photo metadata, one row per photo)
  joined against a `hashes` table (`wa.id_hash -> hashes.id`) for
  filename, location (`lat`/`lon`), the place name (`location_name_id` ->
  `location_names.value`), and timestamp. Same underlying
  database/schema as the `photo-match-next` project — both are fed by
  a separate `phash` ingest repo, not by anything in this repo. A
  small forward queue (`CONFIG.PREFETCH_DEPTH`) keeps a few upcoming
  photos already fetched, image-preloaded, and reverse-geocoded
  (coords → place name, via Nominatim) ahead of time, so skipping
  doesn't wait on a fresh round trip.
- **Photo bytes**: `server/photo_serve.py`, an unauthenticated HTTP
  server on a machine in the home LAN, serving files by filename. Not
  Supabase Storage, not Backblaze — a local server, but not a *bare
  static* one anymore: it also disambiguates duplicate filenames using
  `hash_id`, sent by the TV app on every request. Unlike the rest of
  this repo, it talks to Postgres directly (`psycopg2` + its own
  `server/config.json`, gitignored) rather than through Supabase's
  PostgREST/anon-key layer — those are privileged credentials and
  should never end up in `src/` or `webapp/`. See "Duplicate filenames
  on the LAN photo server" below.
- **TV-to-mobile auth handoff**: a small Next.js web app (separate
  deployment, in `webapp/` if pulled into this repo — see "Repo
  layout") with two API routes backed by Vercel KV:
  - `POST /api/auth/tv-handoff` — phone calls this after Supabase
    GitHub sign-in, sending `tvSessionId` + both tokens. Server
    re-verifies the access token against Supabase itself and checks
    the GitHub identity (id) server-side before writing to KV (5 min TTL) — the
    client's claimed identity is never trusted directly.
  - `GET /api/auth/tv-poll?sessionId=...` — TV polls this every ~3s;
    returns the tokens once available and deletes the KV record in
    the same request (not truly atomic — `@vercel/kv` has no
    `GETDEL` — but fine here since only the originating TV will ever
    poll a given session id).
  - `/tv-login` — the mobile landing page the QR code points at;
    drives the Supabase GitHub OAuth (implicit flow, tokens land in
    the URL hash) and calls `tv-handoff` once signed in. The sign-in
    passes `queryParams: { prompt: "select_account" }` so GitHub shows its
    account chooser, and a failed hand-off shows a "Use a different GitHub
    account" button (`switchAccount`: local sign-out, then sign-in again).
    Keep both when changing this page.

This is **not** a real OAuth Device Flow (RFC 8628) — no device code
is verified against GitHub/Supabase directly, and the TV's UUID is
just a pickup key for the KV relay. That's an intentional
simplification for a single-user app; don't describe it as Device
Flow in user-facing copy.

### Security model change from the Google Photos era

There's no shared secret gating the pairing URL anymore (the old
`PAIRING_SHARED_SECRET` had no equivalent introduced). A stranger who
finds this TV's QR/URL only reaches a GitHub sign-in page —
`tv-handoff` itself rejects anyone whose GitHub user id isn't
the allowed one, so gating the URL earlier would add nothing.
The Supabase anon key embedded in the TV app is meant to be
public/client-side; RLS policies on `wa`/`hashes` (scoped to the
owner's user id) are the actual access control — **if those policies
are missing, the TV app will silently get zero rows back, not an
error.** See README.md for the policy SQL.

## Repo layout

```
src/                    ← the actual webOS app (ares-package src)
  app.js                  Supabase/KV pairing client, wa/hashes fetching, slideshow
  heic-worker.js          off-main-thread HEIC->JPEG decode (see "HEIC photos" below)
  vendor/libheif/         vendored WASM build of libheif used by heic-worker.js + app.js
  index.html, style.css, appinfo.json
  icon.png, largeIcon.png        generic placeholders — see "App icon" below for the real one
  largeIcon.png.gpg              (repo owner adds this) real icon, GPG-encrypted
  secrets.local.js.example  copy → secrets.local.js (gitignored) for local testing
webapp/                 ← separate Next.js/Vercel deployment, NOT packaged into the TV app
  app/api/auth/tv-handoff/route.js   phone → KV, after verifying the Supabase token + GitHub id
  app/api/auth/tv-poll/route.js      TV polls this for the tokens
  app/tv-login/page.js                mobile landing page, drives Supabase GitHub sign-in
  lib/                                 cors.js, uuid.js, supabaseClient.js
server/                 ← LAN photo server, run manually on whichever machine holds the photos - NOT packaged/deployed by anything else in this repo
  photo_serve.py           serves photo bytes; resolves wa.filename collisions via ?hash_id= (see "Duplicate filenames" below)
  photo_serve_dryrun.py    read-only: reports every collision + what the resolver would pick, no server needed
  requirements.txt          Python deps for both scripts (Pillow>=9.4, pillow-heif, psycopg2-binary); `pip install -r server/requirements.txt`. Keep it in sync if either script gains a third-party import
  config.json               (repo owner adds this, gitignored) direct Postgres credentials - same shape as phash's own config.json, NOT the Supabase anon key
.github/workflows/deploy-repo.yml    ← package + publish .ipk + apps.json to Vercel behind Basic Auth; the TV installs from this homebrew repo (the workflow never touches the TV). Also builds and publishes nadavcoh/kidtube-tv (second app)
                           (deploy-webos.yml, the old Tailscale push to the TV, was removed 2026-11-25 — historical)
pairing-backend/        ← RETIRED — superseded by webapp/api/auth/*, safe to delete
                           once the new flow is confirmed working end-to-end
```

## Remote-control menu (exit, log out) + manual photo nav

While the slideshow is playing:

- **Left/Right arrows** step to the previous/next photo immediately and
  reset the 15s auto-advance clock (`goToPrevSlide`/`goToNextSlide` →
  `restartSlideTimer`). Unlike the old `mediaItems` array (a fixed,
  pre-fetched list with a `displayedIndex`), photos are now fetched
  from Supabase rather than indexed from one static list — but not
  strictly one-at-a-time on demand either. Two buffers cover the two
  directions:
  - `history` (last `CONFIG.HISTORY_MAX`, currently 50) — photos
    already shown this session; Left walks backward through it.
  - `upcoming` (`CONFIG.PREFETCH_DEPTH`, currently 3) — photos not yet
    shown, but already fetched, image-preloaded, and reverse-geocoded
    ahead of time (`topUpQueue()`/`fetchAndPreloadOne()`); Right past
    the end of `history` pulls from here first, only falling back to
    an inline fetch if this is empty. This is what makes skipping feel
    instant instead of waiting on a fresh round trip each time.
- **Any other button** opens a small on-screen menu (OK activates via
  native browser behavior, auto-hides after 8s). Two panels, one visible
  at a time (`menuView`: `"main"` / `"confirm"`; `setMenuView()`):
  - **Exit** (first button, focused when the menu opens, so OK twice from
    the slideshow closes the app — keep it first) — `exitApp()` cancels the
    screensaver bridge subscription (`cancelScreenSaverBridge()`, see
    "Screensaver suppression") and calls `window.close()`, which is how a
    webOS web app closes. Nothing is torn down before the call, so in a
    desktop browser (where `window.close()` is a no-op) the slideshow just
    keeps running. Not verified on the TV as of 1.0.2 — check it there.
  - **Log Out** — opens an "Are you sure?" panel (`openLogoutConfirm()`)
    with **No** first and focused, **Yes, Log Out** second. Only Yes runs
    `logOut()`: clears the Supabase session (`auth.signOut()`) and calls
    `boot()` again → falls through to the full `runPairing()` QR. No
    dismisses the whole menu; Back in the confirmation returns to the main
    menu (`closeLogoutConfirm()`). Keep No as the default — making an
    accidental log-out hard was the point.
  - Left/Right (also Up/Down) move focus between the visible panel's
    buttons by hand (`moveMenuFocus()`): the webOS d-pad doesn't move
    focus natively. Key auto-repeat is ignored while the menu is open, so
    holding OK to open the menu can't also activate Exit/Yes.
  - There's **no "Repick Photos" anymore** — that was specific to
    Picker sessions, which no longer exist. If a "shuffle now" /
    "skip this one" button is wanted again, Right-arrow already does
    that during manual browsing; nothing dedicated was added to the
    menu for it. Flag if the user wants one.
- **Back button**: webOS's remote Back key is inconsistent across
  firmware/remotes about what it reports — `isBackKey()` checks
  `e.keyCode === 461` (the actual LG-documented code) *and*
  `e.key === "GoBack"`/`"Backspace"`/`"Escape"`, since real devices have
  been seen sending any of these. If Back still doesn't do anything on
  a given TV, use `ares-inspect` (remote Chrome DevTools) to check what
  that specific remote actually sends and add it to `isBackKey()` —
  don't just swap which key is checked.

## HEIC photos

`wa.filetype` doesn't distinguish HEIC from JPEG — WhatsApp media rows
are just generically `"Image"` — so HEIC files pass
`CONFIG.IMAGE_FILETYPES` and reach the browser, where a plain `<img>`
silently fails (webOS's Chromium has no native HEIC decoder; that
codec is WebKit/Safari-only). Fixed by decoding HEIC → JPEG on the TV
itself, in `heic-worker.js`, using a vendored WASM build of libheif
(`vendor/libheif/`) — not on the LAN photo server, even though that
machine (a much older Sandy Bridge laptop) is individually not
obviously slower at this than the TV. The server also runs Plex,
qBittorrent, the full `*arr` stack, Tautulli, Tailscale, and a
SeleniumBase/Chrome scraper on only 4GB RAM — genuinely contended —
whereas the TV does nothing else, and this decode is small/bursty
(one photo every 15s, a few prefetched ahead), so it's a better fit
for "has idle time to spare" than "wins a benchmark."

- `isHeic()` checks the filename extension; only `.heic`/`.heif` files
  take this path, everything else uses the LAN server URL directly.
- The decode runs in `heic-worker.js` (a Worker) so it can't stall the
  main thread — the crossfade timer, remote-key handling, and the menu
  auto-hide timer all live there. `getHeicWorker()` in `app.js` starts
  it lazily on first use.
- **Confirmed working on the real TV**: `new Worker(...)` and
  `importScripts()` both succeed from the `file:///.../applications/<id>/`
  origin this app actually runs from once installed — this was an open
  question when the Worker was first added, resolved by the crash logs
  from the bug below actually reaching the *inside* of the worker
  (proving it started and ran) rather than failing to construct. The
  main-thread fallback (`decodeHeicOnMainThread()`) still exists for
  `getHeicWorker()`'s `try/catch` around `new Worker(...)` and for the
  `onerror` case if a worker ever does crash mid-session, but there's
  no longer a specific reason to expect either on this device.
- **The actual bug hit (and the one to not reintroduce)**: `libheif`
  (the global `vendor/libheif/libheif-bundle.js` exposes, in both the
  worker via `importScripts()` and the main thread via the `<script>`
  tag in `index.html`) is a **factory function**, not a ready module —
  calling it kicks off async WASM instantiation and returns a Promise
  that resolves to the real module (the one with `.HeifDecoder` on
  it). Calling `new libheif.HeifDecoder()` directly throws
  `"libheif.HeifDecoder is not a constructor"` — this happened for
  real, in both `heic-worker.js` and `decodeHeicOnMainThread()`
  simultaneously (same mistake, copy-pasted). Fixed by
  `getLibheifModule()`/`getMainThreadLibheifModule()` — two separate
  cached-promise wrappers (one per JS context; the worker and main
  thread each load their own copy of the bundle and can't share
  state) that `await libheif()` once and reuse the resolved module for
  every subsequent decode. If HEIC decoding ever breaks again with
  this exact error, this is almost certainly what regressed — check
  that whatever calls `new heif.HeifDecoder()` is doing so on the
  *awaited* result of one of those two functions, not on the raw
  `libheif` global.
- The decoded JPEG becomes a `blob:` URL stored on `meta.displayUrl`;
  `renderPhoto()` uses that instead of re-deriving the server URL.
  **These are not cleaned up automatically** — `revokeDisplayUrl()` is
  called exactly at the two points a photo is actually discarded
  (evicted from `history` past `CONFIG.HISTORY_MAX`, or on `logOut()`
  clearing `history`). `upcoming` is deliberately left alone on
  logout — those photos are still valid and get shown after
  re-pairing. Don't add a new place metas get discarded without also
  revoking there — this app runs unattended for weeks, so a missed
  case is a slow memory leak, not an immediate bug.
- `vendor/libheif/libheif-bundle.js` is loaded twice on purpose: once
  via `importScripts()` inside the worker, once via a `<script>` tag
  in `index.html` for the main-thread fallback path. Don't switch
  either one to the CDN version (`jsdelivr`) `qrcode`/`supabase-js`
  use — an unreachable CDN mid-decode is a worse failure mode here
  than for a page's initial load, and the worker needs a same-origin
  script to `importScripts()` cleanly anyway.
- `CONFIG.HEIC_JPEG_QUALITY` (0.9) is the only tuning knob — lower it
  if decoded blob sizes/memory ever become a concern; there's no
  reason to expect they will at one photo every 15s.
- **`sniffHeicNamedFile()`** runs right after the raw bytes are
  fetched, before anything is handed to the worker — it checks for the
  ISO-BMFF `ftyp` box at offset 4. If found, decode as HEIC as usual.
  If the bytes are actually JPEG/PNG despite the `.heic`/`.HEIC`
  extension — confirmed real, see the Gotchas entry below — skip
  decoding entirely and use the already-fetched bytes directly as a
  blob URL with the right mime type. Only genuinely unrecognized bytes
  throw, with a guess (HTML/empty/other) and a hex dump, rather than
  letting libheif's much less legible internal parse error ("No
  'ftyp' box...") be the only signal.

## Duplicate filenames on the LAN photo server

`wa.filename` isn't unique — WhatsApp's own download naming can collide
across different messages/photos — so more than one `wa` row can point
at the same filename. The `phash` repo's `album_wa.py` (not part of
this repo) already handles this on the write side: its
`_unique_dest_path()` appends `(1)`, `(2)`, ... — no space — before the
extension when a name it's about to save already exists in
`C:\phash_album_downloads`, the folder the LAN server serves from. So
one `filename` value in the DB can correspond to `name.jpg`,
`name(1).jpg`, `name(2).jpg`, etc. on disk, and nothing in `wa`/`hashes`
records which row got which suffix.

This app's `photoImageUrl(meta)` used to build the request URL from
`meta.filename` alone, which broke for exactly these rows — there's no
way to know, filename-only, which physical file is "yours." Two things
changed to fix this, entirely on top of existing data (no DB schema
change, no re-ingesting/re-scraping WhatsApp or Google Photos):

- **Client**: `fetchPhotoByWaRow()` now attaches `meta.hashId =
  waRow.id_hash` (previously `id_hash` was dropped after the join —
  see the "wa.id vs wa.id_hash" gotcha above), and `photoImageUrl()`
  appends it as `?hash_id=<id>` whenever present. Harmless to send for
  a `wa` row whose filename turns out to be unique — the server only
  acts on it when there's actually more than one candidate.
- **Server**: the LAN photo server (`server/photo_serve.py`, in this
  repo, replacing what used to be a bare `python -m http.server`; see
  "Photo server (`server/`)" in the README for setup) lists
  every on-disk file sharing the requested base name; if there's only
  one, it's served directly with no DB/EXIF work at all. If there's
  more than one, it looks up `hashes.timestamp` for the
  given `hash_id`, reads EXIF `DateTimeOriginal` off each candidate,
  and serves whichever is closest in time — duplicates in this library
  are months apart, so "closest" is decisive; exact-match precision was
  deliberately not needed. Resolutions are cached in a `dbm` file on
  disk (thousands of photos, nothing held in memory), keyed by
  `hash_id`, with a stored candidate count so a newly-added duplicate
  (a later `album_wa.py` run, in the separate `phash` repo — the file
  that actually writes to `DOWNLOAD_TARGET_FOLDER` didn't move, only
  the server that reads from it did) invalidates the cached answer
  instead of silently going stale. `server/photo_serve_dryrun.py`,
  alongside it, reports
  every collision group and what the resolver would pick without
  needing the TV app wired up — reuse that instead of re-deriving the
  matching logic if the picks ever need spot-checking again.
- Why EXIF and not the perceptual hash `wa.hash_bit` already computed
  at ingest: `hash_bit` was computed from the *original WhatsApp
  download*, which `gphoto_selenium_whatsapp.py` deletes immediately
  after hashing. The file actually sitting in
  `C:\phash_album_downloads` is a *separate* later re-download, from
  the matched Google Photos item (`album_wa.py`'s
  `_download_and_move_photo`) — a different encode/compression pass of
  the same photo, so comparing it against `hash_bit` would need a
  fuzzy nearest-hamming-distance match rather than the exact-0 match
  the ingest script itself relies on for same-source dedup. EXIF
  survives re-encoding; a fuzzy phash comparison risked picking wrong
  among visually similar candidates. Also don't use `wa.timestamp` for
  this — it's parsed straight out of the same colliding `filename`
  string, so rows that share a filename also share that timestamp; use
  `hashes.timestamp` (reached via `id_hash`) instead, which comes from
  Google Photos independently.
- **`server/photo_serve.py` needs `pillow-heif`, not just Pillow** (both are
  pinned in `server/requirements.txt`, along with `psycopg2-binary` — the
  binary wheel, so Windows installs need no compiler — and `Pillow>=9.4`
  because the code uses `ExifTags.IFD`). WhatsApp
  media includes HEIC files, and plain Pillow can't open them at all —
  `Image.open()` raises "cannot identify image file", the same
  underlying gap the TV app itself works around with `libheif` (see
  "HEIC photos" above). Without `pillow_heif.register_heif_opener()`
  called once at import time, every HEIC candidate in a collision group
  silently fails its EXIF read and the resolver falls back to whichever
  candidate happened to sort first — confirmed for real the first time
  `photo_serve_dryrun.py` hit an actual `.HEIC` collision, before this
  was added.
- **Two `wa` rows can share the exact same `hash_id`.** This isn't a
  filename collision to resolve at all — it's two messages independently
  matched to the identical `hashes` row, so both *should* end up
  pointing at the same single on-disk file, and do. The dry-run's
  mismatch check compares candidate-file count against the number of
  **distinct** `hash_id`s in a group, not raw row count, specifically
  because of this — comparing against row count flags these as false
  "missing file" errors. `_resolve()`'s own single-candidate shortcut
  (serve the one file, skip EXIF entirely) already handles this case
  correctly regardless; only the dry-run's *reporting* needed to catch
  up to match it.

## Live clock (current time + date)

A top-right clock (`#clock` in `index.html`, `.clock*` in `style.css`)
shows the *current* time and date, separate from the bottom-left
overlay, which shows when the *photo* was taken. Don't merge the two or
reuse `overlayDate` for it — they mean different things.

- `startClock()`/`stopClock()`/`renderClock()` in `app.js`. `startClock()`
  is called from `startSlideshow()` and is idempotent (clears any
  existing interval first); `logOut()` calls `stopClock()` alongside
  `clearInterval(slideTimer)` so nothing ticks behind the pairing QR.
- Ticks every 1s rather than scheduling for the next minute boundary, so
  a TV suspend/resume or system clock change can't leave it stale. The
  text only actually changes once a minute.
- Uses `toLocaleTimeString`/`toLocaleDateString` with `undefined` locale,
  i.e. the TV's own locale + timezone settings (12h vs 24h, date order).
  If the time is wrong on the TV, fix the TV's date/time/timezone
  setting — nothing in this app sets it.
- `CONFIG.SHOW_CLOCK` (default `true`) turns it off entirely.

## Homebrew repo workflow (`deploy-repo.yml`)

Added 2026-11-07. Since 2026-11-25 this is the only deploy workflow: it
publishes the app as a webOS homebrew repo that the TV installs from (it never
touches the TV and never commits `apps.json`). Triggers: push to `main` under
`src/**` (or to the workflow file), a `repository_dispatch` of type
`kidtube-tv-updated` (sent by `nadavcoh/kidtube-tv`), and manual `workflow_dispatch`.

Steps: build the `.ipk` (placeholder injection into `app.js`/`appinfo.json` and
the optional icon decrypt, the same packaging steps the removed
`deploy-webos.yml` used) → generate
`apps.json` from `appinfo.json` (sha256 and size of the `.ipk`, `ipkUrl`
relative to `apps.json`, icon embedded as a data URI) → write a Basic Auth
`middleware.js` into `dist/` (credentials are read at runtime from the Vercel
project's `REPO_USERNAME` / `REPO_PASSWORD`, never embedded) → `vercel deploy
--prod` of `dist/`. The three Vercel secrets are whitespace-trimmed before use,
since pasted secrets can carry stray spaces or newlines.

Hosting facts (as of 2026-11-21):

- Dedicated Vercel project `webos-homebrew-repo`, no Git link, served at
  `https://webos-homebrew-repo.vercel.app`. Repository URL for the Homebrew
  Channel: `https://webos-homebrew-repo.vercel.app/apps.json`. Don't reuse the
  Git-linked `webos-local-slideshow` Vercel project.
- Vercel Authentication (Deployment Protection) must be **off**, otherwise
  Vercel's login wall blocks the TV before the Basic Auth middleware runs.
- Env vars apply only to new deployments: after changing `REPO_USERNAME` /
  `REPO_PASSWORD`, re-run the workflow.
- `apps.json` follows the webosbrew repository format: `{paging, packages[]}`
  with each package carrying an inline `manifest` (`id`, `version`, `type`,
  `title`, `appDescription`, `iconUri`, `sourceUrl`, `rootRequired`, `ipkUrl`,
  `ipkSize`, `ipkHash.sha256`). An earlier draft used wrong field names
  (`ipkUri`, `description`) and an empty `iconUri` — don't regress to that.
- Edge middleware: no `crypto.timingSafeEqual` on the Edge runtime, so the
  credential comparison is a hand-written constant-time loop; "continue" is
  `new Response(null, {headers: {"x-middleware-next": "1"}})`.
- **Unverified**: whether the Homebrew Channel can send Basic Auth when fetching
  `apps.json` and the `.ipk`. If it can't, try
  `https://user:pass@<host>/apps.json`, or reconsider the auth approach.
- Failure seen once: `Project not found` from `vercel deploy` was caused by a
  trailing space in the `VERCEL_PROJECT_ID` secret (visible as `*** ` in the log)
  — now handled by the trim step. A first run also fails at the deploy step until
  the project and the three secrets exist.

### Second app: kidtube-tv (added 2026-12-09)

This one homebrew repo also publishes `nadavcoh/kidtube-tv` (kid-safe YouTube
player, app id `com.nadavcoh.kidtubetv`). Decision: the slideshow repo hosts the
shared deploy, because each deploy replaces the whole `dist/` of the single
Vercel project, so two independent workflows would wipe each other. Commit
`5eef823` added these steps; nothing in the slideshow's own steps changed:

- `on.repository_dispatch.types: [kidtube-tv-updated]`.
- **Checkout kidtube-tv** (public repo, into `kidtube-tv/`, no token) and
  **Package kidtube-tv ipk** (`ares-package kidtube-tv/tv --no-minify -o out-kidtube`).
  The separate `-o` folder matters: "Locate built ipk" does `ls ./*.ipk | head -n1`
  in the working directory and must keep seeing only the slideshow's `.ipk`.
- **Add kidtube-tv to apps.json** (a second `node` heredoc after the generator):
  pushes a package with its own manifest, sha256, size and icon, resets `paging`,
  and throws if the app id already exists in `apps.json`. Keep the two ids
  different.
- **Assemble dist/** also does `mv out-kidtube/*.ipk dist/`.
- kidtube-tv needs no injected secrets: its `tv/config.js` holds only public values.
  Don't add placeholder injection for it unless that changes.
- The trigger lives in the other repo: `kidtube-tv/.github/workflows/deploy-notify.yml`
  posts the dispatch event on pushes to `tv/**`, using the secret
  `SLIDESHOW_DISPATCH_TOKEN` there (fine-grained token, Contents read/write on this
  repo). Without the secret it only warns. Every run republishes both apps.
- Packaging caveat found while testing: `ares-package --app-exclude test` did not
  exclude a folder, so kidtube-tv keeps its tests outside `tv/`.
- Editing this workflow through the push connector (`edit_file`) works only for
  names matching `deploy*.yml` and needs the GitHub App's Workflows permission. One
  `edit_file` call failed with "Object does not exist" on the ref update and succeeded
  on a retry; since 2026-12-10 the connector (`gh-push-mcp` `059cf99`) retries that
  error itself. If a write still fails, check `list_commits` for whether it landed
  before retrying.

## Removed workflow: `deploy-webos.yml` (historical)

`.github/workflows/deploy-webos.yml` ("Deploy Ambient Photos to webOS TV") was
deleted on 2026-11-25 (commit `df8633e`). It packaged the app, joined the
tailnet (`tailscale/github-action`, tag `tag:github-actions`), reached the TV
through a LAN subnet router, registered it with `ares-setup-device` and ran
`ares-install` on every push to `main` touching `src/` files (and on manual
dispatch). Its last successful deploy was commit `3304065` (November 2026). The
run for `d7c8a2e` (a comment-only edit in `src/app.js`) failed on 2026-11-18 at
the "Confirm the TV is reachable" step (TV off or Developer Mode lapsed), and
the workflow was removed instead of being fixed.

- The TV now gets updates from the homebrew repo (`deploy-repo.yml`, above).
  Don't re-add a push-to-TV workflow without asking.
- Repo secrets only that workflow used, now unused and safe to delete in GitHub:
  `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`, `WEBOS_TV_SSH_KEY_B64`,
  `WEBOS_TV_HOST`, `TV_PASSPHRASE`. The Tailscale OAuth client and the
  `tag:github-actions` ACL tag in the Tailscale admin console can go too.
- To read it: `git show df8633e^:.github/workflows/deploy-webos.yml`. The README
  (section 6) keeps its setup notes, marked historical.
- `.github/STEP4-NOTES.md` and `MIGRATION-CHECKLIST.md` mention it; both are old
  historical notes.

## Debugging console helpers

`window.debugShowPhoto(waId)` — callable directly from the
`ares-inspect` console — fetches one specific photo by its `wa.id`
(see fetchPhotoByWaId() in Step B) and renders it immediately,
bypassing the normal random selection. Every fetched photo (random or
debug) logs `Fetched wa id <id> — <filename>` via
`fetchPhotoByWaRow()`, so a failure anywhere downstream (HEIC decode,
geocoding) has that line sitting right above it in the console,
telling you which photo to re-pull with `debugShowPhoto()`. It's a
one-off preview only — doesn't touch `history`/`upcoming`, so it
doesn't disturb Left/Right navigation or the prefetch queue, and the
normal slide timer moves on as usual at its next interval regardless.

If a future session adds more debug affordances, keep them console
functions on `window` in this same spot rather than UI (buttons, a
debug overlay) — this app has no on-screen chrome beyond the overlay
and the remote-control menu, and `ares-inspect` is already the
established way anyone debugging this actually interacts with it.

## App icon (personal photo, kept out of the repo)

`src/largeIcon.png` (130x130, the webOS `largeIcon` size) and
`src/icon.png` (80x80, generated from it) in the repo are always
generic placeholders — the real icon is a personal photo the repo
owner doesn't want committed in the clear, including as base64 inside
a GitHub Actions secret's cleartext value.

Two approaches were tried and rejected before landing on the current
one — if either comes up again, it's already been ruled out, not
overlooked:
- **A `WEBOS_APP_ICON_B64` secret holding the base64 PNG directly** —
  hit GitHub's hard 48 KB per-secret cap in practice (a 130x130 PNG
  can exceed that depending on export settings), and even under the
  cap, a secret's cleartext value still isn't the right place to store
  something that's actually sensitive rather than merely inconvenient.
- **Committing the real `largeIcon.png` straight into the repo** —
  solves the size limit but not the actual privacy requirement; never
  implemented for real once "it's a personal photo" was clarified.

What's actually implemented: `src/largeIcon.png.gpg` is the real
icon, GPG-symmetric-encrypted and committed (safe even in a public
repo — unreadable without the passphrase). The workflow's "Decrypt
icon and generate icon.png" step decrypts it using the small
`ICON_DECRYPT_PASSPHRASE` repo secret, validates the result (PNG
signature + exact 130x130), and downscales it via `sharp` to produce
`icon.png` — all inside the CI runner's ephemeral filesystem, never
written back to the repo. See README section (d) for the exact local
`gpg` commands. Skipped cleanly (placeholders ship) if either the
secret or the `.gpg` file is missing — this was deliberately made
optional rather than required, so the workflow still succeeds for a
fork/PR that hasn't set it up.

One YAML gotcha hit along the way: **`secrets` cannot be referenced
directly in a step's `if:` condition** — GitHub Actions rejects that
at parse time (`Unrecognized named-value: 'secrets'`). The workaround,
used here, is mirroring the secret into a job-level `env:` var first,
then checking `env.ICON_DECRYPT_PASSPHRASE != ''` in the `if:`
instead. If a future secret ever needs a similar opt-in `if:` guard on
a step, this is the pattern to reuse rather than re-discovering it.

## Screensaver suppression

Unchanged by the auth/data migration — still the same two layers:

1. **`startKeepaliveVideo()`** (primary) — an invisible 1x1 muted
   looping `<video src="keepalive.mp4">`. webOS explicitly exempts
   active video playback from the screensaver at the OS level — needs
   no special permission, so it isn't at the mercy of what a
   third-party `.ipk` is allowed to call.
2. **`suppressScreenSaverViaLuna()`** (secondary, best-effort) — an
   **undocumented** Luna handshake against `com.webos.service.tvpower`;
   likely denied outright by ACG permissions on a non-LG-signed `.ipk`,
   which is why (1) is load-bearing and this is a bonus. Known footgun
   (not yet hit here): if the client app closes mid-handshake, the
   service can get stuck refusing all screensaver requests until a TV
   power cycle — don't add logic that closes/reloads the app while a
   `state: "Active"` callback might be outstanding.

Both no-op harmlessly when testing via `npx serve .` in a desktop
browser (no `WebOSServiceBridge`).

The menu's **Exit** button closes the app (`window.close()`), which is
exactly the "client app closes mid-handshake" case above. So `exitApp()`
first calls `cancelScreenSaverBridge()` (`bridge.cancel()` on the
`WebOSServiceBridge` kept in `screenSaverBridge`). Keep that call before
`window.close()` if the exit path is changed.

**Separately**, there's a forked `webosbrew/custom-screensaver` repo
(not this one) that renders this app as a true system-level
screensaver via `file://` in a QML `WebEngineView`, for the rooted-TV
setup. That fork is unaffected by this auth/data migration — it just
loads whatever static files this app's own deploy already installed.

## Local config pattern

`src/app.js` reads `window.APP_CONFIG` if present, else falls back to
placeholder strings. `src/index.html` loads `secrets.local.js`
(gitignored via the repo's `*secret*` pattern) right before `app.js`.
Missing file → harmless 404 → placeholders stay in effect. The
`deploy-repo.yml` workflow never touches this file; it does its own placeholder
substitution directly into `app.js` at build time from repo secrets.
Current placeholders (post-migration):

- `CONFIG.WEBAPP_URL` ← `https://YOUR-WEBAPP.vercel.app`
- `CONFIG.SUPABASE_URL` ← `https://YOUR-PROJECT.supabase.co`
- `CONFIG.SUPABASE_ANON_KEY` ← `YOUR_SUPABASE_ANON_KEY`
- `CONFIG.PHOTO_SERVER_URL` ← `http://YOUR-PHOTO-SERVER:PORT`

This is *the* pattern to extend if a new config value needs both a
local-testing path and a CI path — don't invent a second mechanism.

## Gotchas already hit and fixed (don't re-diagnose these)

From the Google Photos era, still relevant to how this app is
structured even though the specific APIs are gone:

- **Boot screen stuck on spinner during sign-in**: was a real ordering
  bug — `boot()` called `showScreen("pairing")` only *after* awaiting
  the full sign-in flow. Fixed by showing the pairing screen from
  inside the sign-in function itself, before it starts polling. The
  current `runPairing()` still follows this ordering — don't move the
  `showScreen("pairing")` call back to `boot()`.
- **`src/app.js` got corrupted once** via a partial manual merge
  between two old versions. If `app.js` ever looks like it's mixing
  terminology from two different eras (Picker `mediaItems`/`baseUrl`
  showing up alongside Supabase/`wa`/`hashes` code, say), that's the
  same failure mode — restore from a clean version rather than
  hand-patching it.
- **Vercel functions don't send CORS headers by default** — hit this
  with the old `pairing-backend/api/poll.js`/`refresh.js`, and it
  applies equally to the new `webapp/app/api/auth/*` routes for the
  same reason (TV calls them cross-origin). Both new routes already
  have CORS + `OPTIONS` handling; if a future route is added under
  `api/auth/`, don't forget it there too.
- **PostgREST has no `order by random()`** via the query builder —
  `fetchRandomPhoto()` in the new `app.js` does count-then-offset
  instead (two round trips). It selects both `id` (the `wa` table's
  own primary key — what's shown/logged, see the "wa id vs id_hash"
  note below) and `id_hash` (the join key to `hashes`) in the same
  query, so no separate lookup is needed for the random path. If this
  ever needs to become one round trip, that's a Postgres RPC function,
  not a query-builder trick — matches the RPC pattern
  `photo-match-next` already uses for its own distance queries.
- **`wa.id` vs `wa.id_hash` — don't conflate these.** `id` is the
  table's own primary key and is what's shown in the overlay, logged
  to console, and what `debugShowPhoto()` takes. `id_hash` is the join
  key to `hashes.id` — still never shown on screen or logged, but as of
  the duplicate-filename fix (see below) it's no longer *purely*
  internal either: it's sent to the LAN photo server as `?hash_id=...`
  on every image request. `fetchPhotoByWaRow(waRow)` is the one place
  that turns a `{id, id_hash}` pair into a full `meta`, attaching both
  as `meta.waId` (display/logging) and `meta.hashId` (server-facing,
  never rendered) — both `fetchRandomPhoto()` and `fetchPhotoByWaId()`
  (used by `debugShowPhoto()`) funnel through it, so all three stay
  consistent between the two paths. This got mixed up once already —
  an earlier version used `id_hash` for the on-screen "wa id" — so if
  the *display* value comes up confused again, that's the fix to
  reapply. Don't read the fix for that old bug as license to also drop
  `meta.hashId` or reuse `meta.waId` in its place — they now serve
  genuinely different purposes.
- **Location columns are normalized (Nov 2026) — don't go back to the old
  ones.** `hashes.location` (a Google Maps URL) and `hashes.location_name`
  (text) were dropped from the database. `fetchPhotoByWaRow()` now selects
  `filename, lat, lon, timestamp, location_names(value)` (a PostgREST embed
  through `hashes.location_name_id`), flattens it into `meta.location_name`,
  and `metaCoords(meta)` returns `{lat, lng}` from `meta.lat`/`meta.lon` (or
  `null`) where `parseMapsCoords(meta.location)` used to be. The embed needs
  an RLS SELECT policy on `location_names` for the owner account (see the
  README); without one the place name silently comes back `null`. The
  columns come from the `photo-match-next` normalize-columns migration. The
  LAN dry-run script gets `camera_name` by joining `camera_names`.
- **`location_names.value` has two literal placeholder values** —
  `"Add a location"` (Google Photos, when nothing's tagged) and
  `"Unknown location"`. `parseLocationName()` treats both as empty
  rather than displaying them. If a similar placeholder ever shows up
  in a different casing/wording, extend that same check rather than
  adding a second one elsewhere.
- **Reverse geocoding must not block rendering.** `formatLocation()` is
  synchronous on purpose — the actual Nominatim network call
  (`reverseGeocode()`) only ever happens inside `fetchAndPreloadOne()`,
  during prefetch, so `meta.geocodedPlace` is already populated by the
  time a photo is shown. Don't call `reverseGeocode()` directly from
  `renderPhoto()`/`formatLocation()` even for a "quick fix" — that
  would reintroduce exactly the latency the prefetch queue exists to
  avoid.
- **The layout is authored for a real 4K viewport (3840x2160).**
  `appinfo.json` resolution, the viewport meta in `index.html`, and
  `html { font-size: 32px }` in `style.css` all agree; every size in the
  CSS is rem (or %/vw/vh) so it scales off that root size, and the few
  px values (spinner, QR padding, borders) and the QR code's 960px size
  in `runPairing` are already doubled. Keep new sizes in rem — don't
  reintroduce 1080p-era px values.
- **Diagnostics / debug logging (`dlog`).** `app.js` has a DIAGNOSTICS
  section (CONFIG.DEBUG_*): every `dlog()` line is timestamped in ms since
  launch, goes to the console, and is kept in a ring buffer in
  localStorage. It covers boot/getSession, each Supabase query, photo
  download, HEIC decode (dimensions, ms, JPEG size), image load
  (megapixels), geocode, prefetch/queue state, render, worker
  start/recycle/crash, window errors and unhandled rejections, plus a
  heartbeat every 30s with JS heap (if `performance.memory` exists),
  history/queue/blob-URL counts. On the next launch, if the previous run
  never recorded a clean exit (`pagehide`/Exit button), its last lines are
  printed as a console warning and kept under `ambient.debug.previousUnclean`
  — which is how to see what was happening right before a crash/TV
  reboot. From `ares-inspect`, `dumpDebug()` prints previous + current.
  Look for `*** FIRST PHOTO ON SCREEN ***` to read startup time.
  Set `CONFIG.DEBUG_LOG = false` to silence it.
- **Memory budget (crashes / TV reboots).** The TV has little RAM and
  every on-screen or preloaded `<img>` is decoded to a full RGBA bitmap
  (~48MB for a 12MP photo). So: decoded HEIC output is downscaled to
  fit `CONFIG.MAX_PHOTO_WIDTH/HEIGHT` (now 3840x2160 for the 4K TV; drop to 1920x1080 if memory crashes return) in `rgbaToJpegBlob`,
  and both canvases are shrunk to 0x0 right after `toBlob`; the layer
  that just faded out has its `src` removed after the crossfade; the
  HEIC worker frees its libheif images and is recycled every
  `HEIC_WORKER_RECYCLE_EVERY` decodes (WASM heap never shrinks); and a
  worker crash does NOT fall back to main-thread decoding (that retry
  is what took the whole TV down) — a fresh worker is started instead,
  and HEIC is skipped after 5 crashes. Don't use `Promise.prototype.finally`
  (old webOS Chromium lacks it). Non-HEIC JPEGs are still served at full
  resolution by the photo server, so resizing there is the next step if
  crashes persist.
- **Startup latency: the first photo takes a fast path.** At boot,
  `startSlideshow()` calls `showNextSlide({ fast: true })` and only
  starts `topUpQueue()` after that first photo is on screen. `fast`
  makes `fetchAndPreloadOne({ blockOnGeocode: false })` skip waiting
  on Nominatim (throttled ~1 req/sec): the photo renders as soon as its
  image is loaded, and the late `geocodedPlace` is patched into the
  overlay if that photo is still current. Previously the first slide
  waited on geocoding AND competed with the prefetch queue's own
  fetches/geocodes, causing a several-second black screen with only the
  clock. Every later slide still uses the prefetch queue (geocoded
  ahead of time), so the rule above still holds for them.
- **Reverse geocoding is deliberately maximal, not "smart."**
  `zoom=18` (confirmed against Nominatim's own docs — 0-18, 18 is
  building-level and is actually their own default) asks for the most
  detail Nominatim will give. `extractPlaceName()` then concatenates
  *every* level that came back — a named feature, street address,
  neighbourhood/suburb, city, country — deduplicated, rather than
  picking just the most specific one. This was a deliberate, explicit
  ask ("always show all available data"), not an oversight — don't
  simplify it back down to a single "best" level without checking
  first. `geocodeCache`'s bucket size was tightened from ~100m to
  ~11m (4 decimal places) specifically because of this: at 100m,
  neighboring buildings/streets could share one cached result, which
  was harmless when results were only ever city-level but would be
  actively wrong now that they're this specific.
- **`preloadImage(photoImageUrl(meta))` alone doesn't work for every
  photo** — some `wa`/`hashes` rows are HEIC files, which no webOS
  Chromium build decodes natively. See "HEIC photos" above; don't
  re-diagnose "Image failed to load" errors as a server/network
  problem without first checking `meta.filename`'s extension.
- **`libheif.HeifDecoder is not a constructor`**: hit this for real in
  both `heic-worker.js` and `decodeHeicOnMainThread()` at once — the
  vendored `libheif` global is a factory function that must be called
  and awaited (`await libheif()`) before `.HeifDecoder` exists; it's
  not already an initialized module. See "HEIC photos" above for the
  fix (`getLibheifModule()`/`getMainThreadLibheifModule()`). If this
  exact error resurfaces, it's almost certainly a new call site
  constructing `HeifDecoder` from the raw `libheif` global again
  instead of going through one of those two functions.
- **"No 'ftyp' box" from inside the WASM decoder would mean** the
  bytes handed to libheif weren't a valid HEIF container — but as of
  `sniffHeicNamedFile()`, this should no longer actually reach
  libheif at all for the one confirmed cause: some files are named
  `.heic`/`.HEIC` but are already JPEG-encoded (confirmed real —
  `IMG_7354.HEIC` from WhatsApp-sourced media started with `FF D8 FF
  E0`, a standard JPEG header — almost certainly WhatsApp's own
  HEIC->JPEG conversion, for cross-platform compatibility, having kept
  the original filename). `sniffHeicNamedFile()` in
  `resolvePhotoDisplayUrl()` checks the actual bytes before any decode
  is attempted: real HEIC decodes as before, JPEG/PNG-despite-the-
  extension uses the already-fetched bytes directly as a blob URL (no
  redundant re-fetch, no decode needed), and only genuinely
  unrecognized bytes throw — with a guess and a hex dump. If this
  exact libheif error ever resurfaces despite that, it means there's a
  *third* HEIC-named-but-not-HEIC case sniffHeicNamedFile() doesn't
  handle yet — extend it with the new signature rather than adding a
  second, separate check elsewhere.
- **Nominatim throttling is app-wide, not per-caller** — `geocodeChain`
  serializes every `reverseGeocode()` call through one queue regardless
  of how many photos are being prefetched concurrently. If a second,
  independent geocoding call site is ever added elsewhere in the app,
  route it through the same `reverseGeocode()`/`geocodeChain`, not a
  separate throttle — two independent throttles could each think
  they're within the ~1/sec budget while jointly exceeding it.

## History: the Google Photos era (retired, kept for context)

Skip this unless you're trying to understand why `pairing-backend/`
exists or why the repo still has Picker-era references lying around
mid-migration. Three approaches were tried before landing on the
current Supabase/local-DB architecture:

1. **Library API `mediaItems:search`** — Google removed general
   library search from this endpoint on April 1, 2025; dead end.
2. **Photos Ambient API** — the best architectural fit (a persistent
   "device" + ongoing curated feed), but gated behind Google's **Photos
   Partner Program**, not self-serve; dead end for a personal project.
3. **Photos Picker API** — no partner approval needed, but its scope
   isn't on Google's Device Authorization Grant allow-list, so OAuth
   had to go through a standard Authorization Code flow instead, which
   needs a real HTTPS redirect URI a TV app can't provide alone —
   hence `pairing-backend/`, a small Vercel service doing that OAuth
   exchange server-side.

That whole chain (and `pairing-backend/` with it) was retired in favor
of the current architecture because the *photo source itself* changed
— photos now come from a personal database (`wa`/`hashes`, fed by a
separate `phash` ingest project) rather than a live Google Photos
album, so there's no Google Photos API of any kind left to work
around. The Supabase GitHub SSO + Vercel KV handoff exists purely to
solve the same "TV has no browser-based OAuth redirect" problem the
old pairing-backend solved, just for a much simpler auth need (no
third-party API scope headaches, just "prove you're the one allowed
GitHub account").

## Open items / things a new session might need to pick up

- **kidtube-tv in this homebrew repo (added 2026-12-09, not yet verified).** The first
  combined run of `deploy-repo.yml` (triggered by the commit that added the steps)
  has not been checked: confirm in the Actions tab that it passed, that
  `apps.json` lists both packages, and that the Homebrew Channel shows both apps
  after a repository refresh. Also add the `SLIDESHOW_DISPATCH_TOKEN` secret in
  `nadavcoh/kidtube-tv` so its pushes trigger this workflow.

- **Resolved 2026-11-09: locations on the TV.** The build that reads the
  normalized columns (commit `3304065`) was deployed to the TV on 2026-11-08 —
  after the first run on 2026-11-06 failed at "Confirm the TV is reachable"
  (TV off or Developer Mode lapsed) — and the check that a photo with a
  location shows it passed on 2026-11-09. (The database contract step had
  dropped `hashes.location`/`location_name`, which the old build read.)

- **Re-check the TV after the owner-only RLS migrations and the `tv-handoff`
  change (not confirmed in these notes as of 2026-11-18).** Since the location
  check of 2026-11-09, `photo-match-next` replaced the open `authenticated`
  read policies with owner-only policies keyed on the GitHub user id
  (migrations `20261110120000` and `20261117120000`), and `webapp/app/api/auth/tv-handoff/route.js` now checks the
  GitHub identity id instead of an e-mail. On the TV: pair, confirm photos and
  locations still load, and that the "Use a different GitHub account" button
  works. Builds reach the TV through the Homebrew Channel now (see the removed
  workflow section above), so install/update the app there first if `src/`
  changed.

- **Check the menu's Exit button on the real TV (added in 1.0.2, only
  syntax-checked).** From the slideshow: press OK (menu opens on Exit), press
  OK again, and the app should close. If `window.close()` doesn't close it,
  use `ares-inspect` before swapping the mechanism. Also check Log Out →
  "Log out?" (No focused) → No returns to the slideshow, and Yes drops back to
  the QR.
- **Run `server/photo_serve.py`** on the LAN machine in place of the
  plain `python -m http.server` it's replacing — see "Duplicate
  filenames on the LAN photo server" above and the README's "Photo
  server (`server/`)" section for setup (`pip install -r server/requirements.txt`, `config.json`, which
  constants to adjust). Until that swap happens, `?hash_id=...` is sent
  but ignored (a bare static server just serves whatever's literally at
  that path), so colliding `wa` rows will keep unpredictably showing
  whichever file happens to sit at the plain `name.jpg` path. Run
  `server/photo_serve_dryrun.py` against the real folder/DB first to
  confirm the picks look right before cutting over.
- Confirm the Supabase RLS policies on `wa`/`hashes` actually exist in
  the live database (see README.md) — without them the TV app fails
  silently (empty results, not an error).
- Confirm `wa.filetype`'s actual stored values match
  `CONFIG.IMAGE_FILETYPES` (`["image", "image/jpeg"]`) — a
  `select distinct filetype from wa` was recommended but not yet
  confirmed run.
- `pairing-backend/` and its Vercel project/env vars are still live as
  of this writing — retire them once the new flow is confirmed working
  end-to-end on the real TV.
- Full secret/env-var inventory (current):
  - **GitHub repo secrets used by `deploy-repo.yml`**: `WEBOS_APP_ID`,
    `WEBAPP_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `PHOTO_SERVER_URL`,
    `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` (the Vercel project
    that hosts the homebrew repo), optionally `ICON_DECRYPT_PASSPHRASE`
  - **GitHub repo secrets no longer used** (only the removed `deploy-webos.yml`
    read them; delete when convenient): `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`,
    `WEBOS_TV_SSH_KEY_B64`, `WEBOS_TV_HOST`, `TV_PASSPHRASE`
  - **Vercel (homebrew repo project) env vars**: `REPO_USERNAME`,
    `REPO_PASSWORD` (HTTP Basic Auth; the middleware fails closed with a 500 if
    they are missing)
  - **Vercel (webapp) env vars**: `NEXT_PUBLIC_SUPABASE_URL`,
    `NEXT_PUBLIC_SUPABASE_ANON_KEY`, optional `ALLOWED_GITHUB_ID` (replaces the old
    `ALLOWED_EMAIL`), plus
    `KV_REST_API_URL`/`KV_REST_API_TOKEN` (auto-injected by attaching a
    Vercel KV database)
  - **Supabase dashboard**: Auth → URL Configuration → Redirect URLs
    must include `https://<webapp>/tv-login` (and the localhost
    equivalent for local testing)
