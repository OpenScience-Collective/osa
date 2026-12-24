# Plan: assistants that know about each other (epic #167)

Status: approved 2026-12-23.

## Context

Each assistant is isolated: no prompt names another OSA assistant.
Ask the EEGLAB assistant for datasets and it has no dataset tool and no idea that the NEMAR assistant has one.
Nine of the ten prompts tell the model to always attempt an answer, so the likely result is an answer from memory.
The NWB (Neurodata Without Borders) prompt does the opposite and tells the model to decline.

Epic #167 (February 2026) proposed peers declared per community and one tool per peer.
The platform has ten communities now, so this plan replaces both with something smaller:
one generated line per community, and one tool.

### Facts checked on 2026-12-23

| Fact | How it was checked |
| --- | --- |
| All ten configs carry `{additional_instructions}`, so one generated section reaches every prompt | counted in each `config.yaml` |
| Ten names and descriptions total 1,044 characters, roughly 260 tokens | registry printout |
| The section A1 adds measures 2,438 to 2,494 characters | measured on all ten prompts |
| A peer agent run plainly inside a tool leaks its model events into the caller's stream (7 events); run in an empty context it leaks none | LangGraph script with a fake model |
| The chat stream forwards every model event it receives to the reader | `_stream_chat_response`, `src/api/routers/community.py` |
| NEMAR's server lists 6 tools in 1.4 s and answers a search in about 1.5 s | live calls to production |
| The widget gives up after 60 s without data, or 120 s while a tool runs (`requestToolMs`) | `frontend/osa-chat-widget.js`, #593 |

## What already exists to reuse

- `registry.list_available()` and `registry.create_assistant()` (`src/assistants/registry.py`).
- `_build_system_prompt` and its `combined_additional_instructions` (`src/assistants/community.py`).
- `LinksConfig.demo` and `homepage` for the link to give a reader; all ten have a `demo` since A1 added NWB's and OpenNeuroPET's.
- `build_search_result` (`src/tools/citations.py`) and `_build_answer_with_citations`, so a peer's sources stay citable.
- `_log_streaming_metrics(request_id_suffix=...)`, which already logs a second row for a handover (`:quick`).
- `classifyToolActivity` in the widget for the status line.

## Approach

**Awareness (phase 1).**
Each community gets one line, written by its maintainers in a new optional `referral` field (at most 200 characters), falling back to `description`.
The platform builds an "Other OSA assistants" section from the registry and adds it to every prompt, leaving out the assistant itself.
Adding a community updates every other assistant with no further edits.
The section says: for a question another assistant covers better, answer the part you own, then name that assistant and link to it; never invent datasets.

**Asking (phase 2).**
One tool, `ask_community(community_id, question)`, runs the named assistant once and returns its answer and sources.

- Depth 1: the peer is built without `ask_community` and without browser tools.
- At most 2 peer calls per reply, 45 s each, for the reader's patience; the widget waits 120 s for a running tool.
- The peer runs in an empty context, so none of its text reaches the reader directly.
- The peer uses the caller's credential and model, and the calling community pays.
  Routing the peer as its own request would fail, because the reader's page is not among the peer's allowed origins.
- The peer sees only the question the model writes, never the conversation.
- A failure or timeout returns a plain sentence, and the assistant falls back to the phase 1 link.

**Why not give every assistant NEMAR's search tool directly?**
It would be faster for datasets, but it solves only datasets, adds about 6,900 characters of tool definition to every request, and leaves nine other gaps.

## Phases

| ID | Goal | Files | Depends | Tier |
| --- | --- | --- | --- | --- |
| A1 | `referral` field and generated prompt section; NWB's decline rule excepts referrals | `src/core/config/community.py`, `src/assistants/community.py`, `src/assistants/*/config.yaml`, tests, docs | none | implementation, medium |
| A2 | `ask_community` tool with limits, isolation, sources and its own metrics row | new `src/tools/peers.py`, `src/assistants/community.py`, `src/api/routers/community.py`, tests, architecture decision record | A1 | hard implementation, high |
| A3 | Widget says "Asking the NEMAR assistant" while a peer works | `frontend/osa-chat-widget.js`, tests | A2 | implementation, medium |
| A4 | Live check against the gate below, on the develop deployment | `tests/live/` | A2 | lead |

A1 is useful alone and can ship in a release before A2.

## Decision gate (set before any result)

Twenty fixed questions: 8 dataset questions asked outside NEMAR, 6 questions belonging to another community, 6 the assistant owns.

- A1 ships if at least 12 of the 14 outside questions name the right assistant with a working link, and at least 5 of the 6 own questions carry no referral.
- A2 ships enabled if at least 12 of 14 call the right peer, no own question calls one, every dataset identifier in an answer exists in NEMAR, no peer text leaks into the stream, and 95% of peer calls finish within 45 s.
  Reading of the time criterion, decided on 2026-12-23 after the first run and before the second:
  at least 95% of the peer calls are answered within 45 s, and a call that fails for any reason counts against it.
  By this reading the first run was 12 of 13, a miss: NEMAR, asked by HED, reached its step limit at 24.8 s.
- If A2 misses, it stays off by configuration, A1 stays live, and the result is recorded on #167.

## Deferred

- A community-free `/ask` that picks the assistant (phase 3 of #167).
- Passing the conversation to the peer.
- Tool-call logging (#142), except the peer rows A2 needs.

## Open judgment calls

1. All communities are visible to all others; #167 wanted an explicit list per community.
2. The calling community pays for the peer's tokens. Budgets are 5 USD a day per community.
3. One tool with a community argument, not one tool per peer.
4. The peer gets the question only.
5. Referral lines are drafted here; maintainers can edit theirs later.

## Agent budget

At most 16 agents in total: 3 implementers, up to 3 reviewers per pull request in round one, 1 per pull request in round two, and 1 advisor.

## Verification

Per pull request: `uv run ruff check .`, `uv run ruff format --check .`, `uv run pytest tests/`, the frontend tests for A3, and green continuous integration on the final head.
A2 adds a test that streams a real graph with a peer call and fails if any peer text appears in the caller's events.

## Merge authority

Default: step pull requests merge into `develop` after their own review and green checks.
The owner is asked once, before the release into `main`.
