# VPS deployment

What this doc covers: getting the bot running on a small Linux VPS
with Docker, keeping it running, updating it, and backing up the
SQLite state.

There are two ways to run it. **First deploy** and **Update** build the
image from a clone on the VPS. [Production](#production-deployment) runs
images that GitHub Actions publishes and has no clone.

Tested on Debian 12 and Ubuntu 24.04. Should work on any distro with
Docker Engine 24+ and the Compose plugin.

## Prereqs

- A VPS you SSH into (1 vCPU / 512 MB RAM is enough).
- Docker Engine + Compose plugin:
  ```bash
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker $USER          # log out + back in after this
  docker compose version                  # confirm "Docker Compose version v2.x"
  ```
- `.env` values from `docs/deploy/discord-app.md` and
  `docs/deploy/google-cloud.md`.

## First deploy

```bash
git clone https://github.com/<you>/discord-translate.git
cd discord-translate
cp .env.example .env
# Edit .env: fill DISCORD_TOKEN, DISCORD_CLIENT_ID, OWNER_DISCORD_ID,
# GOOGLE_TRANSLATE_API_KEY. Leave the rest at defaults.

docker compose up --build -d
docker compose logs -f bot
```

Healthy startup looks like:

```
{"level":"info","msg":"bot.starting",...}
{"level":"info","msg":"db.opened","path":"/data/bot.sqlite"}
{"level":"info","msg":"db.migrated",...}
{"level":"info","msg":"commands.registered","count":5}
{"level":"info","msg":"bot.ready"}
```

Ctrl-C exits the log follow; the bot keeps running (because
`docker compose up -d` detached it).

Now install via your user-install URL (from the Discord setup doc),
Ctrl/Cmd + R the Discord client, and try `Apps → Translate`.

## Update

```bash
cd ~/discord-translate
git pull
docker compose up --build -d
docker compose logs --tail=50 bot
```

Volume `bot-data` persists across rebuilds, so allowlist, saved
preferences, quota counter, and cache survive.

## Production deployment

A push to `master` starts the Deploy workflow. It runs CI, builds the
image, and then deploys it over SSH with `scripts/deploy.sh`. Each step
needs the one before it to succeed. Pushes that change only the paths in
`paths-ignore` in `deploy.yml` (docs, README, agent files) start nothing.

### What is on the VPS

The app directory is `DEPLOY_APP_DIR` in `deploy.yml`:

| Path | What it is |
|---|---|
| `.env` | Settings and secrets. You create it once; deploys never change it |
| `docker-compose.yml` | Replaced by every deploy, with the image tag written into it |
| `.deployed-tags` | Tags that passed the health check, newest last. The first one is what ran before the file existed |
| `scripts/` | Backup and restore scripts, replaced by every deploy |
| `backups/` | Your backups, and the copies that a restore makes of the database it replaces |
| `.ops.lock` | Stops a deploy, a backup and a restore from running at the same time. Never delete it |
| `deploy.log` | What Compose printed during the latest deploy. It can quote values from `.env`, so do not share it |

`docker-compose.override.yml` must not be there. It tells Compose to
build from source, and there is no source.

### What a deploy does

It uploads its files to a new `.deploy-stage.*` directory and then takes
the lock. If another deploy, a backup or a restore holds the lock for more
than 180 seconds, the deploy fails and changes nothing. This also covers a
deploy that still runs on the VPS after its SSH connection dropped.

Next it pulls the image. If this or an earlier step fails, the running bot
and the live files are not touched. Then it replaces the scripts and
`docker-compose.yml`, recreates the container and waits up to 120 seconds
for `bot.ready`. After 10 more seconds it checks that the bot is still up
and runs the requested image. A redeploy of the same tag also recreates
the container, so expect a few seconds of downtime.

The bot prints `bot.ready` at every `LOG_LEVEL`. Older images print it
only at `info` or `debug`, so use one of those before you roll back to
an image from before that change.

If the health check fails, the workflow fails and the new version stays in
place. The Actions output is public, so it shows the container state but
no bot logs and no Compose output. Read both on the VPS:

```bash
docker compose logs --tail 100 bot
cat deploy.log
```

### Change a setting

Edit `.env` in the app directory, then:

```bash
docker compose up -d
```

This recreates the container if `.env` changed. `docker compose restart`
is not enough, because it keeps the old values.

### Roll back

Pick a tag from `.deployed-tags`, then run this on your workstation:

```bash
gh workflow run deploy.yml -f image_tag=<sha>
```

This skips CI and the build, and deploys the existing image. The deploy
keeps the images of the last three healthy tags on the VPS. Older ones
are pulled again from GHCR.

If GitHub Actions is not available, edit the tag at the end of the
`image:` line in `docker-compose.yml` on the VPS, then run
`docker compose up -d`. This works without a registry login for the tags
that are still on the VPS. `docker images` shows them. The next deploy
overwrites the edit.

Do not use the `latest` tag in GHCR. The workflow stopped publishing it,
so it points to an old image. Deploys accept only commit SHAs.

## Daily ops

```bash
docker compose ps                          # is it running?
docker compose logs -f bot                  # follow logs
docker compose logs --tail=200 bot          # recent logs
docker compose restart bot                  # bounce; does not read .env again
docker compose up -d                        # apply .env changes
docker compose stop bot                     # stop (volume stays)
docker compose down                         # stop + remove container (volume stays)
docker compose down -v                      # ALSO delete the named volume — DESTRUCTIVE
```

## Backups

The bot owns one piece of stateful data: the SQLite file inside the
`bot-data` named volume. Two scripts in `scripts/` back it up and restore
it. Run them from the clone, or from the app directory in production.

```bash
./scripts/backup-sqlite.sh ./backups/dt-$(date +%Y%m%d-%H%M).tgz
```

You do not have to stop the bot. The script starts a short-lived container
from the bot's own image, copies the database with SQLite's online backup
and checks the copy. The archive holds one file, `./bot.sqlite`, with
everything the bot had saved at that moment. If a run fails, the file that
was there before stays as it was.

### Daily backup

Create the directory first. Cron opens the log file before the script
runs, so without the directory the job never starts.

```bash
mkdir -p backups
crontab -e
# Add this line, with your own directory:
0 4 * * * cd $HOME/apps/discord-translate && ./scripts/backup-sqlite.sh ./backups/dt-day-$(date +\%d).tgz > ./backups/cron.log 2>&1
```

This runs at 04:00 and names the file after the day of the month. There
are at most 31 files. Each one is replaced when that day comes again, so
you can go back about a month. `backups/cron.log` shows the last run only;
a good one ends with a line that starts with `ok:`. If a run fails, the
older file for that day stays. So check the dates with `ls -l backups`
before you restore one.

Nothing copies the backups off the VPS. Set that up yourself.

### Settings

Both scripts expect the database at `/data/bot.sqlite`, so leave
`DATABASE_PATH` at its default. They use the volume
`discord-translate_bot-data`. Compose takes the first part of that name
from the directory name, so set `DT_VOLUME_NAME` if yours differs.

They run the image of the bot's container, also when it is stopped. If
there is no container, they run the image named in `docker-compose.yml`.
Set `DT_IMAGE` to use another one. They never pull an image.

## Restore

Stop the bot, restore, and start it again:

```bash
docker compose down
./scripts/restore-sqlite.sh ./backups/dt-day-01.tgz
docker compose up -d
```

The script does this:

1. It checks the archive and the database in it. If something is wrong, it
   stops and changes nothing.
2. It asks you to type `yes`.
3. It saves the current database to
   `backups/before-restore-<UTC time>.tgz` in the app directory and prints
   that path. If this fails, it stops and changes nothing.
4. It puts the new database in place of the current one.

It refuses to run while a container uses the volume, or while a deploy or
a backup runs. While it waits for your `yes`, deploys and backups wait too
and fail after some minutes. It gives up after 10 minutes.

If the script fails or is interrupted, do not start the bot yet. Run
`docker ps` and wait until no restore container is left. The volume then
holds either the old or the new database. If the script printed the path of
a saved archive, that file has the old one. Trust that file more than the
volume if the old database was damaged.

Older archives that also contain `bot.sqlite-wal` and `bot.sqlite-shm`
still work.

### Undo a restore

Restore the file that the script printed:

```bash
docker compose down
./scripts/restore-sqlite.sh ./backups/before-restore-20261223T040000Z.tgz
docker compose up -d
```

If the replaced database was damaged, its copy is damaged too and the
script refuses it. Nothing deletes the `before-restore` files. Remove them
when you no longer need them.

### Restore on a new host

The script needs the bot's image on the host. The volume does not have to
exist.

- **Production:** set up `.env` and run the Deploy workflow. It brings the
  image and the scripts, and starts the bot with an empty database. Then
  copy the backup to the VPS and follow the steps under
  [Restore](#restore).
- **Clone:** set up `.env`, run `docker compose build`, then
  `./scripts/restore-sqlite.sh` with your backup, then
  `docker compose up -d`.

### Archives in the old format

Archives made with the old `docker run ... tar` command from the header
of `docker-compose.yml` have the database in `data/`. Repack them first:

```bash
mkdir old && tar -xzf old-backup.tgz -C old
tar --owner=1000 --group=1000 -czf repacked.tgz -C old/data .
```

### What is in a backup

- `users` table — allowlisted friend Discord IDs and their saved
  target language / server-usage flag
- `owner_prefs` — your saved default target
- `provider_usage` — running monthly character count (resets next
  billing month)
- `translation_cache` — readable translations from the last 30 days, with
  a hash of each original (rebuildable; losing this only costs a few
  extra Google calls)

The translations are parts of private conversations. The script makes the
archive readable only by you; keep copies just as private.

## Troubleshooting

| Symptom | Diagnose with | Likely fix |
|---|---|---|
| Container restart loop | `docker compose logs bot \| tail -50` | `.env` missing a required var → fail-fast Zod message tells you which |
| `unable to open database file` | logs above | Compose was using a bind mount with wrong ownership. Current `docker-compose.yml` uses a named volume; pull latest |
| `translate.refunded` with `"kind":"auth"` | `detail` in the same log line | `GOOGLE_TRANSLATE_API_KEY` wrong/revoked/not scoped to Translation API |
| Discord commands missing in client | client devtools / `Ctrl+R` | Cache stale — refresh client. If still missing after refresh, check `commands.registered` log line on last boot |
| Bot answers but translation panel doesn't toggle | logs | Session expired — TTL is 20 min. Right-click message, run Translate again |
| `/quota status` says characters_used near limit | n/a | Monthly billing window resets on the first of each calendar month UTC. At the limit, the bot refuses to call Google until then. To change the limit, edit `GOOGLE_MONTHLY_CHAR_LIMIT` and run `docker compose up -d` |

## Logs format

One JSON object per line. Useful filters:

```bash
# Just translations
docker compose logs bot | grep '"msg":"translate.'

# Errors only
docker compose logs bot | grep '"level":"error"'

# Calls that Google refused or that failed
docker compose logs bot | grep 'translate.refunded\|translate.kept_reservation'

# Requests refused by the local monthly limit
docker compose logs bot | grep 'translate.quota_exceeded'
```

| Event | Meaning |
|---|---|
| `translate.success` | A translation, including one from the panel. `billed` is the number of characters charged; `fromCache` is true when Google was not called |
| `translate.refunded` | Google rejected the call, so the characters went back to the local quota |
| `translate.kept_reservation` | The call failed in a way that Google may still bill, such as a timeout. The characters stay counted |
| `translate.failed`, `panel.translate_failed` | What the user was told, for example `auth_error`. The second one is a change made in the panel |

`translate.refunded` and `translate.kept_reservation` carry the reason in
`kind`. `detail` holds Google's own message, or an error code such as
`ENOTFOUND` when the request did not get an answer.

The logger never writes message bodies. Logged fields are user IDs,
language codes, character counts, and billing categories. Google's
`detail` text can include your server IP or project number. Remove it and
the user IDs before you share logs in an issue.

## Hardening (optional)

- **Firewall:** the bot makes outbound calls to Discord gateway +
  REST and to translation.googleapis.com. No inbound ports needed.
  Default-deny inbound is safe.
- **Non-root container:** already the case (Dockerfile uses
  `USER node`).
- **Updates (clone only):** GitHub watcher → `git pull && docker compose
  up --build -d`, or just check weekly.
- **Token rotation:** if you suspect a leak, reset `DISCORD_TOKEN` in the
  Developer Portal, update `.env`, and run `docker compose up -d`. A plain
  `docker compose restart` keeps using the revoked token. Do the same for
  `GOOGLE_TRANSLATE_API_KEY` in the Google Cloud console.
