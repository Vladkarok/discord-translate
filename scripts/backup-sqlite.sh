#!/usr/bin/env bash
# Back up the discord-translate SQLite volume to a tar.gz archive.
#
# Usage: ./scripts/backup-sqlite.sh <output-archive.tgz>
#
# Strategy: spin up a throwaway alpine container, mount the named volume
# read-only and tar its contents to a temporary file next to the output.
# The output is only replaced once that file is a complete archive that
# contains the database, so a failed backup never destroys a good one.
#
# This works while the bot is running, but tar copies bot.sqlite and its
# WAL file one after the other. A write in between can leave a snapshot
# that is missing it or, rarely, is damaged. Stop the bot first when you
# need a guaranteed consistent copy.
#
# The archive holds readable translations. It is created with mode 0600.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <output-archive.tgz>" >&2
  exit 2
fi

OUT="$1"
VOLUME="${DT_VOLUME_NAME:-discord-translate_bot-data}"

if [[ -d "$OUT" ]]; then
  echo "error: '$OUT' is a directory, not an archive name." >&2
  exit 2
fi

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  echo "error: volume '$VOLUME' does not exist." >&2
  echo "       set DT_VOLUME_NAME or run 'docker compose up' first." >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT")"
# Write through a symlink, instead of replacing it in the mv below.
if [[ -L "$OUT" ]]; then OUT=$(realpath "$OUT"); fi
TMP=$(mktemp "$OUT.tmp.XXXXXX")
trap 'rm -f "$TMP"' EXIT

docker run --rm \
  -v "$VOLUME:/data:ro" \
  alpine:3 \
  tar -czf - -C /data . > "$TMP" </dev/null

# Listing reads the whole archive, so this also catches a truncated one. From
# stdin, because GNU tar takes a name like dt-10:00.tgz for a remote host.
if ! LISTING=$(tar -tzf - < "$TMP") || ! grep -qxF ./bot.sqlite <<<"$LISTING"; then
  echo "error: the new archive is damaged or has no ./bot.sqlite." >&2
  echo "       '$OUT' was not written." >&2
  exit 1
fi

mv -f "$TMP" "$OUT"

SIZE=$(du -h "$OUT" | cut -f1)
echo "ok: backed up volume '$VOLUME' -> $OUT ($SIZE)"
