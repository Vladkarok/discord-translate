# State

**Protocol version:** 2
**Updated:** 2026-12-22T02:12:42+01:00
**Tool last wrote:** Claude Code
**Branch:** master
**Last code commit:** fa780a594e31cb2e81f646aa0690956a46457ec5 docs: match the new application behaviour
**Code worktree:** clean
**Tracked dirty code paths:** none
**Relevant untracked code paths:** none
**Active task:** none
**Latest session read:** docs/agent/sessions/2026-12-17-000305-claude-dependency-refresh.md

## Now

Fixes from a full project review are live. PR #3 (deploy pipeline,
backup scripts, docs) and PR #4 (the bot) are merged; prod runs
`ghcr.io/vladkarok/discord-translate:fa780a5`, 0 restarts at the check.
The new behaviour has not been tried in live Discord yet.

## Resume prompt

Ask the owner for the results of the live checks under "Next" item 1,
and compare them with `docker compose logs bot` on the VPS. The friend
click in a DM matters most: the panel now runs `resolveAccess`, which
refuses a click if Discord sends no context, and the owner would not see
that. If friends are locked out, fix it in
`src/interactions/translate-panel.ts` or roll back with
`gh workflow run deploy.yml -f image_tag=a5dc303` (same pipeline, old
bot code). `master` is ahead of origin by memory-only commits that wait
for `publish session`. The owner's uncommitted edits in `AGENTS.md`,
`CLAUDE.md` and `.codex/notes.md` are his: do not commit, stash or
revert them unless he asks. Use Node 22 (`mise exec node@22 --`);
`better-sqlite3` does not load on the default Node 26.

## In flight

- Live checks after PR #4, none done yet.
- Memory in flight, not committed: owner's edits in `AGENTS.md`,
  `CLAUDE.md`, `.codex/notes.md`.
- Unpushed on `master`: memory-only commits, including this save.

## Next

1. (Owner) Live checks: a three-line message keeps three lines; a
   forwarded message translates; Swap and Save work; a friend translates
   and clicks the panel in a DM.
2. (Owner) `publish session` when ready.
3. (Owner, optional) Second review by GPT Astra once it is free; the
   owner asked to wait for that.
4. Follow-up PRs, none started: GitHub Actions majors; move off Node 22
   (end of life 2027-04-30); `.github/dependabot.yml`; eslint 10.

## Open questions / blockers

- Remove Swap? Recommended: yes. It resends the original text under the
  wrong language whenever detection was right.
- Say "Already in <language>" when the text is already in the target
  language? Recommended: yes, only if the text also came back unchanged.
- Daily backup with a copy off the VPS? Recommended: yes. No backup job
  was found in the VPS user's crontab. Leaving the translation cache out
  of backups needs a database-level snapshot first.
- Cleanup of merged worktrees and branches (see the session file).

## Environments

- VPS (`ssh kc-vprojects`): image `:fa780a5`, started
  2026-12-22T01:10:49Z. Healthy tags in `.deployed-tags`: `6c48496`,
  `a5dc303`, `fa780a5`. Compose output of the latest deploy is in
  `deploy.log` there (private: it can quote `.env`). SQLite in named
  volume `discord-translate_bot-data`.
  verify-with: `ssh kc-vprojects 'cd apps/discord-translate && docker compose ps && cat .deployed-tags'`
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
