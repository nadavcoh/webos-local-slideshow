# webapp

A small Next.js app (App Router) that signs the TV in to Supabase using the phone, because a TV has no keyboard. It replaced the old `pairing-backend`. The TV shows a QR code; the phone signs in with GitHub and hands the resulting Supabase tokens to the TV through a short-lived Vercel KV key.

Only the owner can use it: the handoff checks the signed-in GitHub account against a single allowed GitHub user id.

## How it works

1. The TV makes a session id (a UUID) and shows a QR code pointing at `/tv-login?session=<uuid>`.
2. **`/tv-login`** (`app/tv-login/page.js`, client component) saves the session id to `localStorage` (the query string doesn't survive the trip to GitHub and back), then signs in with `signInWithOAuth({ provider: "github", ... queryParams: { prompt: "select_account" } })` so GitHub shows its account chooser. States: `loading`, `needs-auth`, `signing-in`, `handing-off`, `done` (or `error`).
3. **`POST /api/auth/tv-handoff`** receives `{ tvSessionId, access_token, refresh_token }`. It verifies the access token against Supabase itself (it never trusts the client's claimed identity), checks the GitHub identity id against `ALLOWED_GITHUB_ID`, and stores both tokens in KV under `tv-handoff:<id>` for 300 seconds.
4. **`GET /api/auth/tv-poll?sessionId=<uuid>`** is polled by the TV about every 3 seconds. It answers `202 {status:"pending"}` until the tokens appear, then `200 {status:"ready", access_token, refresh_token}` and deletes the key. The read and the delete are two calls, not atomic; that is fine while only the one TV knows the session id, but revisit it (a Lua `EVAL`) if the endpoint is ever exposed more widely.

Both API routes send CORS headers (`lib/cors.js`) because the TV app is not served from this app's origin. `lib/uuid.js` validates the session id format; `lib/supabaseClient.js` is the browser client (implicit flow, set explicitly).

## Environment variables (`.env.example`)

| Variable | What |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase project (Settings, API). Public by design. |
| `ALLOWED_GITHUB_ID` | Optional. The single GitHub user id allowed to sign in; defaults to the owner's. It replaces the old `ALLOWED_EMAIL`, which is no longer read. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Injected automatically when a Vercel KV (Upstash Redis) database is attached to the project. Don't set by hand. |

## Run it

```bash
cd webapp
cp .env.example .env.local   # fill in the Supabase values
npm install
npm run dev
```

It deploys to Vercel from this folder; attach a KV database to the project. The full picture (Supabase setup, TV app config, deploy) is in the root `README.md` and `CLAUDE.md`.

## Build notes

`STEP1-NOTES.md` (API routes and KV handoff) and `STEP2-NOTES.md` (the `/tv-login` page) are the build logs for the rewrite. They are historical; this README and the root docs are the current description.
