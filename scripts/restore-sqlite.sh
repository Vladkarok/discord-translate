#!/usr/bin/env bash
# Restore the discord-translate SQLite database from a backup archive.
#
# Usage: ./scripts/restore-sqlite.sh <archive.tgz>
#
# Stop the bot first with `docker compose down`; this script refuses to run
# while any container uses the volume. It checks the database in the archive,
# asks for confirmation, saves the current database to
# backups/before-restore-<UTC time>.tgz and then replaces it. Restoring that
# file undoes the restore. Start the bot with `docker compose up -d` after it.
#
# Optional env: DT_VOLUME_NAME and DT_IMAGE, as in backup-sqlite.sh.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <archive.tgz>" >&2
  exit 2
fi

SRC="$1"
VOLUME="${DT_VOLUME_NAME:-discord-translate_bot-data}"
APP_DIR=$(dirname -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")")
LOCK="$APP_DIR/.ops.lock" # shared with backup-sqlite.sh and deploy.sh

if [[ ! -f "$SRC" ]]; then
  echo "error: backup archive not found: $SRC" >&2
  exit 1
fi

# Readable by all, so a lock file created by root works for the deploy user too.
if ! { [[ -e "$LOCK" ]] || (umask 022 && : >> "$LOCK"); } || ! exec 9< "$LOCK"; then
  echo "error: cannot open the lock file '$LOCK'." >&2
  exit 1
fi
if ! flock --exclusive --nonblock 9; then
  echo "error: a deploy, a backup or another restore is running (lock: $LOCK)." >&2
  echo "       Nothing was changed. Try again when it is done." >&2
  exit 1
fi

# The bot has the SQLite file open and could write over the restored data. Ask
# Docker about the volume, not about a compose project, so this also finds a
# container that was started in another way.
require_unused_volume() {
  local in_use
  if ! in_use=$(docker ps -q --filter "volume=$VOLUME"); then
    echo "error: could not ask Docker whether volume '$VOLUME' is in use." >&2
    exit 1
  fi
  if [[ -n "$in_use" ]]; then
    echo "error: a running container uses volume '$VOLUME'. Stop the bot first:" >&2
    echo "         docker compose down" >&2
    exit 1
  fi
}
require_unused_volume

# The same function is in backup-sqlite.sh.
find_image() {
  local ids
  if [[ -n "${DT_IMAGE:-}" ]]; then
    echo "$DT_IMAGE"
    return
  fi
  ids=$(docker ps -aq --filter label=com.docker.compose.service=bot \
    --filter "volume=$VOLUME") || return 1
  if [[ -n "$ids" ]]; then
    docker inspect --format '{{.Image}}' "${ids%%$'\n'*}"
  else
    # Compose quotes .env values in its errors, so they are not shown.
    (cd "$APP_DIR" && docker compose config --images bot 2>/dev/null </dev/null)
  fi
}
if ! IMAGE=$(find_image) || [[ -z "$IMAGE" ]]; then
  echo "error: could not find out which image the bot uses. Set DT_IMAGE." >&2
  exit 1
fi
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "error: image '$IMAGE' is not on this host. Nothing was changed." >&2
  echo "       Get it with 'docker compose pull bot' in '$APP_DIR' (or" >&2
  echo "       'docker compose build' in a clone), or set DT_IMAGE." >&2
  exit 1
fi

# Usage: helper [docker run option...] -- <entrypoint> [argument...]
helper() {
  local options=()
  while [[ "$1" != -- ]]; do
    options+=("$1")
    shift
  done
  local entrypoint="$2"
  shift 2
  # No log driver: Docker would keep a copy of the data in the container log.
  timeout --foreground --kill-after=15 150 \
    docker run --rm --init --pull=never --network none --log-driver none \
    --entrypoint "$entrypoint" "${options[@]}" "$IMAGE" "$@"
}

# Fails unless the archive on stdin is complete and holds only ./bot.sqlite
# and its SQLite side files, each at most once and as a regular file. From
# stdin, because GNU tar takes a name with a colon for a remote host.
check_members() {
  local members
  members=$(LC_ALL=C tar -tvz --numeric-owner -f - |
    sed -E 's/^(.)[^ ]* +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ /\1 /') || return 1
  if grep -qvxE 'd \./|- \./bot\.sqlite(-wal|-shm|-journal)?' <<<"$members"; then return 1; fi
  if [[ -n "$(sort <<<"$members" | uniq -d)" ]]; then return 1; fi
  grep -qxF -e '- ./bot.sqlite' <<<"$members"
}

STAGE=$(mktemp -d)
SAFETY_TMP=""
cleanup() {
  rm -rf -- "$STAGE"
  if [[ -n "$SAFETY_TMP" ]]; then rm -f -- "$SAFETY_TMP"; fi
}
trap cleanup EXIT

# From here on only this copy is used, so what is checked is what is installed.
cp -- "$SRC" "$STAGE/source.tgz"
if ! check_members < "$STAGE/source.tgz"; then
  echo "error: '$SRC' is damaged, has no ./bot.sqlite at its top level, or" >&2
  echo "       contains something else. Nothing was changed." >&2
  exit 1
fi

# Reads the archive on stdin, writes one with the checked database to stdout.
VALIDATE_JS=$(cat <<'JS'
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const Database = require('better-sqlite3');

try {
  const dir = mkdtempSync(`${tmpdir()}/dt-`);
  const file = `${dir}/bot.sqlite`;
  execFileSync('tar', ['-xzf', '-', '-C', dir], { stdio: ['inherit', 'ignore', 'inherit'] });
  // An index of the WAL that SQLite rebuilds. A copied one can be out of date.
  rmSync(`${file}-shm`, { force: true });

  // Leaving WAL mode moves the rows that are only in the WAL into the database.
  let db = new Database(file, { fileMustExist: true });
  const mode = db.pragma('journal_mode = DELETE', { simple: true });
  db.close();
  if (mode !== 'delete') throw new Error('could not merge the WAL file');

  db = new Database(file, { readonly: true, fileMustExist: true });
  const integrity = db.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok') throw new Error('the integrity check failed');
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const table of ['users', 'owner_prefs', 'provider_usage', 'translation_cache']) {
    if (!hasTable.get(table)) throw new Error(`table ${table} is missing`);
  }
  db.close();

  execFileSync('tar', ['-czf', '-', '-C', dir, './bot.sqlite'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
}
JS
)

# Without the volume, so a bad archive cannot reach the live data.
if ! helper -i --user node --workdir /app -- \
  node --input-type=commonjs -e "$VALIDATE_JS" \
  < "$STAGE/source.tgz" > "$STAGE/checked.tgz" ||
  ! check_members < "$STAGE/checked.tgz" ||
  ! tar -xzOf - ./bot.sqlite < "$STAGE/checked.tgz" > "$STAGE/bot.sqlite"; then
  echo "error: '$SRC' has no usable bot database. Nothing was changed." >&2
  exit 1
fi

echo "warning: about to replace the database in volume '$VOLUME'."
CONFIRM=""
# With a limit, because deploys and backups wait for the lock meanwhile.
read -r -t 600 -p "type 'yes' to continue: " CONFIRM || true
if [[ "$CONFIRM" != "yes" ]]; then
  echo "aborted."
  exit 1
fi
require_unused_volume # the prompt may have been open for a long time

# Create the volume if it doesn't exist yet (fresh-host restore).
docker volume create "$VOLUME" >/dev/null

# Save the files as they are, because the database may be too damaged to open.
# As root, because it may also have the wrong owner. Status 3: no database.
# Status 4: a WAL without its database, which can still hold all the data.
mkdir -p -- "$APP_DIR/backups"
SAFETY="$APP_DIR/backups/before-restore-$(date -u +%Y%m%dT%H%M%SZ).tgz"
SAFETY_TMP=$(mktemp -- "$SAFETY.tmp.XXXXXX")
status=0
# shellcheck disable=SC2016 # expands in the container
helper --user root --volume "$VOLUME:/data" -- sh -c '
  set -eu
  cd /data
  if [ ! -e bot.sqlite ]; then
    for file in bot.sqlite-wal bot.sqlite-journal; do [ ! -e "$file" ] || exit 4; done
    exit 3
  fi
  set -- ./bot.sqlite
  for file in ./bot.sqlite-wal ./bot.sqlite-shm ./bot.sqlite-journal; do
    if [ -e "$file" ]; then set -- "$@" "$file"; fi
  done
  tar -czf - "$@"
' > "$SAFETY_TMP" </dev/null || status=$?

if [[ "$status" = 3 ]]; then
  SAFETY=""
  echo "The volume has no database yet, so there is nothing to save."
elif [[ "$status" = 4 ]]; then
  echo "error: volume '$VOLUME' has a bot.sqlite-wal or -journal file but no bot.sqlite." >&2
  echo "       It may hold data. Move it out of the volume first. Nothing was changed." >&2
  exit 1
# ln, unlike mv, never replaces an existing file.
elif [[ "$status" != 0 ]] || ! check_members < "$SAFETY_TMP" ||
  ! ln -T -- "$SAFETY_TMP" "$SAFETY"; then
  echo "error: could not save the current database. Nothing was changed." >&2
  exit 1
else
  echo "saved the current database -> $SAFETY"
fi

# Saving took a while, and somebody may have started the bot by hand.
require_unused_volume

# Until the new file is complete, a failure leaves the old database as it was.
# The old WAL must go before the rename: next to the new database it would
# corrupt it. So its rows are merged into the old database first, and an
# interruption at any point leaves one complete database. A failed merge does
# not stop the restore: a damaged database is a main reason to run it, and the
# saved archive has all the old files. The checksum catches a stream that was
# cut off. deploy.sh looks for the label.
SUM=$(sha256sum < "$STAGE/bot.sqlite")
MERGE_JS=$(cat <<'JS'
const Database = require('better-sqlite3');
try {
  const db = new Database('/data/bot.sqlite', { fileMustExist: true });
  const mode = db.pragma('journal_mode = DELETE', { simple: true });
  db.close();
  if (mode !== 'delete') process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
JS
)
# shellcheck disable=SC2016 # expands in the container
if ! helper -i --label=dt.restore=1 --user root --workdir /app --volume "$VOLUME:/data" -- sh -c '
  set -eu
  new=/data/.bot.sqlite.restore # may be left over from an interrupted run
  trap "rm -f $new" EXIT
  rm -f "$new"
  cat > "$new"
  [ "$(sha256sum < "$new")" = "$1" ]
  chmod 644 "$new"
  chown 1000:1000 /data "$new"
  sync
  if [ -e /data/bot.sqlite ]; then
    node --input-type=commonjs -e "$2" ||
      echo "note: could not merge the old WAL file; the saved archive has it." >&2
  fi
  rm -f /data/bot.sqlite-wal /data/bot.sqlite-shm /data/bot.sqlite-journal
  mv -f "$new" /data/bot.sqlite
' sh "$SUM" "$MERGE_JS" < "$STAGE/bot.sqlite"; then
  echo "error: could not install the database in volume '$VOLUME'." >&2
  if [[ -n "$SAFETY" ]]; then
    echo "       The previous database is saved in $SAFETY" >&2
  fi
  exit 1
fi

echo "ok: restored '$SRC' -> volume '$VOLUME'"
if [[ -n "$SAFETY" ]]; then
  echo "    to undo this, restore $SAFETY"
fi
echo "    now bring the bot back up: docker compose up -d"
