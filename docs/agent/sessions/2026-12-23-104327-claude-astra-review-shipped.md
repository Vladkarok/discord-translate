# Session 2026-12-23 10:43 — claude — astra-review-shipped

**Tool:** Claude Code
**Started from session:** docs/agent/sessions/2026-12-22-021242-claude-review-fixes-shipped.md
**Branch:** master
**Code worktree:** clean
**Tracked dirty code paths:** none
**Relevant untracked code paths:** none
**Active task:** none

Continued in the same T3 thread, without a `start session` verb. Code was
written in T3 worktrees; this save was made in the main checkout after
`git pull --rebase --autostash`.

## Done

- 2026-12-22: the owner confirmed line breaks, a forwarded message, Swap
  and Save in live Discord.
- 2026-12-22: daily backup in the VPS user's crontab, 04:00, into
  `backups/dt-day-DD.tgz` (31 slots, about 0.4 MB each). The scheduled
  runs on 22 and 23 December worked.
- GPT Astra reviewed PRs #3 and #4: 13 findings, all real, none urgent.
  Astra and the main session agreed the scope, two Opus 5.6 agents
  implemented it, Astra and `/code-review` reviewed the result, and Astra
  passed the final version.
- PR #5, rebase merge, ends in `51ca6bc`. Tests: 306 → 376.
  - Backup: SQLite online backup in a container of the bot's image, checked.
  - Restore: checks first, saves the current database to
    `backups/before-restore-*.tgz`, installs with a rename.
  - Deploy: per-run staging, image ID check, `.ops.lock` shared with backup
    and restore.
  - Bot: text and controls stay together after a lost Discord answer, no
    stale notices, refunds go to the charged month, API key format check,
    shape check of Google's response.
- Checked in production after the deploy: `bot.ready`, 0 restarts, no
  errors; backup through the exact cron line; a new and an old archive
  restored into a temporary volume (removed since) with the same row counts
  as the live database; a real Google translation with the deployed code.

## Changed files / intent

- `src/**`, `tests/**`, `scripts/**`, `docs/deploy/**`, `README.md`: on
  `master` via PR #5.
- Not touched: `AGENTS.md`, `CLAUDE.md`, `.codex/notes.md`. They are dirty
  with the owner's own edits.

## Decisions

- Not fixed on purpose: repeated selections can bill the same text twice;
  no response size limit; no cleaner for orphaned temporary files.
- A failed merge of the old WAL does not stop a restore: a damaged database
  is a main reason to run one, and the saved archive has the old files.
- Backups stay on the VPS for now, and nothing reports a failed run.
  (also indexed in docs/agent/DECISIONS.md)

## Failed approaches / do not retry

- `tar` of the live volume: the database and its WAL are read at different
  moments.
- A read-only volume mount for the backup: SQLite cannot open a WAL database
  there once the `-shm` file is gone.
- Moving the current database away before the new one is in place: an
  interruption leaves no database, and the bot then creates an empty one.
- better-sqlite3's `backup()` can resolve with 0 pages when the database is
  busy. Check the count and the copy.

## Next

1. (Owner) One translation in Discord after this deploy, with Swap and Save.
2. (Owner) A friend's panel click in a DM is still untested.
3. (Owner) `publish session`.
4. (Owner) Decide on Swap, "Already in <language>", and a backup copy off
   the VPS.

## Resume prompt

PR #5 is live on `:51ca6bc` and checked from the server side; nobody has
clicked in Discord since that deploy. Ask the owner for one translation
with Swap and Save, and compare it with
`ssh kc-vprojects 'cd apps/discord-translate && docker compose logs --tail 100 bot'`.
A friend's panel click in a DM is still open: look for `panel.denied`.
Rollback to the previous bot is
`gh workflow run deploy.yml -f image_tag=fa780a5`. Work on Node 22. Leave
the owner's uncommitted edits in the three identity files alone.
