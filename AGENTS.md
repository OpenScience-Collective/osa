# Open Science Assistant (OSA)

A precise, reliable AI assistant platform for researchers working with open science tools. Built for accuracy over scale; serving small research communities from lab servers.

## Development Workflow

**All development follows: Issue -> Feature Branch (from develop) -> PR to develop -> Review -> Merge**

**Branch Strategy:**
- `main` - Production releases only. Merging does NOT deploy; publishing a
  stable release does (issue #379).
  - Always has stable versions (no `.dev` suffix)
  - CI automatically strips `.dev` suffix if merged accidentally
  - Releases tagged with `--latest` flag
- `develop` - Integration branch, auto-deploys to dev
  - Has `.dev` suffix on versions (e.g., `0.5.1.dev0`)
- `feature/*` - Feature branches, created from and merged to `develop`

**Branch Protection (GitHub rulesets `protect-main` / `protect-dev` / `prevent-branch-deletion`):**
- Both `main` and `develop` require changes to go through a pull request; direct pushes are blocked
- `main` requires at least 1 approving review before merge, from someone other than the PR author; an Admin-role account may bypass this review requirement for a self-merge (`bypass_actors` on both rulesets)
- `develop` requires no approving review (`required_approving_review_count: 0` since 2026-11-10), so a reviewed feature PR merges without `--admin`; the agent review (`.rules/code_review.md`) and green `Lint` and `Test (3.12)` checks are the gate, and the branch must be up to date with `develop`
- A separate, non-bypassable `prevent-branch-deletion` ruleset (no exempt actors) protects both branches from deletion regardless of the admin bypass above — see `docs/adr/0005-enforce-pr-approval-requirement.md` for why this needed its own ruleset
- `main` only allows a regular merge commit (`allowed_merge_methods: ["merge"]`) — release PRs are not squashed, so the individual feature history survives on `main`
- `develop` allows merge or squash; feature branches into `develop` are always squash-merged per the workflow below
- This is live repository configuration, not code — re-verify current state with `gh api repos/OpenScience-Collective/osa/rulesets/<id>` (ids and the full re-verification procedure are in the ADR above) rather than trusting this bullet list if it's been a while

**Version Management (Fully Automated — do not manually bump in release PRs):**
- `develop` branch: Versions end with `.devN` suffix (e.g., `0.5.1.dev0`, `0.5.1.dev1`)
- `main` branch: Versions are stable, no suffix (e.g., `0.5.1`)
- **On every push to `develop`** (`.github/workflows/auto-bump-dev.yml`):
  1. Increments `.devN` (e.g., `0.5.1.dev0` -> `0.5.1.dev1`)
  2. Skips on bot commits, `Bump version to ...` messages, `[skip ci]`, `[skip-bump]`
  3. Then deploys develop once: dispatches `docker-build.yml` (the dev image, `:dev`) and `publish-testpypi.yml` (the new dev version on TestPyPI) for the bumped commit, or for the pushed commit when there was no bump. Neither workflow runs on a push to `develop` itself, and Tests skips the bump commit, so a merge is tested once and deployed once, at the version `develop` ends at
- **When `src/version.py` changes on `main`**:
  1. `ensure-stable-version.yml` strips `.dev` suffix if present
  2. `tag-release.yml` creates git tag (e.g., `v0.5.1`)
  3. `release.yml` creates GitHub release marked as "latest"
- **After every stable release on main** (`.github/workflows/sync-develop.yml`):
  1. Merges `main` back into `develop`
  2. Bumps `develop` to `<next-patch>.dev0` (e.g., `0.5.2.dev0`)
  3. This avoids the manual "resolve `src/version.py` conflict in release PR" dance
- Manual version bumps use `scripts/bump_version.py` (rarely needed — the automation handles dev increments and post-release sync)

1. **Pick an issue** from GitHub Issues
2. **Create feature branch from develop**: `git checkout develop && git pull && git checkout -b feature/issue-N-short-description`
3. **Implement** with atomic commits
4. **Review** using `/pr-review-toolkit:review-pr` before creating PR: at most two rounds, per `.rules/code_review.md`
5. **Give every finding an outcome** (fixed, rejected with a reason, or filed as an issue for untouched code); fix commits go on the feature branch, never a follow-up PR (a large fix is the one exception, see `.rules/code_review.md`)
6. **Create PR to develop**: `gh pr create --base develop`
7. **Squash and merge**: `gh pr merge --squash --delete-branch` (always squash to keep history clean)
8. **Close the issue**: an issue closes when the pull request that resolves it merges into `develop`, not at the release. GitHub honours `Closes #N` only for a pull request merged into the default branch (`main`), so for a `develop` merge it does nothing on its own; `.github/workflows/close-issues-on-develop-merge.yml` reads the keywords (`Closes`, `Fixes`, `Resolves`, followed by `#N`, `OpenScience-Collective/osa#N` or the issue URL) in the PR body and closes those issues with a comment. Write one keyword per issue: in `Closes #1, #2` only #1 counts, as with GitHub. Keywords inside code spans and fenced blocks are ignored, and a pull request number is skipped. A CI skip marker anywhere in the squash message (it can come from a branch commit's message) starts no workflow, so close the issue by hand then. Check the issue is closed after the merge, and close it by hand (`gh issue close N --reason completed --comment "Done in #PR"`) if the PR body had no keyword. A feature PR should not name its epic; close an epic when its last child closes. An issue that needs verification on develop-demo before it counts as done stays open with a comment saying so, and the PR body says `Refs #N` instead of `Closes #N`.

```bash
# Example workflow
gh issue list                                    # Find issue to work on
git checkout develop && git pull                 # Start from develop
git checkout -b feature/issue-7-interfaces       # Create branch
# ... implement ...
git add -A && git commit -m "feat: add X"       # Atomic commits
/pr-review-toolkit:review-pr                     # Review before PR
# Fix accepted findings as commits on this branch (max two rounds), no follow-up PR
gh pr create --base develop --title "feat: add X" --body "Closes #7"
git push -u origin feature/issue-7-interfaces
gh pr merge --squash --delete-branch             # SQUASH MERGE to keep history clean
```

Releases (`develop` -> `main`) get one integration-scoped reviewer (the
feature PRs were already reviewed), use a regular merge (not squash), and
require sign-off from a maintainer other than the PR author. `develop` blocks
direct pushes, so all fixes from a review round go in ONE fix PR into
`develop`, never one PR per finding. Open the release PR only when it is
ready, and merge it promptly. See `docs/adr/` for the rationale behind the
branch strategy and the review requirement.

## GitHub Labels

Available labels for issues and PRs (check with `gh label list` before creating new ones):

**Priority:**
- `P0` - Blocker, must fix before release
- `P1` - Critical, fix as soon as possible
- `P2` - Important, fix when possible

**Type:**
- `bug` - Something isn't working
- `feature` - New feature or enhancement
- `enhancement` - New feature or request
- `documentation` - Improvements or additions to documentation
- `security` - Security vulnerability or hardening

**Category:**
- `testing` - Testing and quality assurance
- `operations` - Operations, monitoring, and observability
- `observability` - Logging, monitoring, and debugging
- `developer-experience` - Improves developer experience
- `widget` - Related to frontend widget
- `cost-management` - Cost tracking and optimization

**Status:**
- `good first issue` - Good for newcomers
- `help wanted` - Extra attention is needed
- `duplicate` - This issue or pull request already exists
- `invalid` - This doesn't seem right
- `question` - Further information is requested
- `wontfix` - This will not be worked on

**Adding new labels:**
1. Create the label: `gh label create "label-name" --description "Description" --color "hexcolor"`
2. Update this list in AGENTS.md

## Design Principles

- **Precision over features**: Researchers need accurate, citation-backed answers
- **Simple infrastructure**: Lab server deployment, no complex scaling
- **Extensible tools**: General tool system that communities can adapt for their needs
- **Domain expertise**: Deep knowledge of specific tools, not broad generalist

**Target:** Multiple small research communities (HED, BIDS, EEGLAB, etc.), each with specific tool needs. The platform provides robust infrastructure; communities customize tools and prompts.

## Quick Start

```bash
# Setup environment (uses uv for dependency management)
uv sync

# Development server
uv run uvicorn src.api.main:app --reload --port 38528

# Run tests
uv run pytest tests/ -v

# Linting
uv run ruff check .
uv run ruff format .

# CLI usage
uv run osa --help
```

## Project Structure

```
src/
├── api/                    # FastAPI backend
│   ├── main.py            # App entry point, health check
│   ├── config.py          # Settings (pydantic-settings)
│   └── security.py        # API key auth, BYOK
├── cli/                    # Typer CLI
│   ├── main.py            # CLI commands
│   ├── client.py          # HTTP client
│   └── config.py          # User config (~/.config/osa)
├── agents/                 # LangGraph agents
│   ├── state.py           # State definitions
│   └── base.py            # BaseAgent, SimpleAgent, ToolAgent
├── core/services/          # Business logic
│   └── llm.py             # LLM provider abstraction
└── tools/                  # Document retrieval tools
```

## Key Documentation

**When working on different parts of the system, start with these documents:**

### API Development
- **.context/api-structure.md** - **START HERE for API work**
  - Community-based routing (`/{community_id}/ask`, `/chat`, etc.)
  - Model selection logic and provider routing
  - Common implementation mistakes and how to avoid them
  - How to add new communities

### Security & Authorization
- **.context/api_key_authorization_design.md** - API key auth and CORS
- **.context/security-architecture.md** - Security patterns

### Community Development (Adding/Modifying Communities)
- **Full docs site**: https://docs.osc.earth/osa/registry/ (canonical reference)
  - [Adding a Community](https://docs.osc.earth/osa/registry/quick-start/) - Step-by-step guide
  - [Local Testing](https://docs.osc.earth/osa/registry/local-testing/) - Testing a new community end-to-end
  - [Schema Reference](https://docs.osc.earth/osa/registry/schema-reference/) - Full YAML config schema
  - [Extensions](https://docs.osc.earth/osa/registry/extensions/) - Python plugins and MCP servers
- **.context/yaml_registry.md** - YAML-based community config (internal notes)
- **.context/community_onboarding_review.md** - Onboarding gap analysis
- **.context/local-testing-guide.md** - Quick local testing reference
- **.context/community-admin-merge.md** - Community maintainer "LGTM/merge" comment command to merge community-scoped PRs into develop (setup + trust model)
- **Existing configs to reference**: `src/assistants/hed/config.yaml`, `src/assistants/eeglab/config.yaml`

### Tool System
- **.context/tool-system-guide.md** - How tools work and are registered

### Architecture & Planning
- **[Architecture](https://docs.osc.earth/osa/architecture/)** - High-level system diagrams
- **.context/plan.md** - Implementation roadmap and current tasks
- **.context/nemar-ai-ux-plan.md** - NEMAR AI experience epics (E1 to E8) and the delivery loop; design references in `.context/designs/nemar-ai-ux/`
- **.context/research.md** - Technical notes, target project resources
- **docs/adr/** - Architecture Decision Records for significant, hard-to-reverse decisions

### Development Standards
- **.rules/** - Code style, testing, conventions

## Development Guidelines

### Testing
- **NO MOCKS**: Real tests with real data only
- **Dynamic tests**: Query registries/configs, don't hardcode values (see `.rules/testing_guidelines.md`)
- **Coverage**: >70% minimum
- **LLM testing**: Use exemplar scenarios from real cases
- Run `uv run pytest --cov` before committing

### Code Style
- ruff for formatting/linting (pre-commit hooks)
- Type hints required
- Docstrings for public APIs

### Git
- **Follow the Development Workflow** (see top of file)
- Atomic commits, concise messages, no emojis
- Feature branches from `develop`, PRs target `develop`
- `main` is production only; merge `develop` -> `main` for releases
- **ALWAYS squash merge** into `develop` - keep develop history clean with single commit per feature
- Release PRs (`develop` -> `main`) use a regular merge, not squash - `main`'s branch ruleset only allows `merge`
- Use PR review toolkit before creating PRs; at most two review rounds (`.rules/code_review.md`), fixes as commits on the PR branch (release PRs: one fix PR into `develop`)
- **Every review finding gets an outcome** (fixed, rejected with a reason, or filed as an issue) before merging; never merge while a review is still running
- **Documentation-only changes**: see below

### Documentation-only changes

A change that touches only documentation (`CHANGELOG.md`, `README.md`, `docs/`, `.context/`, `.rules/`, `AGENTS.md`, and other Markdown outside the code directories `src/`, `frontend/`, `notebook/`, `workers/`, `dashboard/`, `deploy/`, `scripts/` and `tests/`) needs no CI marker on its branch.

- **Its pull request reports on its own.** The `changes` job in `tests.yml` sees that only documentation changed. `Lint` and `Test (3.12)` (and on `main`, `Test (3.11)`) still report, and pass after running only `tests/test_frontend/test_embed_snippet_hygiene.py` and `tests/test_frontend/test_privacy_page.py`, the two tests that read documentation; Frontend Tests and the Docker build do not run. It merges like any other pull request, with no admin merge.
- **Put `[skip-bump]` in the pull request title, not `[skip ci]`.** `auto-bump-dev.yml` then skips the version bump, and the squash commit does not carry the CI marker. GitHub reads that marker from a pull request's head commit, so a documentation merge that left it as the head of `develop` would make the next `develop` to `main` release pull request run no checks, and it could not backstop a code change that slipped in. The cost is one dev image build per documentation merge. The docs site is rebuilt from `main` by `notify-docs.yml`, which a release triggers.
- **Not on the branch's own commits.** GitHub reads the marker from a pull request's head commit, and a pull request whose head commit carries it runs no workflow at all, so `Lint` and `Test (3.12)` stay "expected" until an admin merges it (the rulesets exempt the Admin role).
- **Never** for a change that touches code, configuration, tests, workflows or anything under `src/` or `frontend/` (the widget deploys from there), and never for a release pull request. A release into `main` runs every check, so a change that skipped CI by mistake is caught there.

## Target Projects

- **HED**: Hierarchical Event Descriptors (annotation standard)
- **BIDS**: Brain Imaging Data Structure (data organization)
- **EEGLAB**: EEG analysis MATLAB toolbox

## Architecture

Simple, single-instance deployment:
- In-memory state (no PostgreSQL needed)
- Direct document fetching (no vector DB needed)
- LangFuse for observability (optional)
- Deployment patterns from HEDit when ready

## Backend Server Access

To access and test the backend server:

```bash
# SSH into the backend server (via jump host)
ssh -J hallu hedtools

# Backend repo location on server
cd ~/osa

# Deploy to dev
deploy/deploy.sh dev

# Check service status
docker ps
docker logs osa-dev

# Manual sync trigger
docker exec osa-dev python -m src.cli.main sync github --full
```

**API Endpoints:**
- Dev: https://api.osc.earth/osa-dev
- Prod: https://api.osc.earth/osa

**Frontend:**
- Dev: https://develop-demo.osc.earth
- Prod: https://demo.osc.earth

### Server configuration (Infisical)

The server `~/osa/.env` (shared by the `osa` and `osa-dev` containers) is generated: never edit it by hand.
Its source of truth is Infisical at `infisical.nemar.org`, project `osc`, `prod` `/osa/server`.
`deploy/sync-env.sh` renders it (mode 0600) with the host's machine identity
(`~/.config/infisical/hedtools-identity.env`) each time a deploy script is about to replace a container.
If Infisical is unreachable, the existing `.env` is kept and the failure is logged;
if there is no `.env` at all, the deploy scripts refuse to replace the running container.
A changed value takes effect on the next deploy;
to apply it immediately, run `deploy/auto-update.sh --force` (prod; `--force` does not override an active rollback lock, so use `deploy/deploy.sh` then) or `deploy/deploy.sh dev` (dev) on the server.
A rollback also re-renders the current Infisical values, so undo a bad value in Infisical rather than by rolling back the image.

### Inspecting Knowledge Databases

Knowledge databases (SQLite) live **inside the Docker containers**, not locally.
Do NOT look for `.db` files in the local repo; they won't be there.

```bash
# List databases in a container
ssh -o "RequestTTY=no" -J hallu hedtools \
  "docker exec osa find /app/data/knowledge -name '*.db'"

# Containers: osa (prod), osa-dev (dev)
# Database paths: /app/data/knowledge/{community_id}.db
#   e.g., /app/data/knowledge/eeglab.db, /app/data/knowledge/hed.db

# List tables (no sqlite3 binary; use python)
ssh -o "RequestTTY=no" -J hallu hedtools \
  "docker exec osa python3 -c 'import sqlite3; conn = sqlite3.connect(\"/app/data/knowledge/eeglab.db\"); print([r[0] for r in conn.execute(\"SELECT name FROM sqlite_master WHERE type=\\\"table\\\"\")]); conn.close()'"

# Query example: count docstrings
ssh -o "RequestTTY=no" -J hallu hedtools \
  "docker exec osa python3 -c 'import sqlite3; conn = sqlite3.connect(\"/app/data/knowledge/eeglab.db\"); print(conn.execute(\"SELECT COUNT(*) FROM docstrings\").fetchone()[0]); conn.close()'"

# Query example: search for a symbol
ssh -o "RequestTTY=no" -J hallu hedtools \
  "docker exec osa python3 -c 'import sqlite3; conn = sqlite3.connect(\"/app/data/knowledge/eeglab.db\"); [print(r) for r in conn.execute(\"SELECT symbol_name, file_path FROM docstrings WHERE symbol_name LIKE \\\"%erpimage%\\\"\").fetchall()]; conn.close()'"
```

**Important notes:**
- `sqlite3` CLI is not installed in containers; use `python3 -c` with the `sqlite3` module
- Use `ssh -o "RequestTTY=no"` to avoid interactive shell banners
- Dev and prod databases may differ; always check the right container

## References

- **API structure**: `.context/api-structure.md` (read first for API work)
- **Architecture**: [docs.osc.earth/osa/architecture](https://docs.osc.earth/osa/architecture/) (high-level diagrams)
- **Plan**: `.context/plan.md` (current roadmap)
- **Research notes**: `.context/research.md` (technical deep-dives)
- **HED tools analysis**: `.context/hed_tools_analysis.md`
- **Architecture Decision Records**: `docs/adr/` (why, not just what, for significant decisions)
- **HEDit** (deployment patterns): `/Users/yahya/Documents/git/annot-garden/hedit`
- **QP** (doc retrieval patterns): `/Users/yahya/Documents/git/HED/qp`

## HED Development Resources

All HED-related repositories: `/Users/yahya/Documents/git/HED/`

- **hed-python**: Python validator library
- **hed-web**: Flask REST API (hedtools.org)
- **hed-javascript**: Browser-based validator
- **hed-resources**: User documentation (markdown source)
- **hed-specification**: Technical specification (markdown source)
- **hed-schemas**: Schema definitions (JSON/XML)
- **hed-standard.github.io**: Website source (hedtags.org)
