"""``ask_community``: one assistant asks another community's assistant a question.

The tool runs the named assistant (the peer) once and returns its answer with its sources.
This module holds what keeps that safe whoever runs the peer: which ids may be asked, how
many calls one run gets, the time limit, the isolation, and the shape of the result. Running
a peer needs the request's credential, so the API layer passes in the function that does it
(``RunPeer``) and nothing here imports from ``src.api``. See
``docs/adr/0019-an-assistant-can-ask-another.md``.

**Isolation.** LangChain finds the callbacks of the run it is called from in a context
variable, so a peer started inside a tool the ordinary way sends its text and tool events
into the caller's stream, and the reader sees them. The peer runs in a task of its own with
an empty ``contextvars.Context``. A context value the peer does need has to be handed to it
by name (the API layer does that for the active database mirror).

**Stopping.** A peer ends with the call that asked for it: at the time limit, and when the
caller is cancelled because its reader left. Cancelling a task does not stop a thread, and
the agent's model calls run in one, so ``PeerAsk.callbacks`` also ends a streamed model call
at its next chunk. A thread that is waiting on the network (fetching a document, listing an
MCP server's tools) returns when that request does, and its result is dropped.
"""

import asyncio
import contextvars
import logging
import threading
import time
import traceback
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.tools import BaseTool, StructuredTool

from src.tools.citations import build_search_result

logger = logging.getLogger(__name__)

ASK_COMMUNITY_TOOL_NAME = "ask_community"

#: How long one call may take, building the peer included. The widget gives up after 60 s
#: without data, and nothing is sent to the reader while a peer works.
PEER_TIMEOUT_S = 45.0

#: How many peers one run of the caller may ask.
MAX_PEER_CALLS = 2

#: The longest question, in characters.
MAX_QUESTION_CHARS = 2000

#: The peer's LangGraph step limit. A round of tools is two steps (the model, then the
#: tools) and the answer is one, so five rounds and an answer are 11 steps; LangGraph raises
#: when a run uses its last step, hence 12. That is six model calls, about as many as fit in
#: ``PEER_TIMEOUT_S``. It bounds what a peer that keeps calling fast tools can spend, which
#: the time limit alone would let run for all 45 s.
PEER_RECURSION_LIMIT = 12

#: How long a cancelled peer gets to finish (it writes its metrics row on the way out).
_CANCEL_GRACE_S = 2.0

#: The peers' tasks. The event loop keeps only weak references to tasks, and a caller that
#: is cancelled twice stops waiting for its peer before the peer has ended.
_running: set[asyncio.Task[Any]] = set()


@dataclass(frozen=True)
class Peer:
    """An assistant that may be asked."""

    id: str
    name: str
    link: str | None

    @property
    def label(self) -> str:
        """What to call it in a sentence. One community's name already ends in Assistant."""
        return self.name if self.name.lower().endswith("assistant") else f"{self.name} assistant"


@dataclass(frozen=True)
class PeerSource:
    """A source the peer cited: its own URL and title, and the passage it cited."""

    source: str
    title: str
    text: str


@dataclass(frozen=True)
class PeerAnswer:
    """What a peer answered: its text, without its own citation markers, and its sources."""

    text: str
    sources: Sequence[PeerSource] = ()


class PeerStopped(Exception):
    """Raised inside a model call whose peer has been given up on, to end the call."""


class PeerTimedOut(Exception):
    """The peer was still running at the time limit. Not ``TimeoutError``, which a peer's
    own tools can raise."""


class _StopWhenGivenUp(BaseCallbackHandler):
    """Ends the peer's model call, at its start or next chunk, once nobody waits for it."""

    raise_error = True

    def __init__(self, given_up: threading.Event) -> None:
        self._given_up = given_up

    def _check(self) -> None:
        if self._given_up.is_set():
            raise PeerStopped

    def on_chat_model_start(self, *_args: Any, **_kwargs: Any) -> None:
        self._check()

    def on_llm_new_token(self, *_args: Any, **_kwargs: Any) -> None:
        self._check()


@dataclass
class PeerAsk:
    """One question to one peer, as the function that runs the peer receives it.

    Attributes:
        community_id: The peer's id, already checked.
        question: The question, already checked.
        timed_out: Set before the run is cancelled for taking too long, so that the run can
            tell that from a caller that went away.
    """

    community_id: str
    question: str
    timed_out: bool = False
    _given_up: threading.Event = field(default_factory=threading.Event, repr=False)

    @property
    def callbacks(self) -> list[BaseCallbackHandler]:
        """Callbacks the peer's graph must run with, so its model calls can be stopped."""
        return [_StopWhenGivenUp(self._given_up)]


#: Builds and runs a peer once. Called in the peer's own task and empty context; raises for
#: a failure, and is cancelled when its time is up or its caller has gone.
RunPeer = Callable[[PeerAsk], Awaitable[PeerAnswer]]


def _ended(task: asyncio.Task[Any]) -> None:
    """Forget a finished peer, and read its exception so asyncio does not log it (its
    message may quote the question)."""
    _running.discard(task)
    if not task.cancelled():
        task.exception()


async def _run_isolated(run_peer: RunPeer, ask: PeerAsk, timeout_s: float) -> PeerAnswer:
    """Run the peer in its own task and empty context, for at most ``timeout_s`` seconds.

    Raises:
        PeerTimedOut: The peer was still running at the limit, and has been cancelled.
        Exception: Whatever the peer raised.
    """
    task: asyncio.Task[PeerAnswer] = asyncio.create_task(
        run_peer(ask),  # type: ignore[arg-type]
        name=f"peer:{ask.community_id}",
        context=contextvars.Context(),
    )
    _running.add(task)
    task.add_done_callback(_ended)
    try:
        await asyncio.wait({task}, timeout=timeout_s)
        if not task.done():
            ask.timed_out = True
    finally:
        # Reached with the task still running at the limit, and when this call is cancelled.
        if not task.done():
            task.cancel()
            ask._given_up.set()
            await asyncio.wait({task}, timeout=_CANCEL_GRACE_S)
    if ask.timed_out:
        raise PeerTimedOut
    if task.cancelled():
        raise RuntimeError("the peer's task was cancelled from inside")
    return task.result()


def _as_blocks(peer: Peer, answer: PeerAnswer) -> list[dict[str, Any]]:
    """The answer as a citable block of the peer's page, then one block per source."""
    return [
        build_search_result(source=peer.link or peer.id, title=peer.label, text=answer.text),
        *(
            build_search_result(
                source=source.source,
                title=source.title or source.source,
                text=source.text or source.title or source.source,
            )
            for source in answer.sources
        ),
    ]


def _as_text(peer: Peer, answer: PeerAnswer) -> str:
    """The same for a caller whose tools return strings."""
    heading = f"# {peer.label}" + (f"\n\nSource: {peer.link}" if peer.link else "")
    parts = [heading, answer.text]
    if answer.sources:
        listed = "\n".join(f"- {s.title or s.source}: {s.source}" for s in answer.sources)
        parts.append(f"Sources it cited:\n{listed}")
    return "\n\n".join(parts)


def _refer_instead(peer: Peer, why: str) -> str:
    where = f" and give its link, {peer.link}" if peer.link else ""
    return (
        f"{why} Do not answer that part from memory: tell the reader to ask the "
        f"{peer.label}{where}."
    )


def create_ask_community_tool(
    *,
    caller_id: str,
    available: Callable[[], Sequence[Peer]],
    run_peer: RunPeer,
    citations: bool,
    timeout_s: float | None = None,
) -> BaseTool:
    """The ``ask_community`` tool for one run of one assistant.

    The two calls are counted in the tool, so a tool must not be shared between runs. The
    count is taken before the first ``await``, which is what makes it hold for calls the
    model makes in parallel: they all run on one event loop. The tool is async only for the
    same reason.

    Args:
        caller_id: The community asking, for the log.
        available: The assistants that may be asked, read on every call. It must leave the
            caller out.
        run_peer: Builds and runs a peer (see ``RunPeer``).
        citations: Return citable ``search_result`` blocks instead of a string, like every
            other tool of the assistant.
        timeout_s: The time limit of one call, or None for ``PEER_TIMEOUT_S``.
    """
    limit = PEER_TIMEOUT_S if timeout_s is None else timeout_s
    calls = 0

    async def ask_community(community_id: str, question: str) -> str | list[dict[str, Any]]:
        """Ask another OSA community's assistant one question, and get its answer and sources.

        Use it for the part of a question that an assistant in your "Other OSA assistants"
        list covers better than you do.

        Args:
            community_id: The id of the assistant to ask, from that list.
            question: A complete question that stands on its own, 1 to 2,000 characters. The
                other assistant sees only this text and nothing of this conversation.
        """
        nonlocal calls
        peers = {peer.id: peer for peer in available()}
        peer = peers.get(community_id.strip())
        if peer is None:
            return (
                "No other assistant has that id. The ids you can ask are: "
                f"{', '.join(peers) or 'none'}."
            )
        question = question.strip()
        if not 1 <= len(question) <= MAX_QUESTION_CHARS:
            return (
                f"The question must be 1 to {MAX_QUESTION_CHARS} characters long; this one "
                f"has {len(question)}. Nothing was asked."
            )
        if calls >= MAX_PEER_CALLS:
            return _refer_instead(
                peer,
                f"This reply has already asked other assistants {MAX_PEER_CALLS} times, the "
                "most it may, so this question was not asked.",
            )
        calls += 1

        started = time.monotonic()
        outcome = "cancelled"
        answer = PeerAnswer("")
        try:
            answer = await _run_isolated(run_peer, PeerAsk(peer.id, question), limit)
            outcome = "answered" if answer.text.strip() else "empty"
        except PeerTimedOut:
            outcome = "timed out"
        except Exception as error:
            # The class and the frames, never the message: it may quote the question.
            outcome = f"failed ({type(error).__name__})"
            logger.error(
                "The %s assistant failed when %s asked it: %s\n%s",
                peer.id,
                caller_id,
                type(error).__name__,
                "".join(traceback.format_tb(error.__traceback__)),
                extra={"community_id": caller_id, "peer_id": peer.id},
            )
        finally:
            logger.info(
                "%s asked %s: %s after %.1fs (question %d characters, answer %d, %d sources)",
                caller_id,
                peer.id,
                outcome,
                time.monotonic() - started,
                len(question),
                len(answer.text),
                len(answer.sources),
                extra={"community_id": caller_id, "peer_id": peer.id},
            )
        if outcome != "answered":
            return _refer_instead(peer, f"The {peer.label} could not answer this time.")
        return _as_blocks(peer, answer) if citations else _as_text(peer, answer)

    return StructuredTool.from_function(
        coroutine=ask_community, name=ASK_COMMUNITY_TOOL_NAME, parse_docstring=True
    )
