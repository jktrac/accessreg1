#!/bin/bash
# TracRegisterOne: demonstration with sample data (macOS).
#
# Put this file in any folder and double-click it. It downloads the latest version next to this file, builds a sample
# database (a made-up company: 3 campuses, 100 terminals, 500 employees, contractors, visitors and 90 days of transactions
# ending now) and starts the app on it, on its own port, so it never touches your real database.
#
# The sample data is built again on each day you start it, so that people are "on site" at the time of the demonstration.
# Everything in it is invented. The user names and the password are shown in this window and saved in "demo-logins.txt".
# To stop the app: press Control+C in this window, or close the window.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/app"; DB="$HERE/demo-data.db"; LOGINS="$HERE/demo-logins.txt"; PORT=8095
KEY="demo-data-key-not-a-secret"                      # not a secret: the sample data holds nothing real
ZIP_URL="https://github.com/jktrac/accessreg1/archive/refs/heads/main.zip"
say() { printf '\n%s\n' "$*"; }
stop() { say "$*"; echo; read -r -p "Press Return to close this window." _; exit 1; }

command -v node >/dev/null 2>&1 || stop "Node.js is not installed. Install version 22 or newer from https://nodejs.org and run this again."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || stop "Node.js $NODE_MAJOR is too old. Install version 22 or newer from https://nodejs.org."

# ---- update: fetch the latest version; keep the one already here if the download fails
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
say "Looking for the latest version…"
UPDATED=""
if curl -fsSL --max-time 60 -o "$TMP/app.zip" "$ZIP_URL" && unzip -q "$TMP/app.zip" -d "$TMP/new" && SRC="$(ls -d "$TMP/new"/*/ 2>/dev/null | head -1)" && SRC="${SRC%/}" && [ -f "$SRC/src/main.ts" ]; then   # the folder in the download carries the repository's name: take whichever it is
  NEW="$(grep -o '"version": *"[^"]*"' "$SRC/package.json" | head -1 | cut -d'"' -f4)"
  OLD="$( [ -f "$APP/package.json" ] && grep -o '"version": *"[^"]*"' "$APP/package.json" | head -1 | cut -d'"' -f4 )"
  if [ "$NEW" != "${OLD:-}" ]; then
    rm -rf "$APP.previous"; [ -d "$APP" ] && mv "$APP" "$APP.previous"
    mv "$SRC" "$APP"; echo "Updated ${OLD:-(nothing)} -> $NEW."; UPDATED=1
  else echo "Already on the latest version ($NEW)."; fi
elif [ -f "$APP/src/main.ts" ]; then echo "Could not download (no internet?). Starting the version already here."
else stop "Could not download the app and there is no earlier copy here. Check the internet connection and try again."; fi
[ -f "$APP/scripts/demo-data.ts" ] || stop "This version of the app has no sample data builder. Connect to the internet and run this again to update."

# ---- stop a copy that is still running on this port
OLD_PID="$(lsof -ti ":$PORT" 2>/dev/null | head -1)"
if [ -n "$OLD_PID" ]; then echo "Stopping the copy already running on port $PORT."; kill "$OLD_PID" 2>/dev/null; sleep 1; fi
cd "$APP" || stop "The app folder is missing."

# ---- sample data: built once a day, and again after an update
TODAY="$(date +%Y-%m-%d)"; BUILT="$( [ -f "$DB" ] && date -r "$DB" +%Y-%m-%d )"
if [ ! -f "$DB" ] || [ "$BUILT" != "$TODAY" ] || [ -n "$UPDATED" ]; then
  say "Building the sample data (about half a minute)…"
  ACCESSCTL_SECRET_KEY="$KEY" node --no-warnings scripts/demo-data.ts "$DB" > "$LOGINS.new" 2>&1 || { cat "$LOGINS.new"; stop "The sample data could not be built (see above)."; }
  mv "$LOGINS.new" "$LOGINS"
else echo "Using the sample data built earlier today."; fi
sed -n '/^Sign in with any of these/,/^Start the app on this data/p' "$LOGINS" | sed '$d'

( for _ in $(seq 1 40); do sleep 0.5; if curl -fs -o /dev/null "http://localhost:$PORT/"; then command -v open >/dev/null 2>&1 && open "http://localhost:$PORT"; break; fi; done ) &
say "Starting the demonstration on http://localhost:$PORT"
echo "The 100 simulated terminals are loaded in the first two minutes; the screens work meanwhile."
echo "Leave this window open while you use it. Press Control+C to stop."
# The app stops with code 75 when it wants to be started again (after a client is put back from a backup).
CODE=75
while [ "$CODE" -eq 75 ]; do
  PORT="$PORT" ACCESSCTL_DEMO=1 ACCESSCTL_PLATFORM=supplier ACCESSCTL_SECRET_KEY="$KEY" ACCESSCTL_DB="$DB" ACCESSCTL_BACKUP=off node --no-warnings src/main.ts
  CODE=$?
done
[ "$CODE" -eq 0 ] || [ "$CODE" -eq 130 ] || stop "The app stopped with an error (see above)."
