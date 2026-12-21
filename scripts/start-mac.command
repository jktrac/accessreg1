#!/bin/bash
# TracRegisterOne: update and start (macOS).
#
# Keep this file in the folder that holds your database (accessctl.db). Double-click it.
# It downloads the latest version, unpacks it next to this file, and starts the app with your settings.
# Your database and settings stay in this folder and are never replaced.
#
# First run: it asks for the secret key once and remembers it in "settings.txt" in this folder.
# To stop the app: press Control+C in this window, or close the window.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/app"                                   # the program lives here; replaced on each update
SETTINGS="$HERE/settings.txt"
DB="$HERE/accessctl.db"
ZIP_URL="https://github.com/jktrac/accessreg1/archive/refs/heads/main.zip"
say() { printf '\n%s\n' "$*"; }
stop() { say "$*"; echo; read -r -p "Press Return to close this window." _; exit 1; }

command -v node >/dev/null 2>&1 || stop "Node.js is not installed. Install version 22 or newer from https://nodejs.org and run this again."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || stop "Node.js $NODE_MAJOR is too old. Install version 22 or newer from https://nodejs.org."

# ---- settings (asked once)
if [ ! -f "$SETTINGS" ]; then
  say "First run. These answers are saved in settings.txt in this folder."
  if [ -f "$DB" ]; then echo "A database is already here. Type the SAME secret key you have been starting the app with."
  else echo "No database here yet: a new one will be made. Choose a secret key (16 characters or more) and keep a copy somewhere safe. Without it the database cannot be opened."; fi
  read -r -s -p "Secret key: " KEY; echo
  [ "${#KEY}" -ge 16 ] || stop "The secret key must be at least 16 characters. Nothing was saved."
  read -r -p "Port [8090]: " PORT_IN
  case "${PORT_IN:-8090}" in ''|*[!0-9]*) stop "The port must be a number, such as 8090. Nothing was saved. (If several lines were pasted at once, paste only the key.)";; esac
  ( umask 077; { printf 'PORT=%s\n' "${PORT_IN:-8090}"; printf 'SECRET_KEY=%s\n' "$KEY"; } > "$SETTINGS" )
  if [ ! -f "$DB" ]; then
    echo "First admin account for the new database:"
    read -r -p "  Tenant (your company, one word, e.g. tractech): " B_T
    read -r -p "  Username (3 characters or more): " B_U
    read -r -s -p "  Password (12 characters or more): " B_P; echo
    BOOT="$B_T:$B_U:$B_P"
  fi
fi
PORT="$(grep '^PORT=' "$SETTINGS" | head -1 | cut -d= -f2-)"; PORT="${PORT:-8090}"
KEY="$(grep '^SECRET_KEY=' "$SETTINGS" | head -1 | cut -d= -f2-)"
[ -n "$KEY" ] || stop "settings.txt has no SECRET_KEY line. Delete settings.txt and run this again to set it up."

# ---- update: fetch the latest version; keep the one already here if the download fails
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
say "Looking for the latest version…"
if curl -fsSL --max-time 60 -o "$TMP/app.zip" "$ZIP_URL" && unzip -q "$TMP/app.zip" -d "$TMP/new" && SRC="$(ls -d "$TMP/new"/*/ 2>/dev/null | head -1)" && SRC="${SRC%/}" && [ -f "$SRC/src/main.ts" ]; then   # the folder in the download carries the repository's name: take whichever it is
  NEW="$(grep -o '"version": *"[^"]*"' "$SRC/package.json" | head -1 | cut -d'"' -f4)"
  OLD="$( [ -f "$APP/package.json" ] && grep -o '"version": *"[^"]*"' "$APP/package.json" | head -1 | cut -d'"' -f4 )"
  if [ "$NEW" != "${OLD:-}" ]; then
    rm -rf "$APP.previous"; [ -d "$APP" ] && mv "$APP" "$APP.previous"     # the last version is kept, in case the new one misbehaves
    mv "$SRC" "$APP"; echo "Updated ${OLD:-(nothing)} -> $NEW."
  else echo "Already on the latest version ($NEW)."; fi
elif [ -f "$APP/src/main.ts" ]; then echo "Could not download (no internet?). Starting the version already here."
else stop "Could not download the app and there is no earlier copy here. Check the internet connection and try again."; fi

# ---- stop a copy that is still running on this port, then start
OLD_PID="$(lsof -ti ":$PORT" 2>/dev/null | head -1)"
if [ -n "$OLD_PID" ]; then echo "Stopping the copy already running on port $PORT."; kill "$OLD_PID" 2>/dev/null; sleep 1; fi
cd "$APP" || stop "The app folder is missing."
( for _ in $(seq 1 40); do sleep 0.5; if curl -fs -o /dev/null "http://localhost:$PORT/"; then command -v open >/dev/null 2>&1 && open "http://localhost:$PORT"; break; fi; done ) &
say "Starting TracRegisterOne on http://localhost:$PORT  (database: $DB)"
echo "Leave this window open while you use it. Press Control+C to stop."
PLATFORM="$(grep "^PLATFORM_TENANT=" "$SETTINGS" | head -1 | cut -d= -f2-)"   # optional line in settings.txt: the supplier's own tenant, which switches licensing on
PUBLIC_URL="$(grep "^PUBLIC_URL=" "$SETTINGS" | head -1 | cut -d= -f2-)"           # optional line: https://your.server, the address AI assistants sign in at
# The app stops with code 75 when it wants to be started again (after a client is put back from a backup).
CODE=75
while [ "$CODE" -eq 75 ]; do
  PORT="$PORT" ACCESSCTL_SECRET_KEY="$KEY" ACCESSCTL_DB="$DB" ACCESSCTL_BOOTSTRAP="${BOOT:-}" ACCESSCTL_PLATFORM="$PLATFORM" ACCESSCTL_PUBLIC_URL="$PUBLIC_URL" node --no-warnings src/main.ts
  CODE=$?
done
[ "$CODE" -eq 0 ] || [ "$CODE" -eq 130 ] || stop "The app stopped with an error (see above)."
