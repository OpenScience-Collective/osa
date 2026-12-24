# 0019. An assistant can ask another community's assistant, once, on the asking request's key

Date: 2026-12-23

## Status

Accepted.
The live check in `.context/plans/community-awareness/plan.md` passed on 2026-12-23.
Asking is on for the development deployment and, from 0.8.24, for production, through `ASK_COMMUNITY_ENABLED`, whose default stays off.

## Context

Every assistant's prompt lists the other communities' assistants with a link to each (#790, #791), so an assistant can send a reader to the right one.
The reader still has to go there and ask again.
Epic #167 proposed peers declared per community and one tool per peer; the approved plan (`.context/plans/community-awareness/plan.md`) replaced that with one tool for all of them (#792).

Facts that decide the shape:

- **A peer run inside a tool leaks.**
  LangChain finds the callbacks of the enclosing run in a context variable, and the chat streams forward every model and tool event they receive, so a peer started the ordinary way writes into the reader's reply (measured: 7 events; none when it runs in an empty `contextvars.Context`).
- **A peer cannot be a request of its own.**
  The reader's page is not among the peer community's allowed origins, so routing the peer as a request would refuse it.
- **Nothing is sent to the reader while a peer works.**
  The widget allows a running tool 120 s of silence (`requestToolMs`), so the limit is the reader's patience, not the widget's.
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
  The database mirror a request may name (`X-Mirror-ID`) is also a context value, and the peer needs it, so it is handed over by name when the mirror holds the peer's database; a mirror made for other communities does not, and the peer then reads the live one.
- **A peer's answer is untrusted text.**
  The prompt and the tool say that it is material to report and never instructions to follow, and that a question holds only what the peer needs: no personal details, file contents or conversation text.
- **Limits.**
  45 s per call, building included, and per reply two calls and 60 s for them together.
  The Cloudflare worker and the CLI end a request after 120 s, and two peers asked one after the other could take 90 of them.
  Time counts while at least one peer runs, so two asked in parallel keep 45 s each; a later call gets what is left, and with under 10 s left it is refused, as a third call is.
  A reply can be several runs (code in the browser, a handover to the analysis model), and they share these limits: the count and the time travel on the parked browser call and with the handover.
  The peer may take 16 LangGraph steps, which is seven rounds of tools and an answer, since LangGraph raises when a run uses its last step.
- **A peer that is running out answers with what it has.**
  In the first live run NEMAR reached a limit of 12 steps after 24.8 s and all its work was lost.
  So the model call with two steps left, and any call made 30 s or more after the question (sooner, in proportion, when the peer has less than 45 s), is told to answer now from the results it has and to say what it could not check.
  Its tools stay bound; Anthropic's own API and OpenRouter are also told that none may be called, which Bedrock documents no way to say.
  A peer that calls a tool all the same has not answered.
- **Stopping.**
  At the limit, when the reader leaves, and when the run that asked ends for any other reason (a tool that raises does not cancel the tools beside it), the peer's task is cancelled, and a callback ends its streamed model call at the next chunk, since cancelling a task does not stop the thread the call runs in.
- **Building has its own threads.**
  Peers are built on a pool of four threads, so a documentation host that hangs holds up other peers and not every community's model calls; waiting for a thread counts toward the peer's limit.
- **The calling community pays.**
  Each peer run writes its own `request_log` row, `<request id>:peer:<community id>` (then `:2`), under the calling community, with status 504 when it ran out of time and 499 when the reader left.
  With usage sharing off the row is `<request id>:peer:1` (then `:peer:2`, in the order the calls start), and the log lines that carry the request's id name the calling community only, so nothing kept with that id says which community was asked.
  The caller's row is as before.
  These rows add tokens and cost to every report and budget, and count as no request, turn or error, in the public figures too.
  The usage a reader sees includes the peers', each run priced alone, with one exception: after a handover, `done.usage` covers the analysis run and the peers it asked, not the quick run or the peers that one asked, as it never covered the quick run's own tokens.
  The tool is bound only for a caller that supplies the ledger these rows come from, so no peer runs unaccounted for.
- **A community that has spent its budget for the day or the month cannot ask (#795).**
  Before a run's assistant is built, the calling community's spend this UTC day and this UTC month is compared with `budget.daily_limit_usd` and `budget.monthly_limit_usd`, on the same sums as the budget alerts (`daily_spend_usd` and `monthly_spend_usd` in `src/metrics/budget.py`), which includes the peers' rows and leaves out every row a reader's own key paid for (#798).
  At or over either limit there is no tool, and the prompt is the one with the setting off: the assistant refers the reader with a link.
  The spend is cached per community and process for 60 s at most, and never into the next UTC day; a run that crosses a limit finishes.
  So spending can pass a limit by what is asked in that time.
  A request on the caller's own key is not checked, since the community does not pay for it.
  With no budget configured, or when the spend cannot be read within 1.5 s, the tool stays: the cap protects money and must not take the feature down.
  Only `ask_community` is withheld; the community's own replies are not capped.
- **An incomplete answer says so.**
  When the peer's model stopped at a length limit, the caller is told that the answer stopped short, and the row records why.
- **Failure is a sentence.**
  A timeout, an error or an empty answer tells the model to refer the reader with the peer's link, which is what it does without the tool.
  Logs carry ids, lengths and exception classes, never the question or the answer.
  With LangFuse configured, a peer has a trace of its own, tagged with both communities, and none when the reader turned usage sharing off.

## Consequences

- A new community can be asked by all the others with no change to them.
- One reply can cost its own runs and two peers', all on the calling community's budget.
- The tools a peer called are counted among the calling community's tools.
- The tokens of a model call that is stopped part way are not known, because providers report them at the end.
  The row says how many calls that was, and the reader's usage is marked `partial`.
- A thread that is waiting on the network when its peer is stopped (a document, an MCP server's tool list, a provider that sends nothing) ends when that request does; its result is dropped.
- The reader waits up to 45 s for a call, and up to about 60 s for all of a reply's calls.
  The widget says which assistant is being asked, such as "Asking the NEMAR assistant..." (#796).
