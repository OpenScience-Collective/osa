# 0019. An assistant can ask another community's assistant, once, on the asking request's key

Date: 2026-12-23

## Status

Accepted.
Off by default (`ASK_COMMUNITY_ENABLED`) until the live check in `.context/plans/community-awareness/plan.md` passes.

## Context

Every assistant's prompt lists the other communities' assistants with a link to each (#790, #791), so an assistant can send a reader to the right one.
The reader still has to go there and ask again.
Epic #167 proposed peers declared per community and one tool per peer; the approved plan (`.context/plans/community-awareness/plan.md`) replaced that with one tool for all of them (#792).

Facts that decide the shape:

- **A peer run inside a tool leaks.**
  LangChain finds the callbacks of the enclosing run in a context variable, and the chat streams forward every model and tool event they receive, so a peer started the ordinary way writes into the reader's reply (measured: 7 events; none when it runs in an empty `contextvars.Context`).
- **A peer cannot be a request of its own.**
  The reader's page is not among the peer community's allowed origins, so routing the peer as a request would refuse it.
- **The widget gives up after 60 s without data**, and nothing is sent while a peer works.
- **Building an assistant can block**, on documents and on up to 25 s of Model Context Protocol (MCP) discovery with a cold cache.

## Decision

One tool, `ask_community(community_id, question)`, builds the named assistant, runs it once and returns its answer with its sources.
`src/tools/peers.py` holds the limits, the isolation and the formatting, and imports nothing from `src/api`; the API layer passes in the function that runs a peer, because only it holds the request's credential.

- **Authorization is not decided twice.**
  The peer runs on the route already resolved for the asking request: the same credential, model and user id.
  No endpoint accepts anyone it did not accept before.
  The peer keeps its own prompt, tools, documents and reasoning level.
- **Depth 1.**
  The peer has no `ask_community`, no browser tools, no model tier and no page context, and it sees the question only, never the conversation.
- **Isolation.**
  The peer is built and run in a task of its own with an empty context, and its run names its own callbacks; each of the two alone keeps its events out of the reader's stream.
  The database mirror a request may name (`X-Mirror-ID`) is also a context value, and the peer needs it, so it is handed over by name.
- **Limits.**
  45 s per call, building included, and two calls per run of the caller.
  The peer may take 12 LangGraph steps: five rounds of tools and an answer are 11, and LangGraph raises when a run uses its last step.
  Those are six model calls, about as many as fit in 45 s.
- **Stopping.**
  At the limit, or when the reader leaves, the peer's task is cancelled, and a callback ends its streamed model call at the next chunk, since cancelling a task does not stop the thread the call runs in.
- **The calling community pays.**
  Each peer run writes its own `request_log` row, `<request id>:peer:<community id>` (then `:2`), under the calling community, with status 504 when it ran out of time and 499 when the reader left.
  The caller's row is as before.
  The usage a reader sees includes the peers', each run priced alone.
  The tool is bound only for a caller that supplies the ledger these rows come from, so no peer runs unaccounted for.
- **Failure is a sentence.**
  A timeout, an error or an empty answer tells the model to refer the reader with the peer's link, which is what it does without the tool.
  Logs carry ids, lengths and exception classes, never the question or the answer.
  With LangFuse configured, a peer has a trace of its own, tagged with both communities, and none when the reader turned usage sharing off.

## Consequences

- A new community can be asked by all the others with no change to them.
- One reply can cost up to three assistants' runs, all on the calling community's budget.
- Rows per community count runs, not readers' requests: a peer run adds to `total_requests` and to the community's tool counts, as a handover's `:quick` row already does, and one that failed or ran out of time adds to its error rate.
- The tokens of a model call that is stopped part way are not known, because providers report them at the end.
  The row says how many calls that was, and the reader's usage is marked `partial`.
- A thread that is waiting on the network when its peer is stopped (a document, an MCP server's tool list, a provider that sends nothing) ends when that request does; its result is dropped.
- The reader waits up to 45 s for each call, two at most.
  The widget says "Working..." until it has a better label (phase A3 of the plan).
- A reply that runs code in the browser is several runs, each with its own two calls.
