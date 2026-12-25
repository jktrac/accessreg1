#!/data/data/com.termux/files/usr/bin/bash
# TracRegisterOne: demonstration with sample data, on an Android phone or tablet (in Termux).
#
# For showing the demonstration from a phone. It is not a way to run a real system: Android stops apps in the background.
#
# One-time setup: install Termux from F-Droid (not the Play Store), open it and run
#     pkg update && pkg install nodejs curl unzip
# Then, in a folder of its own, run this file with:  bash ./start-demo-android.sh
# It downloads the latest version next to this file, builds a sample database (a made-up company: 3 campuses,
# 100 terminals, 500 employees, contractors, visitors and 90 days of transactions ending now) and starts the app on it.
#
# The sample data is built again on each day you start it, so that people are "on site" at the time of the demonstration.
# Everything in it is invented. The user names and the password are shown here and saved in "demo-logins.txt".
# To stop the app: press Control+C (the CTRL key above the keyboard, then C), or close Termux.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/app"; DB="$HERE/demo-data.db"; LOGINS="$HERE/demo-logins.txt"; PORT=8095
KEY="demo-data-key-not-a-secret"                      # not a secret: the sample data holds nothing real
ZIP_URL="https://github.com/jktrac/accessreg1/archive/refs/heads/main.zip"
say() { printf '\n%s\n' "$*"; }
stop() { say "$*"; echo; exit 1; }

command -v node >/dev/null 2>&1 || stop "Node.js is not installed. Run:  pkg update && pkg install nodejs curl unzip"
command -v curl >/dev/null 2>&1 && command -v unzip >/dev/null 2>&1 || stop "curl or unzip is missing. Run:  pkg install curl unzip"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' || stop "Node.js $(node -v) is too old: version 22.18 or newer is needed. Run:  pkg update && pkg upgrade nodejs"
node --no-warnings -e 'require("node:sqlite")' 2>/dev/null || stop "This Node.js has no built-in SQLite, which the app needs. Run:  pkg update && pkg upgrade nodejs"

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

# ---- stop a copy this file started earlier and that is still running
PIDFILE="$HERE/demo.pid"
if [ -f "$PIDFILE" ]; then OLD_PID="$(cat "$PIDFILE" 2>/dev/null)"; case "$OLD_PID" in ''|*[!0-9]*) ;; *) if kill -0 "$OLD_PID" 2>/dev/null; then echo "Stopping the copy already running."; kill "$OLD_PID" 2>/dev/null; sleep 1; fi;; esac; rm -f "$PIDFILE"; fi
cd "$APP" || stop "The app folder is missing."

# ---- sample data: built once a day, and again after an update
TODAY="$(date +%Y-%m-%d)"; BUILT="$( [ -f "$DB" ] && date -r "$DB" +%Y-%m-%d )"
if [ ! -f "$DB" ] || [ "$BUILT" != "$TODAY" ] || [ -n "$UPDATED" ]; then
  say "Building the sample data (a minute or more on a phone)…"
  ACCESSCTL_SECRET_KEY="$KEY" node --no-warnings scripts/demo-data.ts "$DB" > "$LOGINS.new" 2>&1 || { cat "$LOGINS.new"; stop "The sample data could not be built (see above)."; }
  mv "$LOGINS.new" "$LOGINS"
else echo "Using the sample data built earlier today."; fi
sed -n '/^Sign in with any of these/,/^Start the app on this data/p' "$LOGINS" | sed '$d'

# ---- keep the phone from pausing Termux, and say where other devices find the demonstration
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock
trap 'rm -rf "$TMP"; rm -f "$PIDFILE"; command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock' EXIT
ADDR="$(node -e 'try { const n = require("os").networkInterfaces(); const a = Object.entries(n).filter(([k]) => /^(wlan|ap|swlan|eth)/.test(k)).flatMap(([, v]) => v).find(x => x.family === "IPv4" && !x.internal); if (a) console.log(a.address); } catch {}' 2>/dev/null)"
( for _ in $(seq 1 120); do sleep 0.5; if curl -fs -o /dev/null "http://localhost:$PORT/"; then command -v termux-open-url >/dev/null 2>&1 && termux-open-url "http://localhost:$PORT"; break; fi; done ) &
say "Starting the demonstration on http://localhost:$PORT  (open this in Chrome on this phone)"
if [ -n "$ADDR" ]; then echo "From another device on the same Wi-Fi: http://$ADDR:$PORT"
else echo "From another device on the same Wi-Fi: http://<this phone's Wi-Fi address>:$PORT  (the address is under Settings > Wi-Fi > the network's details)"; fi
echo "The 100 simulated terminals are loaded in the first few minutes; the screens work meanwhile."
echo "Keep Termux open while you use it. Press Control+C to stop."
# The app stops with code 75 when it wants to be started again (after a client is put back from a backup).
CODE=75
while [ "$CODE" -eq 75 ]; do
  PORT="$PORT" ACCESSCTL_DEMO=1 ACCESSCTL_PLATFORM=supplier ACCESSCTL_SECRET_KEY="$KEY" ACCESSCTL_DB="$DB" ACCESSCTL_BACKUP=off node --no-warnings src/main.ts &
  echo $! > "$PIDFILE"; wait $!
  CODE=$?
done
[ "$CODE" -eq 0 ] || [ "$CODE" -eq 130 ] || [ "$CODE" -eq 143 ] || stop "The app stopped with an error (see above)."
