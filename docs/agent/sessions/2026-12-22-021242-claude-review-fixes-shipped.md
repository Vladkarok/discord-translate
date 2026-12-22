# Session 2026-12-22 02:12:42 — claude — review-fixes-shipped

**Tool:** Claude Code
**Started from session:** docs/agent/sessions/2026-12-17-000305-claude-dependency-refresh.md
**Branch:** master
**Code worktree:** clean
**Tracked dirty code paths:** none
**Relevant untracked code paths:** none
**Active task:** none

Continued in the same T3 thread, without a `start session` verb. Code was
written in T3 worktrees; this save was made in the main checkout after
`git pull --rebase --autostash`.

## Done

- Full project review by Claude Opus 5.6 (ultracode): nothing high, 3
  medium and 17 low findings, plus nits.
- The reviewer and the main session agreed a fix plan. Two Opus 5.6
  agents implemented it; a fresh Opus 5.6 agent reviewed the result. Its
  one medium finding (Compose output in the SSH channel and the public
  log) was fixed before the merge.
- PR #3, rebase merge, `d7519ec`..`a5dc303`: CI gates build and deploy;
  image tag pinned in the compose file on the VPS; the deploy waits for
  `bot.ready`; no bot logs or Compose output in Actions; `.deployed-tags`;
  safe backup and restore; docs of the real production layout.
- Manual deploy rehearsed with the live tag `a5dc303`: CI and build
  skipped, deploy green. A switch to an older tag was not rehearsed.
- PR #4, rebase merge, ending in `fa780a5`: forwarded messages, line
  breaks as `<br>`, consistent panel state, access check on panel clicks,
  quota limit applied at startup, clearer provider errors, no Google call
  for text without letters, owner ID validation, unused settings removed.
- Tests: 66 → 306. Typecheck and lint now cover `tests/`.
- GitHub settings, with the owner's go-ahead: pull requests from
  collaborators only; approval for all external contributors' runs.
- Production checked read-only after each deploy: `:fa780a5` running,
  0 restarts, `bot.ready` logged. 0 open Dependabot alerts.
- Correction to the previous session: the owner's test on 2026-12-16 was
  a cache hit, so it did not prove that `:6c48496` could reach Google. A
  test on 2026-12-22 did (`billed: 50`).

## Changed files / intent

- `src/**`, `tests/**`, `scripts/**`, `.github/workflows/**`, Compose
  files, `README.md`, `docs/deploy/**`: all on `master` via PRs #3 and #4.
- `docker-compose.override.yml` is new. It holds `build: .` for clones
  and must never be copied to the VPS.
- Not touched: `AGENTS.md`, `CLAUDE.md`, `.codex/notes.md`. They are dirty
  with the owner's own edits.

## Decisions

- Deploys take commit SHAs only; `latest` is no longer published.
- Rollback is manual and documented, not automatic.
- The cache stays readable for 30 days; the docs now say so.
- Swap stays until the owner decides.
  (also indexed in docs/agent/DECISIONS.md)

## Failed approaches / do not retry

- `sed` on the live compose file: after a failed pull it would already
  name the new tag. The file is rendered on the runner and moved into
  place after the pull.
- `docker compose config` for rendering writes `.env` values into the
  output.
- `docker logs … | grep -q` under `pipefail` reports a match as a failure.
- Compose output in the SSH channel: a dropped connection can kill
  Compose between removing the old container and starting the new one.
- `Antigravity` in T3 returned `RESOURCE_EXHAUSTED` (429) with quota
  left. Opus 5.6 is available through the Claude provider.

## Next

1. (Owner) Live checks: three-line message, forwarded message, Swap and
   Save, and a friend's panel click in a DM.
2. (Owner) Decide on Swap, "Already in <language>", and daily backups.
3. (Owner) `publish session`.
4. (Owner decision) Cleanup of merged leftovers: three T3 worktrees under
   `~/.t3/worktrees/discord-translate/`; local branches
   `fix/dependency-vulnerabilities`, `fix/deploy-review-findings`,
   `fix/app-review-findings`, `docs/app-behaviour`,
   `integration/review-fixes`; the remote `fix/*` branches; and
   `chore/dependency-security-refresh` from the closed PR #1.

## Resume prompt

Everything from the project review is merged and live on `:fa780a5`, but
no one has tried the new behaviour in Discord yet. Start by asking the
owner for the four live checks above and compare them with
`ssh kc-vprojects 'cd apps/discord-translate && docker compose logs --tail 100 bot'`.
A friend's panel click in a DM is the one to insist on: look for
`panel.denied` in the logs. Rollback to the old bot code with the new
pipeline is `gh workflow run deploy.yml -f image_tag=a5dc303`. If the
three-line test fails, the change to look at is `eba59a0`. Work on Node 22.
Leave the owner's uncommitted edits in the three identity files alone.
