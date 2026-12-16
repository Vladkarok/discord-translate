# State

**Protocol version:** 2
**Updated:** 2026-12-17T00:03:05+01:00
**Tool last wrote:** Claude Code
**Branch:** master
**Last code commit:** 6c48496f240c675de106c3e9de6ebc04abe8b96b fix: bump dependencies to clear Dependabot alerts
**Code worktree:** clean
**Tracked dirty code paths:** none
**Relevant untracked code paths:** none
**Active task:** none
**Latest session read:** docs/agent/sessions/2026-06-12-001455-claude-code-review-fixes-tests.md

## Now

Dependency refresh is merged and live. PR #2 (rebase merge, `c71f6dc` +
`6c48496`) cleared all Dependabot alerts (0 open) with patch/minor bumps
only; prod runs `ghcr.io/vladkarok/discord-translate:6c48496` on Node
22.24.0 and the owner confirmed live translate works. Nothing in flight
in code.

## Resume prompt

The bot is live on `:6c48496` and no task is active. `master` is ahead
of `origin/master` by memory-only commits (`5dde699` docs(agent) wording
plus this save); they touch only `AGENTS.md` and `docs/agent/**`, which
`deploy.yml` ignores, and they go out only on `publish session`. The
owner's uncommitted edits in `AGENTS.md`, `CLAUDE.md` and
`.codex/notes.md` (wording trims, DeepL to Google in the intro) are his
in-flight work: do not commit, stash or revert them unless he asks. Run
`npm ci` before local dev work, because `node_modules` in this checkout
predates the new lockfile. To check prod, run the VPS `verify-with`
below and expect `:6c48496` Up. Rollback is
`gh workflow run deploy.yml -f image_tag=6832417` with the tag given
explicitly, since `latest` now points at the new image.

## In flight

- Memory in flight, not committed: owner's edits in `AGENTS.md`,
  `CLAUDE.md`, `.codex/notes.md` (dated 2026-11-12 and 2026-12-08).
- Unpushed on `master`: `5dde699` and this save commit.

## Next

1. (Owner) `publish session` when ready; decide whether to commit the
   three edited identity files.
2. (Owner decision) Cleanup: T3 worktree and branch
   `fix/dependency-vulnerabilities` (merged), remote branch
   `chore/dependency-security-refresh` from the closed PR #1.
3. Follow-up PRs, one each, none started: readiness check in
   `scripts/deploy.sh` (it watches about 20 s, command registration can
   take 60 s to fail); GitHub Actions major bumps; move off Node 22
   (end of life 2027-04-30); `.github/dependabot.yml`; eslint 10.

## Open questions / blockers

- PR #1 was closed as a side effect of the "Close #1" wording in the
  PR #2 body. Its lockfile left 5 alerts open, so it is superseded;
  reopen only if the owner wants it.

## Environments

- Local dev (Linux, Docker + Compose): bot container stopped to avoid
  Discord gateway conflict with prod. Leftover local images
  `discord-translate:dep-refresh-local` and `discord-translate:dev`.
  verify-with: `docker ps --filter name=discord-translate --format '{{.Names}} {{.Status}}'`
- VPS (`ssh kc-vprojects`): image
  `ghcr.io/vladkarok/discord-translate:6c48496`, Up since
  2026-12-16T19:17:57Z, 0 restarts, Node 22.24.0 (bundled undici
  6.29.2). Previous image `:6832417`. SQLite in named volume
  `discord-translate_bot-data`.
  verify-with: `ssh kc-vprojects 'cd apps/discord-translate && docker compose --env-file .env ps'`
- Runner (`ssh kc-github-runner`): user `gh-disctrans`, systemd unit
  `actions.runner.Vladkarok-discord-translate.kc-runner-github-disctrans.service`,
  label `disctrans`, SSH alias `disctrans-vprojects` → VPS via
  `~/.ssh/disctrans_vprojects_deploy` (IP-locked + non-interactive on VPS authorized_keys).
  verify-with: `ssh kc-github-runner 'sudo systemctl is-active actions.runner.Vladkarok-discord-translate.kc-runner-github-disctrans.service'`
- GitHub: Dependabot alerts 0 open (54 fixed); Dependabot security
  updates disabled; `master` unprotected; squash merges take commit
  messages, not the PR body.
  verify-with: `gh api 'repos/Vladkarok/discord-translate/dependabot/alerts?state=open&per_page=100' -q length`
