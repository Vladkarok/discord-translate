# State

**Protocol version:** 2
**Updated:** 2026-12-23T10:43:27+01:00
**Tool last wrote:** Claude Code
**Branch:** master
**Last code commit:** 51ca6bc59bb7595eb94bd8c214e858b5a5380c45 docs: say which copy to trust after an interrupted restore
**Code worktree:** clean
**Tracked dirty code paths:** none
**Relevant untracked code paths:** none
**Active task:** none
**Latest session read:** docs/agent/sessions/2026-12-22-021242-claude-review-fixes-shipped.md

## Now

PR #5, the fixes from a GPT Astra review, is live: prod runs
`ghcr.io/vladkarok/discord-translate:51ca6bc`, 0 restarts at the check.
Backup, restore into a temporary volume and a Google call were checked in
production. Nobody has clicked in Discord since this deploy.

## Resume prompt

Ask the owner for one translation with Swap and Save after the deploy of
2026-12-23, and compare it with `docker compose logs bot` on the VPS. A
friend's panel click in a DM is still untested: the panel refuses a click
if Discord sends no context, and the owner would not see that. Look for
`panel.denied`. Roll back with
`gh workflow run deploy.yml -f image_tag=fa780a5`. `master` is ahead of
origin by memory-only commits that wait for `publish session`. The owner's
uncommitted edits in `AGENTS.md`, `CLAUDE.md` and `.codex/notes.md` are
theirs: do not commit, stash or revert them unless asked. Use Node 22
(`mise exec node@22 --`); `better-sqlite3` does not load on the default
Node 26.

## In flight

- Memory in flight, not committed: owner's edits in `AGENTS.md`,
  `CLAUDE.md`, `.codex/notes.md`.
- Unpushed on `master`: memory-only commits, including this save.

## Next

1. (Owner) One live translation with Swap and Save; later a friend's panel
   click in a DM.
2. (Owner) `publish session` when ready.
3. Follow-up PRs, none started: GitHub Actions majors; move off Node 22
   (end of life 2027-04-30); `.github/dependabot.yml`; eslint 10.

## Open questions / blockers

- Remove Swap? Recommended: yes. It resends the original text under the
  wrong language whenever detection was right.
- Say "Already in <language>" when the text is already in the target
  language? Recommended: yes, only if the text also came back unchanged.
- Copy the daily backup off the VPS? Recommended: yes. The copies are on the
  same disk as the live database, and nothing reports a failed run.

## Environments

- VPS (`ssh kc-vprojects`): image `:51ca6bc`, started
  2026-12-23T09:25:42Z. Healthy tags in `.deployed-tags`: `6c48496`,
  `a5dc303`, `fa780a5`, `51ca6bc`; the last three images are kept. Compose
  output of the latest deploy is in `deploy.log` there (private: it can
  quote `.env`). SQLite in named volume `discord-translate_bot-data`.
  verify-with: `ssh kc-vprojects 'cd apps/discord-translate && docker compose ps && cat .deployed-tags'`
- Backup: the VPS user's crontab, daily at 04:00, `backups/dt-day-DD.tgz`.
  `backups/cron.log` holds the last run only.
  verify-with: `ssh kc-vprojects 'cd apps/discord-translate && ls -l backups && cat backups/cron.log'`
- Deploy: a push to `master` runs CI, then build, then deploy. Manual
  runs need an explicit SHA; `latest` is no longer published.
  verify-with: `gh run list --workflow deploy.yml --limit 3`
- GitHub: PRs can be opened by collaborators only, and workflow runs from
  all external contributors need approval (set 2026-12-22, because the
  self-hosted runner serves a public repo). Dependabot: 0 open alerts.
  verify-with: `gh api repos/Vladkarok/discord-translate/actions/permissions/fork-pr-contributor-approval`
- Runner (`ssh kc-github-runner`): user `gh-disctrans`, systemd unit
  `actions.runner.Vladkarok-discord-translate.kc-runner-github-disctrans.service`,
  label `disctrans`, SSH alias `disctrans-vprojects` → VPS.
  verify-with: `ssh kc-github-runner 'systemctl is-active actions.runner.Vladkarok-discord-translate.kc-runner-github-disctrans.service'`
- Local dev: the bot container stays stopped to avoid a Discord gateway
  conflict with prod.
  verify-with: `docker ps --filter name=discord-translate --format '{{.Names}} {{.Status}}'`
