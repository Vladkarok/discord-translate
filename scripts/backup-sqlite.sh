#!/usr/bin/env bash
# Back up the discord-translate SQLite database to a tar.gz archive.
#
# Usage: ./scripts/backup-sqlite.sh <output-archive.tgz>
#
# Works while the bot is running. A throwaway container of the bot's own image
# copies the database with SQLite's online backup, checks the copy and packs it
# as ./bot.sqlite. The output is only replaced once the new archive is
# complete, so a failed backup never destroys a good one.
#
# Optional env:
#   DT_VOLUME_NAME  volume with the database (default: discord-translate_bot-data)
#   DT_IMAGE        image to run (default: the bot container's, else the one in
#                   docker-compose.yml). It must be on this host already.
#
# The archive holds readable translations. It is created with mode 0600.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <output-archive.tgz>" >&2
  exit 2
fi

OUT="$1"
VOLUME="${DT_VOLUME_NAME:-discord-translate_bot-data}"
APP_DIR=$(dirname -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")")
LOCK="$APP_DIR/.ops.lock" # shared with restore-sqlite.sh and deploy.sh

if [[ -d "$OUT" ]]; then
  echo "error: '$OUT' is a directory, not an archive name." >&2
  exit 2
fi

# Shared: backups may overlap, but a restore must not replace the files that
# this script is reading. Longer than a deploy normally takes.
# Readable by all, so a lock file created by root works for the deploy user too.
if ! { [[ -e "$LOCK" ]] || (umask 022 && : >> "$LOCK"); } || ! exec 9< "$LOCK"; then
  echo "error: cannot open the lock file '$LOCK'." >&2
  exit 1
fi
if ! flock --shared --wait 300 9; then
  echo "error: a deploy or a restore is still running (lock: $LOCK)." >&2
  exit 1
fi

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  echo "error: volume '$VOLUME' does not exist." >&2
  echo "       set DT_VOLUME_NAME or run 'docker compose up' first." >&2
  exit 1
fi

# The same function is in restore-sqlite.sh.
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
  echo "error: image '$IMAGE' is not on this host. Run 'docker compose pull bot'" >&2
  echo "       in '$APP_DIR', or set DT_IMAGE to a local image of the bot." >&2
  exit 1
fi

# Only the archive may go to stdout.
BACKUP_JS=$(cat <<'JS'
const { execFileSync } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const Database = require('better-sqlite3');

const main = async () => {
  const dir = mkdtempSync(`${tmpdir()}/dt-`);
  const copy = `${dir}/bot.sqlite`;

  const live = new Database('/data/bot.sqlite', { readonly: true, fileMustExist: true });
  // All pages in one step: between steps, a write by the bot restarts the copy.
  const { totalPages } = await live.backup(copy, { progress: () => 0x7fffffff });
  live.close();
  // A busy database resolves with nothing copied instead of an error.
  if (!(totalPages > 0)) throw new Error('nothing was copied: the database is empty or busy');

  // One self-contained file, with no WAL to keep next to it.
  let db = new Database(copy, { fileMustExist: true });
  const mode = db.pragma('journal_mode = DELETE', { simple: true });
  db.close();
  if (mode !== 'delete') throw new Error('could not turn WAL mode off in the copy');

  db = new Database(copy, { readonly: true, fileMustExist: true });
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
};

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
JS
)

mkdir -p -- "$(dirname -- "$OUT")"
# Write through a symlink, instead of replacing it in the mv below.
if [[ -L "$OUT" ]]; then OUT=$(realpath -- "$OUT"); fi
TMP=$(mktemp -- "$OUT.tmp.XXXXXX")
trap 'rm -f -- "$TMP"' EXIT

# The volume is writable because SQLite has to create the -shm file to read a
# WAL database that nobody has open. No log driver: Docker would keep a second
# copy of the archive in the container log. --init makes node stop on a signal.
if ! timeout --foreground --kill-after=15 150 \
  docker run --rm --init --pull=never --network none --log-driver none \
  --user node --workdir /app --entrypoint node -v "$VOLUME:/data" \
  "$IMAGE" --input-type=commonjs -e "$BACKUP_JS" > "$TMP" </dev/null; then
  echo "error: the backup failed. '$OUT' was not written." >&2
  exit 1
fi

# Listing reads the whole archive, so this also catches a truncated one. From
# stdin, because GNU tar takes a name like dt-10:00.tgz for a remote host.
if ! LISTING=$(tar -tzf - < "$TMP") || [[ "$LISTING" != ./bot.sqlite ]]; then
  echo "error: the new archive is damaged. '$OUT' was not written." >&2
  exit 1
fi

mv -f -- "$TMP" "$OUT"

SIZE=$(du -h -- "$OUT" | cut -f1)
echo "ok: backed up volume '$VOLUME' -> $OUT ($SIZE)"
