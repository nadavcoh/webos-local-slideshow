# server

The LAN photo server the TV app fetches image bytes from (`PHOTO_SERVER_URL` in the TV app's config). It runs on whichever machine holds the photo folder. Plain Python on `http.server`, no framework.

| File | What |
|---|---|
| `photo_serve.py` | The server. Serves files from `DOWNLOAD_TARGET_FOLDER`. |
| `photo_serve_dryrun.py` | Read-only diagnostic: lists every filename shared by more than one `wa` row and which on-disk file the resolver would pick, without starting the server. |
| `requirements.txt` | `Pillow >= 9.4`, `pillow-heif`, `psycopg2-binary` (everything else is standard library). |

## Behaviour

`GET /<filename>` returns the file's bytes (`404` if it isn't there). Most requests are plain static serving with no database or EXIF work.

WhatsApp downloads aren't uniquely named, so one name can exist on disk as `foo.jpg`, `foo(1).jpg`, `foo(2).jpg`. When that happens the TV app adds `?hash_id=<wa.id_hash>` and the server picks the right file:

1. look up `hashes.timestamp` for that hash id (one query);
2. read EXIF `DateTimeOriginal` from each candidate on disk;
3. serve the candidate whose EXIF time is closest (duplicates here are months apart, so closest wins).

Each decision is cached in a dbm file (`resolved_photos`, next to the script) with the candidate count; if a new duplicate appears later, the count changes and the entry is recomputed. `pillow-heif` is required, not optional: WhatsApp media includes HEIC, which plain Pillow cannot open, so EXIF reads would silently fail without it.

## Setup

1. `pip install -r server/requirements.txt`
2. Create `server/config.json` (gitignored; never commit it, and keep these credentials out of the TV app and `webapp/`). It is a direct Postgres connection, not the Supabase anon key:
   ```json
   { "DB_NAME": "...", "DB_USER": "...", "DB_PASSWORD": "...", "DB_HOST": "...", "DB_PORT": "5432" }
   ```
3. Edit the constants at the top of `photo_serve.py`: `DOWNLOAD_TARGET_FOLDER` (where the photos are) and `PORT` (must match `PHOTO_SERVER_URL`, currently 8080 in the file).
4. `python server/photo_serve.py`, and keep it running (a scheduled task or service rather than a foreground window).
5. Optional spot check any time: `python server/photo_serve_dryrun.py` (run from this folder; it imports the server's helpers and config).

## Security

There is no authentication. The server listens on all interfaces, so keep it on the home LAN and do not expose or port-forward it. The Postgres credentials in `config.json` are privileged.

More background (the duplicate-filename mechanism, the HEIC story): root `README.md` and `CLAUDE.md`.
