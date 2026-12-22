#!/usr/bin/env bash
# Restore the discord-translate SQLite volume from a backup archive.
#
# Usage: ./scripts/restore-sqlite.sh <archive.tgz>
#
# Stop the bot first with `docker compose down`; this script refuses to run
# while any container uses the volume. It checks the archive, asks for
# confirmation, wipes the volume and extracts the archive into it. Bring the
# bot back up with `docker compose up -d` after this finishes.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <archive.tgz>" >&2
  exit 2
fi

SRC="$1"
VOLUME="${DT_VOLUME_NAME:-discord-translate_bot-data}"

if [[ ! -f "$SRC" ]]; then
  echo "error: backup archive not found: $SRC" >&2
  exit 1
fi

# Check the archive before touching anything. Listing reads all of it, so a
# truncated file fails here. The database must be at the top level, as
# backup-sqlite.sh writes it; anywhere else the bot would start empty.
# From stdin, because tar and docker -v both give a colon in a file name a
# special meaning.
if ! LISTING=$(tar -tzf - < "$SRC") || ! grep -qxF ./bot.sqlite <<<"$LISTING"; then
  echo "error: '$SRC' is damaged or has no ./bot.sqlite at its top level." >&2
  echo "       Nothing was changed." >&2
  exit 1
fi

# Refuse to restore while the bot is running: it has the SQLite file open
# and could write over the restored data. Ask Docker about the volume, not
# about a compose project, so this works from any directory.
if ! IN_USE=$(docker ps -q --filter "volume=$VOLUME"); then
  echo "error: could not ask Docker whether volume '$VOLUME' is in use." >&2
  exit 1
fi
if [[ -n "$IN_USE" ]]; then
  echo "error: a running container uses volume '$VOLUME'. Stop the bot first:" >&2
  echo "         docker compose down" >&2
  exit 1
fi

# Create the volume if it doesn't exist yet (fresh-host restore).
docker volume create "$VOLUME" >/dev/null

echo "warning: about to wipe and replace contents of volume '$VOLUME'."
read -r -p "type 'yes' to continue: " CONFIRM
if [[ "$CONFIRM" != "yes" ]]; then
  echo "aborted."
  exit 1
fi

# Extract only if the wipe worked: a leftover WAL file from the old database
# would corrupt the restored one.
docker run --rm -i \
  -v "$VOLUME:/data" \
  alpine:3 \
  sh -c 'rm -rf /data/* /data/.[!.]* /data/..?* && tar -xzf - -C /data' < "$SRC"

echo "ok: restored '$SRC' -> volume '$VOLUME'"
echo "    now bring the bot back up: docker compose up -d"
