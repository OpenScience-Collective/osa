# YAML Community Registry

This document describes the declarative YAML-based registry system for configuring research community assistants.

## Overview

Communities can be configured in `registries/communities.yaml` without writing Python code. The YAML config provides:

- Community metadata (id, name, description)
- Documentation sources to index
- GitHub repositories for issue/PR sync
- Paper/citation search queries
- Extension points for specialized tools

## Quick Start

Add a new community to `registries/communities.yaml`:

```yaml
communities:
  - id: my-community
    name: My Community
    description: Description of the community
    status: available  # or 'beta', 'coming_soon'

    documentation:
      - url: https://docs.example.com/
        type: sphinx  # or 'mkdocs', 'html'

    github:
      repos:
        - org/repo-name

    citations:
      queries:
        - "search query for papers"
```

## Configuration Schema

### Community Config

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| id | string | Yes | Unique identifier (kebab-case) |
| name | string | Yes | Display name |
| description | string | Yes | Short description |
| referral | string | No | One line, 1 to 200 characters: what a reader can get from this assistant. Every other assistant's system prompt lists it under "Other OSA assistants" with a link (`links.demo`, else `links.homepage`), so it knows when to send a reader here. No markdown link in the text. Unset means `description`, cut to 200 characters. The section travels through `{additional_instructions}`, so a custom `system_prompt` must contain that placeholder |
| status | string | No | 'available', 'beta', or 'coming_soon' (default: 'available') |
| default_model | string | No | Model the community runs when a request names none: a model class (`haiku`, `sonnet`, `luna`; see `MODEL_CLASSES` in `src/core/services/anthropic_models.py`) or an offered model id. A class means the model it is today, so a generation change is made once, there |
| quick_model, analysis_model | string | No | Route turns between two models: the quick model answers most turns, and a turn that asks to run code, plot or analyze is handed to the analysis model in a new session. Both or neither; each a model class or offered model id; `extensions.client_tools` must configure `execute_code`. Applies only to a streamed request that declares `execute_code` and names no `model`. See `src/agents/model_routing.py` and `docs/community-widget.md`, "Quick answers and analysis" |
| plan_first_instructions | string | No | Plan-first wording appended to the analysis model's prompt only when the request declares `propose_plan`: the model inspects the data, then calls `propose_plan` and waits for the reader's decision before running code. Valid only with both routing models set (`quick_model` and `analysis_model`), and not blank. See `src/agents/plan_first.py` and `docs/community-widget.md` |
| procedures | list | No | Known analysis procedures, each `{id, title, when, file}`: `id` a unique slug, `title` and `when` one line each, `file` a Markdown path relative to the community's folder (`procedures/x.md`, read once at load, at most 32,000 characters, at most 20 procedures). The prompt lists them and the model fetches one with `get_procedure` before it proposes a plan; offered only on a turn that can run code (`execute_code` bound). See `docs/community-widget.md` (Known procedures) |
| reasoning_effort | string | No | `none`, `low`, `medium`, `high`, `xhigh` or `max`: how hard every model this community runs reasons, on every provider. Each model clamps it to the levels it accepts (the Claude models, Sonnet 5.5 and Haiku 5.5, never above `high`, and `none` is no up-front thinking at the lowest effort; Qwen3 Next ignores it). Unset means `high` for every model. See ADR 0015 |
| documentation | list | No | Documentation sources |
| github | object | No | GitHub configuration |
| citations | object | No | Paper search configuration |
| discourse | list | No | Forum search configuration (Phase 2) |
| extensions | object | No | Extension points |

### Documentation Source

```yaml
documentation:
  - url: https://docs.example.com/
    type: sphinx  # sphinx, mkdocs, or html
    source_repo: org/repo  # GitHub repo for raw markdown
    description: Optional description
```

### GitHub Config

```yaml
github:
  repos:
    - org/repo1
    - org/repo2
```

### Citation Config

```yaml
citations:
  queries:
    - "search query 1"
    - "search query 2"
  dois:
    - "10.1234/example"  # Core papers to track citations
```

### Discourse Config

```yaml
discourse:
  - url: https://neurostars.org      # base URL; a forum under a path works too
    tags: [bids]                     # optional: only topics with one of these tags
    categories:                      # optional: only topics in these categories
      - slug: software-support
        id: 234
```

With neither filter the whole forum is synced from `/latest.json`; use a filter for a
shared forum. Tags and categories together sync the tagged topics within the categories.
A category's slug and id are in the forum's `/site.json`. Each topic is stored with its
first post and its best answer: the accepted answer, else the most-liked reply by someone
other than the asker, else the first substantive reply from forum staff (for forums without
the "solved" plugin), else the asker's own liked reply.
Add `sync.discourse` with a cron to schedule it; the first sync of a large forum takes
hours (one topic per second), so it is not part of the startup seed.

### Extensions (Phase 2)

```yaml
extensions:
  python_plugins:
    - module: src.path.to.module
      tools:  # Optional: specific tools to import
        - tool_name_1
        - tool_name_2

  mcp_servers:  # Future
    - name: server-name
      command: ["uvx", "server-package"]
```

## How It Works

1. **Startup**: `discover_assistants()` loads `registries/communities.yaml`
2. **Registration**: Each community becomes an `AssistantInfo` in the registry
3. **Merging**: If Python code also registers the same ID, configs merge:
   - Python factory function is used for assistant creation
   - YAML provides sync_config (repos, queries, DOIs)
   - YAML community_config is stored for reference

## Accessing Config in Code

```python
from src.assistants import registry

# Get community config
config = registry.get_community_config("hed")
if config:
    print(config.github.repos)
    print(config.citations.queries)

# Get sync config (for CLI sync commands)
info = registry.get("hed")
repos = info.sync_config.get("github_repos", [])
```

## File Locations

- Registry config: `registries/communities.yaml`
- Pydantic models: `src/core/config/community.py`
- Registry loader: `src/assistants/registry.py`
- Discovery: `src/assistants/__init__.py`

## Implementation Status

- [x] Phase 1: YAML schema and registry loader
- [ ] Phase 2: Generic CommunityAssistant class
- [ ] Phase 3: CLI sync integration
- [ ] Phase 4: API router generalization
- [ ] Phase 5: Frontend widget modularization

See issue #42 for full implementation plan.
