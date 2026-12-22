#!/usr/bin/env bash
# Deploy script for the self-hosted runner step. Run it from the repo root.
#
# Required env:
#   REPO_OWNER            lowercased GitHub owner (e.g. "vladkarok")
#   IMAGE_TAG             commit SHA to deploy, 7-40 hex characters
#   GHCR_TOKEN            token with packages:read scope (GITHUB_TOKEN)
# Optional env:
#   DEPLOY_SSH_ALIAS      SSH host alias on the runner (default: disctrans-vprojects)
#   DEPLOY_APP_DIR        remote app dir (default: /home/vladkarok/apps/discord-translate)
#   DEPLOY_READY_TIMEOUT  seconds to wait for bot.ready (default: 120)
#   DEPLOY_SETTLE         seconds the bot must stay up after that (default: 10)
#
# The output lands in public Actions logs, so this script never prints bot
# logs: they contain Discord user IDs. Compose output goes to deploy.log on
# the VPS, because Compose quotes .env values in its errors and warnings.

set -euo pipefail

target_alias="${DEPLOY_SSH_ALIAS:-disctrans-vprojects}"
app_dir="${DEPLOY_APP_DIR:-/home/vladkarok/apps/discord-translate}"

: "${REPO_OWNER:?REPO_OWNER is required}"
: "${IMAGE_TAG:?IMAGE_TAG is required}"
: "${GHCR_TOKEN:?GHCR_TOKEN is required}"

if [[ ! "$IMAGE_TAG" =~ ^[0-9a-f]{7,40}$ ]]; then
  echo "ERROR: IMAGE_TAG must be a commit SHA (7-40 lowercase hex characters)." >&2
  exit 2
fi
IMAGE_TAG="${IMAGE_TAG:0:7}" # deploy.yml publishes 7-character tags only

q() { printf "%q" "$1"; }

# Write the tag into the compose file here, so a plain `docker compose up -d`
# on the VPS later starts this same image. Not `docker compose config`: that
# would copy the .env values into the output.
rendered=$(mktemp)
trap 'rm -f "$rendered"' EXIT
sed "s|\${IMAGE_TAG:-dev}|$IMAGE_TAG|" docker-compose.yml > "$rendered"
if ! grep -qF "image: ghcr.io/$REPO_OWNER/discord-translate:$IMAGE_TAG" "$rendered"; then
  echo "ERROR: could not pin the image tag in docker-compose.yml." >&2
  exit 1
fi
chmod 644 "$rendered" # scp copies the mode, and mktemp creates 0600

# The arguments below are meant to expand here, on the runner.
# shellcheck disable=SC2029
ssh "$target_alias" "mkdir -p $(q "$app_dir")/scripts"
scp "$rendered" "$target_alias:$(q "$app_dir")/docker-compose.next.yml"
scp -p scripts/backup-sqlite.sh scripts/restore-sqlite.sh \
  "$target_alias:$(q "$app_dir")/scripts/"

# shellcheck disable=SC2029
printf "%s" "$GHCR_TOKEN" | ssh "$target_alias" \
  "umask 077; cat > $(q "$app_dir")/.ghcr-token"

# shellcheck disable=SC2029
ssh "$target_alias" \
  "APP_DIR=$(q "$app_dir") REPO_OWNER=$(q "$REPO_OWNER") IMAGE_TAG=$(q "$IMAGE_TAG") READY_TIMEOUT=$(q "${DEPLOY_READY_TIMEOUT:-120}") SETTLE=$(q "${DEPLOY_SETTLE:-10}") bash -s" <<'REMOTE'
set -euo pipefail

cd "$APP_DIR"

next=docker-compose.next.yml
history=.deployed-tags # healthy tags, oldest first
compose_log=deploy.log # output of the latest deploy's compose commands
repo="ghcr.io/$REPO_OWNER/discord-translate"
cid=""
docker_config=""

cleanup() {
  rm -f .ghcr-token "$next"
  if [ -n "$docker_config" ]; then rm -rf "$docker_config"; fi
}
trap cleanup EXIT

fail() {
  echo "ERROR: $1" >&2
  if [ -n "$cid" ]; then
    docker inspect --format \
      'state={{.State.Status}} exit={{.State.ExitCode}} restarts={{.RestartCount}}' "$cid" >&2 || true
  fi
  echo "docker-compose.yml now names $IMAGE_TAG. Healthy tags, oldest first: $(tail -n 5 "$history" 2>/dev/null | xargs)" >&2
  echo "Read the logs on the VPS: docker compose logs --tail 100 bot, and $compose_log" >&2
  exit 1
}

check_up() {
  local state
  state=$(docker inspect --format '{{.State.Status}}/{{.RestartCount}}' "$cid") ||
    fail "the container disappeared."
  [ "$state" = "running/0" ] || fail "the container is not healthy."
}

is_ready() {
  # Not `grep -q`: it exits at the first match, which breaks the pipe and
  # makes the match look like a failure under pipefail.
  docker logs "$cid" 2>&1 | grep -F '"msg":"bot.ready"' >/dev/null
}

# Before the first recorded deploy, the only known good tag is the running one.
seed_history() {
  local old image tag
  if [ -s "$history" ]; then return; fi
  old=$(docker compose -f "$next" ps -q bot 2>>"$compose_log")
  if [ -z "$old" ]; then return; fi
  image=$(docker inspect --format '{{.State.Status}} {{.Config.Image}}' "$old")
  tag=${image##*:}
  if [[ "$image" == "running "* && "$tag" =~ ^[0-9a-f]{7,40}$ ]]; then
    echo "$tag" > "$history"
  fi
}

# Remove this repo's images except the last three distinct healthy tags.
# Other projects on the host are none of our business.
remove_old_images() {
  local keep tag
  keep=$(tac "$history" | awk '!seen[$0]++ && ++n <= 3') || return 1
  if [ -z "$keep" ]; then return 1; fi
  docker images "$repo" --format '{{.Tag}}' | while read -r tag; do
    if ! grep -qxF "$tag" <<<"$keep"; then
      docker rmi "$repo:$tag" </dev/null >/dev/null 2>&1 || true
    fi
  done
}

main() {
  if [ ! -f .env ]; then
    echo "ERROR: $APP_DIR/.env missing. scp it from a workstation before first deploy." >&2
    exit 1
  fi

  # A private config keeps this short-lived login away from the host's own.
  docker_config=$(mktemp -d)
  export DOCKER_CONFIG="$docker_config"
  if [ -d "$HOME/.docker/cli-plugins" ]; then
    ln -s "$HOME/.docker/cli-plugins" "$DOCKER_CONFIG/cli-plugins"
  fi

  # Until the mv below, a failure leaves the live file and container alone.
  docker login ghcr.io -u "$REPO_OWNER" --password-stdin < .ghcr-token
  # A file, not the SSH channel, for a second reason: if the connection drops
  # during `up`, Compose would die on its next write, after it has removed the
  # old container and before it starts the new one.
  (umask 077 && : > "$compose_log.new")
  mv -f "$compose_log.new" "$compose_log"
  if ! docker compose -f "$next" pull bot >>"$compose_log" 2>&1; then
    echo "ERROR: could not pull $repo:$IMAGE_TAG. The running bot was not touched." >&2
    echo "Details are in $APP_DIR/$compose_log on the VPS." >&2
    exit 1
  fi
  seed_history

  mv -f "$next" docker-compose.yml
  # Always recreate: the restart count starts at 0 and the logs are fresh.
  local up=0
  docker compose up -d --remove-orphans --no-build --force-recreate >>"$compose_log" 2>&1 || up=$?
  cid=$(docker compose ps -aq bot 2>>"$compose_log") || true
  [ "$up" = 0 ] || fail "docker compose up failed."
  [ -n "$cid" ] || fail "no bot container after docker compose up."

  local ready=0 deadline=$((SECONDS + READY_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    check_up
    if is_ready; then
      ready=1
      break
    fi
    sleep 2
  done
  [ "$ready" = 1 ] || fail "no bot.ready within ${READY_TIMEOUT}s."
  sleep "$SETTLE"
  check_up

  if [ "$(tail -n 1 "$history" 2>/dev/null)" != "$IMAGE_TAG" ]; then
    echo "$IMAGE_TAG" >> "$history"
  fi
  remove_old_images || echo "WARN: could not clean up old images." >&2

  echo "Deploy complete: $(date -u +%FT%TZ) image=$repo:$IMAGE_TAG"
}

# bash reads this script from stdin. As a function it is read in full before
# anything runs, and /dev/null keeps every command from eating the rest.
main </dev/null
REMOTE
