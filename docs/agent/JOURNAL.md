# Journal

Append-only chronology of meaningful completed work and decisions.
Newest at the bottom. One entry per `save session`. Read by tail or by
searching for a slug — not loaded whole every session.

Durable decisions are also indexed one-line in `docs/agent/DECISIONS.md`.
That file is the lookup; this file is the narrative.

---

<!--
Entry format:

## YYYY-MM-DD HH:MM <tool> <slug>
- <one-line accomplishment>
- <key decision if any>
- see: docs/agent/sessions/<file>.md
-->

## 2026-05-25 21:47 codex translation-plan

- Created a detailed implementation plan for the Discord translation bot and recorded the fresh-repo state.
- Decided v1 should use DeepL primary, optional Google fallback, native Discord user install, and owner-managed allowlist/quota controls.
- see: docs/agent/sessions/2026-05-25-214703-codex-translation-plan.md

## 2026-05-25 22:24 claude bootstrap-and-plan-refinement

- Bootstrapped project chrome: customized AGENTS.md, README.md replaced with project README, identity files verified.
- Removed template-package detritus (BOOTSTRAP_PROMPT.md, INSTALL_FOR_CLAUDE.md, docs/ARCHITECTURE.md, docs/meta/, EXAMPLE-*.template) that does not belong in the project tree.
- Refined v1 plan for 3-user personal scale: DeepL-only (Google deferred), better-sqlite3 (no ORM), hash-only cache default, atomic quota check-and-increment, per-user daily cap, dropped allowed_servers table, dropped owner-in-DB, dropped MessageContent intent, container runs non-root.
- Created multi-session task file `docs/agent/tasks/discord-translation-bot.md` (Active: yes) mirroring revised milestones M0-M6 as checkboxes.
- see: docs/agent/sessions/2026-05-25-222358-claude-bootstrap-and-plan-refinement.md

## 2026-05-26 17:47 codex plan-rationale

- Folded useful deep-research findings into the canonical implementation plan and added rationale comments for major decisions.
- Reversed default per-user daily cap: v1 now uses provider monthly quota as the hard stop; optional per-user throttle is deferred until real abuse/noise appears.
- Added DeepL mapping, placeholder integrity, refund-only-when-definitely-unbilled quota semantics, and V1/V2 evolution boundaries.
- see: docs/agent/sessions/2026-05-26-174746-codex-plan-rationale.md

## 2026-05-27 22:40 claude v1-complete

- Shipped M0–M6 in one multi-turn session: TS package + Docker, discord.js client, SQLite + access control, Google Cloud Translation v2 adapter (pivoted from DeepL mid-build), interactive collapsible panel + session store, hash-only cache + /quota status + embed promotion, and deploy docs + backup scripts.
- Manually verified M1–M5 against the user's live Discord client and GCP Translation API. Final commit: `9fb0050 docs: deployment + ops walk-throughs and SQLite backup scripts (M6)`.
- Marked active task `discord-translation-bot` completed (Active: no). The bot is feature-complete and documented; nothing pushed yet.
- see: docs/agent/sessions/2026-05-27-224000-claude-v1-complete.md

## 2026-05-28 20:46 claude cicd-and-russian

- Stood up full CI/CD: private repo `Vladkarok/discord-translate`, GH Actions CI (typecheck/lint/format), Deploy workflow that builds+pushes to `ghcr.io/vladkarok/discord-translate` and ships to VPS via new self-hosted runner `kc-runner-github-disctrans` (user `gh-disctrans`) using SSH alias `disctrans-vprojects` with IP-locked non-interactive key. Bot live in prod; local container stopped to free Discord gateway lock.
- Follow-on: added Russian (`ru`) to Google provider's accepted sets, SUPPORTED_LANGS list, and Discord LOCALE_TO_ISO map. Auto-deployed via the new pipeline.
- Gotcha: VPS sshd silently rejects `from=10.0.89.2` without quotes; must be `from="10.0.89.2"`.
- see: docs/agent/sessions/2026-05-28-204630-claude-cicd-and-russian.md

## 2026-06-11 18:21 claude remove-dual-graph-mempalace

- Tooling hygiene, no code changes: removed dual-graph MCP from this repo (reverted its uncommitted CLAUDE.md/.gitignore edits, deleted `.dual-graph/`, dropped MCP entry) after token-cost analysis showed break-even-at-best on a 27-file codebase with its context store unused.
- Uninstalled mempalace machine-wide (~610M freed; inactive since 2026-04-30). Kept dual-graph in `email-to-telegram-internal` (42k LOC — right scale) but flagged its index as 9 commits stale → re-scan there.
- see: docs/agent/sessions/2026-06-11-182111-claude-remove-dual-graph-mempalace.md

## 2026-06-11 19:38 claude config-cleanup-ecc-removal

- Config hygiene follow-up: removed four dead dual-graph hooks from this repo's local settings; uninstalled the everything-claude-code plugin machine-wide (~58M, wrong-project summary injection was the last straw); modernized ~/.claude/settings.json (attribution properly disabled, MAX_THINKING_TOKENS 32000, away summary off).
- Trimmed dead ECC references from global rules and from CLAUDE.md/AGENTS.md/PROTOCOL.md (generic vendor-collision rule retained); scanned all ~/Work Claude settings — one stale permission removed, the rest live by design.
- see: docs/agent/sessions/2026-06-11-193852-claude-config-cleanup-ecc-removal.md

## 2026-06-12 00:14 claude code-review-fixes-tests

- Code-review hardening: 4 bugs + 6 polish items fixed (c0c3d42); first
  test suite, 66 vitest cases, CI gates on npm test (727a53e).
- Decision: version 1.0.0; src/languages.ts single source of truth.
- see: docs/agent/sessions/2026-06-12-001455-claude-code-review-fixes-tests.md

## 2026-12-17 00:03 claude dependency-refresh

- Dependency refresh: 44 Dependabot alerts cleared with patch/minor
  bumps (PR #2, rebase merge, `c71f6dc` + `6c48496`); prod on `:6c48496`,
  0 open alerts, owner confirmed live translate.
- Decision: majors (Node 22, eslint 9, GitHub Actions) deferred to
  separate PRs; PR #1 superseded and closed.
- see: docs/agent/sessions/2026-12-17-000305-claude-dependency-refresh.md

## 2026-12-22 02:12 claude review-fixes-shipped

- Full project review by Opus 5.6; fixes merged as PR #3 (deploy, backup,
  docs) and PR #4 (bot). Prod on `:fa780a5`, tests 66 → 306.
- Decision: deploys take SHAs only and wait for CI and `bot.ready`; PRs
  limited to collaborators because of the self-hosted runner.
- Live Discord checks are still open.
- see: docs/agent/sessions/2026-12-22-021242-claude-review-fixes-shipped.md

## 2026-12-23 10:43 claude astra-review-shipped

- GPT Astra review of PRs #3 and #4; fixes merged as PR #5, prod on
  `:51ca6bc`, tests 306 → 376. Daily backup runs on the VPS since 2026-12-22.
- Decision: backups use SQLite's online backup; a restore checks first and
  can be undone.
- see: docs/agent/sessions/2026-12-23-104327-claude-astra-review-shipped.md
