"""One assistant asks another through the API: what the reader sees, what the peer is, and
what each run costs.

Everything is real but the ends: the shipped communities from the registry, the router and
its `create_community_assistant`, both graphs, the peer's own tools and the metrics
middleware on a temporary database. The chat model is scripted at the provider factory, and
the documents the peers preload come from an HTTP fixture. EEGLAB asks; HED and BIDS answer.
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import threading
import time
from collections.abc import Callable
from types import SimpleNamespace

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessageChunk, HumanMessage, SystemMessage, ToolMessage

from src.api.config import get_settings
from src.api.routers import community as community_module
from src.api.routers.community import (
    ChatSession,
    PeerLedger,
    _get_session_store,
    _stream_ask_response,
    create_community_assistant,
    create_community_router,
)
from src.api.security import resolve_byok
from src.assistants import discover_assistants, registry
from src.assistants.community import referral_link
from src.core.config.community import ExtensionsConfig, McpServer
from src.core.services.anthropic_models import HAIKU
from src.knowledge.db import active_mirror_context, get_active_mirror
from src.metrics.cost import estimate_cost
from src.metrics.db import init_metrics_db, metrics_connection
from src.metrics.middleware import MetricsMiddleware
from src.tools import fetcher as fetcher_module
from src.tools import peers as peers_module
from src.tools.fetcher import DocumentFetcher
from src.tools.mcp_client import clear_tool_cache
from src.tools.peers import ASK_COMMUNITY_TOOL_NAME, PEER_RECURSION_LIMIT
from tests.helpers.chat_models import StreamingScriptedChatModel
from tests.helpers.provider_replies import PROVIDERS, collect, real_request, scripted_reply
from tests.helpers.tool_call_streaming import _anthropic_call
from tests.test_tools.test_mcp_client import mcp_url  # noqa: F401

CALLER = "eeglab"
PEER = "hed"
OTHER_PEER = "bids"
KEY = "sk-ant-the-callers-own-key"
HEADERS = {"X-Anthropic-API-Key": KEY, "X-User-ID": "reader-7"}
PROVIDER = next(p for p in PROVIDERS if p.name == "anthropic")
END = PROVIDER.end(PROVIDER.finished, True, False)

READER_QUESTION = "How do I tag my stimulus events?"
PEER_QUESTION = "Which HED tag marks the presentation of a stimulus?"
#: In everything the peer's model writes, and nowhere else.
PEER_WORD = "peeronlyword"
CALLER_ANSWER = "The HED assistant names the tag for you."
SOURCE_URL = "https://www.hedtags.org/hed-resources/HedAnnotationQuickstart.html"

# Read once, at collection, as test_other_assistants_section.py does.
registry._assistants.clear()
discover_assistants()
SHIPPED = dict(registry._assistants)
COMMUNITY_IDS = [info.id for info in registry.list_available()]


def _calls(*asked: tuple[str, str]) -> list[AIMessageChunk]:
    """One model run that asks peers, all in one message."""
    chunks = []
    for i, (community_id, question) in enumerate(asked):
        args = {"community_id": community_id, "question": question}
        chunks += _anthropic_call(ASK_COMMUNITY_TOOL_NAME, f"toolu_ask{i}", args, index=i + 1)
    return [*chunks, *END]


ASK_PEER = _calls((PEER, PEER_QUESTION))
SAY_CALLER = scripted_reply(PROVIDER, CALLER_ANSWER)

#: The peer thinks, calls a tool of its own, then answers and cites a source.
PEER_SCRIPT = [
    [
        AIMessageChunk(
            content=[{"type": "thinking", "thinking": f"{PEER_WORD} thoughts", "index": 0}]
        ),
        *_anthropic_call("search_hed_discussions", "toolu_peer", {"query": f"{PEER_WORD} query"}),
        *END,
    ],
    [
        AIMessageChunk(
            content=[{"type": "text", "text": f"Sensory-event, says {PEER_WORD}.", "index": 0}]
        ),
        AIMessageChunk(
            content=[
                {
                    "type": "text",
                    "text": "",
                    "index": 0,
                    "citations": [
                        {
                            "type": "search_result_location",
                            "source": SOURCE_URL,
                            "title": "HED quickstart",
                            "cited_text": "Use Sensory-event.",
                        }
                    ],
                }
            ]
        ),
        *END,
    ],
]
PEER_ANSWER = f"Sensory-event, says {PEER_WORD}."


def _register_nemar_offline() -> None:
    """NEMAR without its MCP server, which building it would ask over the network."""
    nemar = SHIPPED["nemar"].community_config.model_copy(deep=True)
    nemar.extensions.mcp_servers = []
    registry.register_from_config(nemar)


class Rig:
    """The models of one test, in the order the requests build them: the caller, then peers."""

    def __init__(self) -> None:
        self.caller_script: list = [ASK_PEER, SAY_CALLER]
        self.make_peer: Callable[[], StreamingScriptedChatModel] = lambda: (
            StreamingScriptedChatModel(chunk_script=PEER_SCRIPT)
        )
        self.models: list[StreamingScriptedChatModel] = []
        self.built_with: list[dict] = []
        self._lock = threading.Lock()

    def build(self, **kwargs):
        with self._lock:
            model = (
                self.make_peer()
                if self.models
                else StreamingScriptedChatModel(chunk_script=self.caller_script)
            )
            self.models.append(model)
            self.built_with.append(kwargs)
            return model

    @property
    def caller(self) -> StreamingScriptedChatModel:
        return self.models[0]

    @property
    def peers(self) -> list[StreamingScriptedChatModel]:
        return self.models[1:]

    @property
    def tool_replies(self) -> list[ToolMessage]:
        """What the caller's model was told by its tools."""
        return [m for m in self.caller.seen_message_lists[-1] if isinstance(m, ToolMessage)]


@pytest.fixture(autouse=True)
def shipped_registry():
    registry._assistants.clear()
    registry._assistants.update(SHIPPED)
    for community_id in COMMUNITY_IDS:
        _get_session_store(community_id).clear()
    yield
    registry._assistants.clear()
    registry._assistants.update(SHIPPED)


@pytest.fixture(scope="module")
def fetcher() -> DocumentFetcher:
    """This module's own, so that its pages do not stay in the cache other tests read."""
    return DocumentFetcher()


@pytest.fixture(autouse=True)
def documents(monkeypatch, fetcher):
    """Every document is one short page."""
    monkeypatch.setattr(fetcher_module, "_default_fetcher", fetcher)
    with respx.mock(assert_all_called=False) as router:
        router.route(host="127.0.0.1").pass_through()
        router.route().mock(return_value=httpx.Response(200, text="# A preloaded page"))
        yield router


@pytest.fixture
def enabled(monkeypatch, tmp_path):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("REQUIRE_API_AUTH", "false")
    monkeypatch.setenv("ASK_COMMUNITY_ENABLED", "true")
    get_settings.cache_clear()
    init_metrics_db()
    yield
    monkeypatch.undo()
    get_settings.cache_clear()


@pytest.fixture
def rig(monkeypatch, enabled) -> Rig:  # noqa: ARG001
    rig = Rig()
    monkeypatch.setattr(community_module, "create_anthropic_llm", rig.build)
    return rig


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    app.add_middleware(MetricsMiddleware)
    app.include_router(create_community_router(CALLER))
    return TestClient(app)


def _post(client: TestClient, route: str, *, stream: bool, **body) -> httpx.Response:
    field = "question" if route == "ask" else "message"
    response = client.post(
        f"/{CALLER}/{route}",
        headers=HEADERS,
        json={field: READER_QUESTION, "stream": stream, **body},
    )
    assert response.status_code == 200, response.text
    return response


def _events(response: httpx.Response) -> list[dict]:
    lines = [line for line in response.text.splitlines() if line.startswith("data: ")]
    return [json.loads(line[len("data: ") :]) for line in lines]


def _rows() -> dict[str, dict]:
    """The metrics rows by request id, after checking that no id was written twice."""
    with metrics_connection() as conn:
        rows = [dict(row) for row in conn.execute("SELECT * FROM request_log ORDER BY id")]
    by_id = {row["request_id"]: row for row in rows}
    assert len(by_id) == len(rows)
    return by_id


def _own_and_peers() -> tuple[dict, dict[str, dict]]:
    """The caller's one row, and the peers' rows by what follows the request id."""
    rows = _rows()
    ((own_id, own),) = [(i, row) for i, row in rows.items() if ":" not in i]
    peers = {i.removeprefix(own_id): row for i, row in rows.items() if i != own_id}
    return own, peers


every_way = pytest.mark.parametrize(
    ("route", "stream"),
    [("ask", True), ("ask", False), ("chat", True), ("chat", False)],
    ids=["ask-streamed", "ask", "chat-streamed", "chat"],
)
streamed = pytest.mark.parametrize("route", ["ask", "chat"])


class TestTheReadersStream:
    @streamed
    def test_nothing_of_the_peer_reaches_it(self, client, rig, route):
        response = _post(client, route, stream=True)
        events = _events(response)

        # The peer did run: it thought, called its own tool, and answered.
        (peer,) = rig.peers
        assert peer.calls == 2
        assert PEER_WORD not in response.text
        kinds = [event["event"] for event in events]
        assert "thinking" not in kinds and "citation" not in kinds
        tools = [(e["event"], e["name"]) for e in events if e["event"].startswith("tool_")]
        assert tools == [
            (kind, ASK_COMMUNITY_TOOL_NAME) for kind in ("tool_call", "tool_start", "tool_end")
        ]
        # The caller's own events do reach it.
        text = "".join(e["content"] for e in events if e["event"] == "content")
        assert text == CALLER_ANSWER
        assert events[-1]["event"] == "done" and events[-1]["content"] == CALLER_ANSWER

    @pytest.mark.parametrize(
        ("context", "callbacks", "leaks"),
        [(True, False, False), (False, True, False), (False, False, True)],
        ids=["context-only", "callbacks-only", "neither"],
    )
    @streamed
    def test_each_of_the_two_guards_is_enough_and_neither_is_not(
        self, client, rig, route, monkeypatch, context, callbacks, leaks
    ):
        """The peer's empty context keeps the caller's callbacks from it, and so does the
        callback list its run names. Without both it leaks, so the test above can fail."""
        if not context:
            inherited = SimpleNamespace(Context=contextvars.copy_context)
            monkeypatch.setattr(peers_module, "contextvars", inherited)
        if not callbacks:
            real = community_module.astream_events_with_retry

            def without_callbacks(graph, state, config, **kwargs):
                config = {key: value for key, value in config.items() if key != "callbacks"}
                return real(graph, state, config, **kwargs)

            monkeypatch.setattr(community_module, "astream_events_with_retry", without_callbacks)

        response = _post(client, route, stream=True)

        assert len(rig.peers) == 1
        kinds = [event["event"] for event in _events(response)]
        assert (PEER_WORD in response.text) == leaks
        assert ("thinking" in kinds) == leaks


class TestWhatThePeerIs:
    def test_it_is_the_other_assistant_without_the_tool(self, client, rig):
        _post(client, "chat", stream=True, client_tools=["execute_code"])

        (peer,) = rig.peers
        assert ASK_COMMUNITY_TOOL_NAME in rig.caller.bound_tool_names
        alone = registry.create_assistant(PEER, model=StreamingScriptedChatModel(chunk_script=[]))
        assert peer.bound_tool_names == [tool.name for tool in alone.tools]
        assert ASK_COMMUNITY_TOOL_NAME not in peer.bound_tool_names

    def test_a_peer_that_has_client_tools_gets_none(self, client, rig):
        """NEMAR runs code in the browser; asked as a peer it cannot."""
        configured = {t.name for t in SHIPPED["nemar"].community_config.extensions.client_tools}
        _register_nemar_offline()
        rig.caller_script = [_calls(("nemar", PEER_QUESTION)), SAY_CALLER]
        rig.make_peer = lambda: StreamingScriptedChatModel(chunk_script=[SAY_CALLER])

        _post(client, "chat", stream=True, client_tools=sorted(configured))

        (peer,) = rig.peers
        assert configured and not configured & set(peer.bound_tool_names)
        assert ASK_COMMUNITY_TOOL_NAME not in peer.bound_tool_names

    def test_it_sees_the_question_only_and_keeps_its_own_prompt(self, client, rig):
        page = {"url": "https://eeglab.org/a-page", "title": "A page"}
        _post(client, "chat", stream=True, page_context=page)

        (peer,) = rig.peers
        system, *conversation = peer.seen_message_lists[0]
        assert isinstance(system, SystemMessage)
        assert [m.content for m in conversation] == [PEER_QUESTION]
        assert isinstance(conversation[0], HumanMessage)
        assert "# A preloaded page" in system.content
        assert "You cannot call them." in system.content
        everything = str(peer.seen_message_lists)
        assert READER_QUESTION not in everything and page["url"] not in everything

    def test_it_runs_on_the_callers_credential_and_model(self, client, rig):
        """MNE sets no reasoning level and EEGLAB does, so the level is the peer's own."""
        rig.caller_script = [_calls(("mne", PEER_QUESTION)), SAY_CALLER]
        _post(client, "ask", stream=True)

        caller, peer = rig.built_with
        assert caller["api_key"] == peer["api_key"] == KEY
        assert caller["model"] == peer["model"] == HAIKU
        for community_id, built in ((CALLER, caller), ("mne", peer)):
            config = registry.get_community_config(community_id)
            assert built["reasoning_effort"] == config.reasoning_effort
        assert caller["reasoning_effort"] != peer["reasoning_effort"]

    def test_it_reads_the_database_mirror_the_request_named(self, rig):
        """The mirror is a context value, which the empty context would drop."""
        seen = []

        class LooksAtTheMirror(StreamingScriptedChatModel):
            def _stream(self, *args, **kwargs):
                seen.append(get_active_mirror())
                yield from super()._stream(*args, **kwargs)

        rig.make_peer = lambda: LooksAtTheMirror(chunk_script=PEER_SCRIPT)
        with active_mirror_context("abc123"):
            asyncio.run(_stream_ask())

        assert seen == ["abc123", "abc123"]

    def test_its_mcp_tools_work(self, client, rig, mcp_url):  # noqa: F811
        """The MCP client, on a real server, finds and calls tools in the empty context."""
        config = SHIPPED[PEER].community_config.model_copy(
            update={
                "extensions": ExtensionsConfig(mcp_servers=[McpServer(name="fixture", url=mcp_url)])
            }
        )
        registry.register_from_config(config)
        clear_tool_cache()
        call = _anthropic_call("fixture_echo_dataset", "toolu_mcp", {"dataset_id": "on002718"})
        rig.make_peer = lambda: StreamingScriptedChatModel(
            chunk_script=[[*call, *END], PEER_SCRIPT[-1]]
        )

        _post(client, "ask", stream=True)

        (peer,) = rig.peers
        result = peer.seen_message_lists[-1][-1]
        assert isinstance(result, ToolMessage)
        assert json.loads(result.content) == {"dataset_id": "on002718", "limit": 10}


class TestTheResult:
    @every_way
    def test_the_caller_reads_the_answer_and_its_sources_without_marker_numbers(
        self, client, rig, route, stream
    ):
        _post(client, route, stream=stream)

        (reply,) = rig.tool_replies
        info = registry.get(PEER)
        assert [(b["source"], b["title"], b["content"][0]["text"]) for b in reply.content] == [
            (referral_link(info)[1], f"{info.name} assistant", PEER_ANSWER),
            (SOURCE_URL, "HED quickstart", "Use Sensory-event."),
        ]

    def test_a_citation_of_the_peer_reaches_the_reader_as_the_callers_own(self, client, rig):
        """The caller cites what it was handed, and numbers it itself."""
        link = referral_link(registry.get(PEER))[1]
        cited = AIMessageChunk(
            content=[
                {
                    "type": "text",
                    "text": "",
                    "index": 0,
                    "citations": [{"source": link, "title": "HED assistant", "cited_text": "x"}],
                }
            ]
        )
        body = scripted_reply(PROVIDER, CALLER_ANSWER, usage=False)
        rig.caller_script = [ASK_PEER, [*body, cited]]

        done = _events(_post(client, "ask", stream=True))[-1]

        assert [(c["marker"], c["source"]) for c in done["citations"]] == [(1, link)]

    @pytest.mark.parametrize("community_id", [CALLER, "nobody", "not-yet"])
    def test_an_id_that_cannot_be_asked_costs_no_model_call(self, client, rig, community_id):
        not_yet = SHIPPED[PEER].community_config.model_copy(
            update={"id": "not-yet", "status": "beta"}
        )
        registry.register_from_config(not_yet)
        rig.caller_script = [_calls((community_id, PEER_QUESTION)), SAY_CALLER]

        _post(client, "ask", stream=True)

        assert rig.peers == []
        (reply,) = rig.tool_replies
        others = [i for i in COMMUNITY_IDS if i != CALLER]
        assert reply.content.endswith(f"The ids you can ask are: {', '.join(others)}.")
        _own, peer_rows = _own_and_peers()
        assert peer_rows == {}

    @pytest.mark.parametrize("wanted", [2, 3])
    def test_two_of_the_calls_one_message_makes_are_run(self, client, rig, wanted):
        rig.caller_script = [_calls(*[(PEER, PEER_QUESTION)] * wanted), SAY_CALLER]

        _post(client, "ask", stream=True)

        assert len(rig.peers) == 2
        assert [isinstance(reply.content, list) for reply in rig.tool_replies].count(True) == 2
        _own, peer_rows = _own_and_peers()
        assert set(peer_rows) == {":peer:hed", ":peer:hed:2"}

    def test_a_third_call_later_in_the_run_is_refused(self, client, rig):
        rig.caller_script = [ASK_PEER, ASK_PEER, ASK_PEER, SAY_CALLER]

        _post(client, "ask", stream=True)

        assert len(rig.peers) == 2
        assert "was not asked" in rig.tool_replies[-1].content


class TestFailure:
    @every_way
    def test_a_peer_that_raises_is_a_plain_sentence_and_a_row(
        self, client, rig, route, stream, caplog
    ):
        secret = "sk-secret-in-the-error"

        class Fails(StreamingScriptedChatModel):
            def _stream(self, *args, **kwargs):
                if self.calls:
                    raise RuntimeError(f"{secret}: {PEER_QUESTION}")
                yield from super()._stream(*args, **kwargs)

        rig.make_peer = lambda: Fails(chunk_script=PEER_SCRIPT)

        response = _post(client, route, stream=stream)

        (reply,) = rig.tool_replies
        assert reply.content.startswith("The HED (Hierarchical Event Descriptors) assistant could")
        assert secret not in response.text and secret not in caplog.text
        own, peer_rows = _own_and_peers()
        assert own["status_code"] == 200
        row = peer_rows[":peer:hed"]
        assert row["status_code"] == 500
        assert "RuntimeError" in row["error_message"] and secret not in row["error_message"]
        # The call that finished is paid for; the one that failed said nothing.
        assert row["input_tokens"] == 120
        assert "1 model call(s) not reported" in row["error_message"]

    def test_a_peer_that_keeps_calling_tools_stops_at_the_step_limit(self, client, rig):
        rig.make_peer = lambda: StreamingScriptedChatModel(chunk_script=PEER_SCRIPT[:1])

        _post(client, "ask", stream=True)

        (peer,) = rig.peers
        assert peer.calls == PEER_RECURSION_LIMIT // 2 == 6
        assert "could not answer" in rig.tool_replies[0].content
        _own, peer_rows = _own_and_peers()
        assert peer_rows[":peer:hed"]["input_tokens"] == 6 * 120

    def test_five_rounds_of_tools_and_an_answer_fit_the_step_limit(self, client, rig):
        rig.make_peer = lambda: StreamingScriptedChatModel(
            chunk_script=[*PEER_SCRIPT[:1] * 5, PEER_SCRIPT[-1]]
        )

        _post(client, "ask", stream=True)

        assert isinstance(rig.tool_replies[0].content, list)

    def test_an_empty_answer_is_a_502_row(self, client, rig):
        rig.make_peer = lambda: StreamingScriptedChatModel(chunk_script=[END])

        _post(client, "ask", stream=True)

        assert "could not answer" in rig.tool_replies[0].content
        _own, peer_rows = _own_and_peers()
        assert peer_rows[":peer:hed"]["status_code"] == 502


class Endless(StreamingScriptedChatModel):
    """Answers its first call from the script, then writes for ten seconds."""

    sent: int = 0

    def _stream(self, *args, **kwargs):
        if self.calls == 0:
            yield from super()._stream(*args, **kwargs)
            return
        while self.sent < 1000:
            self.sent += 1
            time.sleep(0.01)
            yield from super()._stream(*args, **kwargs)


ENDLESS_SCRIPT = [PEER_SCRIPT[0], [AIMessageChunk(content=[{"type": "text", "text": "more "}])]]


async def _stream_ask(request=None) -> list[dict]:
    return await collect(
        _stream_ask_response(
            CALLER,
            READER_QUESTION,
            resolve_byok(KEY, None),
            None,
            None,
            http_request=request or real_request(),
        )
    )


async def _assert_has_stopped(peer: Endless) -> None:
    await asyncio.sleep(0.1)
    at_stop = peer.sent
    await asyncio.sleep(0.2)
    assert 0 < at_stop < 1000
    assert peer.sent == at_stop
    assert not peers_module._running


class TestStopping:
    async def test_a_slow_peer_stops_at_the_limit_and_its_tokens_are_kept(self, rig, monkeypatch):
        monkeypatch.setattr(peers_module, "PEER_TIMEOUT_S", 2.0)
        rig.make_peer = lambda: Endless(chunk_script=ENDLESS_SCRIPT)

        events = await _stream_ask()

        assert events[-1]["event"] == "done" and events[-1]["content"] == CALLER_ANSWER
        assert "could not answer" in rig.tool_replies[0].content
        await _assert_has_stopped(rig.peers[0])
        own, peer_rows = _own_and_peers()
        assert own["status_code"] == 200
        row = peer_rows[":peer:hed"]
        assert row["status_code"] == 504
        assert row["error_message"].startswith("the peer ran out of time; tokens of 1 model call")
        assert row["input_tokens"] == 120 and row["estimated_cost"] > 0
        # The reader is told the figure is a lower bound.
        assert events[-1]["usage"]["input_tokens"] == 3 * 120
        assert events[-1]["usage"]["partial"] is True

    async def test_time_spent_building_counts(self, rig, monkeypatch, documents):
        monkeypatch.setattr(peers_module, "PEER_TIMEOUT_S", 0.3)
        release = threading.Event()

        def stalls(_request):
            release.wait(30)
            return httpx.Response(200, text="# Late")

        monkeypatch.setattr(fetcher_module, "_default_fetcher", DocumentFetcher())
        documents.routes.clear()
        documents.route().mock(side_effect=stalls)
        # So that only the peer has documents to wait for.
        without = registry.get_community_config(CALLER).model_copy(update={"documentation": []})
        registry.register_from_config(without)

        try:
            await _stream_ask()
        finally:
            release.set()

        assert rig.peers[0].calls == 0
        assert "could not answer" in rig.tool_replies[0].content
        _own, peer_rows = _own_and_peers()
        row = peer_rows[":peer:hed"]
        assert (row["status_code"], row["input_tokens"]) == (504, None)
        assert row["error_message"] == "the peer ran out of time"

    async def test_a_reader_who_leaves_stops_the_peer(self, rig):
        rig.make_peer = lambda: Endless(chunk_script=ENDLESS_SCRIPT)
        reader = asyncio.create_task(_stream_ask())
        while not (rig.peers and rig.peers[0].sent):
            await asyncio.sleep(0.01)

        reader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reader

        await _assert_has_stopped(rig.peers[0])
        own, peer_rows = _own_and_peers()
        assert own["status_code"] == 499
        row = peer_rows[":peer:hed"]
        assert row["status_code"] == 499 and row["input_tokens"] == 120


class TestMetrics:
    @every_way
    def test_one_row_for_the_caller_and_one_per_peer_run(self, client, rig, route, stream):
        rig.caller_script = [
            _calls((PEER, PEER_QUESTION), (OTHER_PEER, PEER_QUESTION)),
            SAY_CALLER,
        ]
        rig.make_peer = lambda: StreamingScriptedChatModel(chunk_script=PEER_SCRIPT)

        response = _post(client, route, stream=stream)

        own, peer_rows = _own_and_peers()
        assert set(peer_rows) == {":peer:hed", ":peer:bids"}
        cost = estimate_cost(HAIKU, 240, 60, longest_prompt_tokens=120)
        for row in (own, *peer_rows.values()):
            assert row["community_id"] == CALLER
            assert row["endpoint"] == f"/{CALLER}/{route}"
            assert row["model"] == HAIKU and row["key_source"] == "byok"
            assert row["status_code"] == 200 and row["error_message"] is None
            assert (row["input_tokens"], row["output_tokens"]) == (240, 60)
            assert row["estimated_cost"] == cost
            assert row["stream"] == int(stream)
            assert (row["conversation_id"] is not None) == (route == "chat")
        assert len({row["conversation_id"] for row in (own, *peer_rows.values())}) == 1
        assert json.loads(own["tools_called"]) == [ASK_COMMUNITY_TOOL_NAME] * 2

        usage = _events(response)[-1]["usage"] if stream else response.json()["usage"]
        assert usage == {
            "input_tokens": 720,
            "output_tokens": 180,
            "cache_read_tokens": 0,
            "cache_creation_tokens": 0,
            "estimated_cost": pytest.approx(3 * cost),
            "partial": False,
        }

    @every_way
    def test_a_reply_that_asks_nobody_is_as_before(self, client, rig, route, stream):
        rig.caller_script = [SAY_CALLER]

        response = _post(client, route, stream=stream)

        _own, peer_rows = _own_and_peers()
        assert peer_rows == {}
        usage = _events(response)[-1]["usage"] if stream else response.json()["usage"]
        assert (usage["input_tokens"], usage["partial"]) == (120, False)

    def test_two_runs_of_one_request_do_not_share_a_row_id(self, enabled):  # noqa: ARG002
        """A handover answers one request with two runs, each with its own ledger."""
        request = real_request("req-1")
        route = SimpleNamespace()
        ids = []
        for _ in range(2):
            ledger = PeerLedger(request, CALLER, "/eeglab/chat", stream=True)
            ids.append(ledger.row_id(ledger.open(PEER, route)))
        assert ids == ["req-1:peer:hed", "req-1:peer:hed:2"]


class TestPrivacy:
    @every_way
    def test_the_log_never_holds_the_question_or_the_answer(
        self, client, rig, route, stream, caplog
    ):
        caplog.set_level("INFO")
        _post(client, route, stream=stream)

        assert len(rig.peers) == 1
        assert "eeglab asked hed: answered" in caplog.text
        assert PEER_QUESTION not in caplog.text and PEER_WORD not in caplog.text

    @pytest.mark.parametrize("share", [True, False])
    def test_nothing_is_traced_when_the_reader_said_no(self, client, rig, monkeypatch, share):
        """With tracing set up, a shared request traces the caller and the peer apart."""
        from langchain_core.callbacks import BaseCallbackHandler

        from src.core.services.llm import LLMService

        traced: dict[str, list[dict]] = {}

        class Handler(BaseCallbackHandler):
            def __init__(self, trace_id):
                self.runs = traced.setdefault(trace_id, [])

            def on_chain_start(self, _serialized, _inputs, *, parent_run_id=None, **kwargs):
                if parent_run_id is None:
                    self.runs.append(kwargs["metadata"])

        monkeypatch.setattr(
            LLMService, "get_langfuse_handler", lambda _self, trace_id=None: Handler(trace_id)
        )

        _post(client, "chat", stream=True, share_usage=share)

        assert len(rig.peers) == 1

        own, peer_rows = _own_and_peers()
        row = peer_rows[":peer:hed"]
        if not share:
            assert traced == {}
            for name in ("langfuse_trace_id", "tools_called", "conversation_id"):
                assert own[name] is None and row[name] is None
            assert row["input_tokens"] == 240
            return
        assert set(traced) == {own["langfuse_trace_id"], row["langfuse_trace_id"]}
        tags = {trace_id: [r["langfuse_tags"] for r in runs] for trace_id, runs in traced.items()}
        assert tags[own["langfuse_trace_id"]] == [[CALLER]]
        assert tags[row["langfuse_trace_id"]] == [[CALLER, "peer:hed"]]


class TestTheSetting:
    @pytest.fixture(autouse=True)
    def _offline(self, shipped_registry):  # noqa: ARG002
        _register_nemar_offline()

    def _build(self, community_id: str, *, ledger: bool):
        extra = (
            {"peer_ledger": PeerLedger(None, community_id, "/test", stream=False)} if ledger else {}
        )
        return create_community_assistant(
            community_id, byok=resolve_byok(KEY, None), preload_docs=False, trace=False, **extra
        ).assistant

    @pytest.mark.parametrize("community_id", COMMUNITY_IDS)
    def test_off_changes_nothing(self, community_id, monkeypatch):
        """Off is the default: the prompt and the tools a request gets are what they were."""
        monkeypatch.delenv("ASK_COMMUNITY_ENABLED", raising=False)
        get_settings.cache_clear()
        assert get_settings().ask_community_enabled is False

        requested, plain = (self._build(community_id, ledger=x) for x in (True, False))

        assert requested.system_prompt == plain.system_prompt
        assert "You cannot call them." in requested.system_prompt
        assert ASK_COMMUNITY_TOOL_NAME not in requested.system_prompt
        described = [
            [(tool.name, tool.description, tool.args) for tool in assistant.tools]
            for assistant in (requested, plain)
        ]
        assert described[0] == described[1]
        assert ASK_COMMUNITY_TOOL_NAME not in [tool.name for tool in requested.tools]

    @pytest.mark.parametrize("community_id", COMMUNITY_IDS)
    def test_on_adds_the_tool_and_says_how_to_use_it(self, community_id, enabled):  # noqa: ARG002
        assistant = self._build(community_id, ledger=True)

        names = [tool.name for tool in assistant.tools]
        assert names.count(ASK_COMMUNITY_TOOL_NAME) == 1
        section = assistant.system_prompt.split("## Other OSA assistants", 1)[1]
        listed = section.split("\n\n")[2].splitlines()
        others = [info for info in registry.list_available() if info.id != community_id]
        assert len(listed) == len(others)
        for line, info in zip(listed, others, strict=True):
            assert line.startswith(f"- **{info.name}** (id `{info.id}`): ")
            assert line.endswith(f"({referral_link(info)[1]})")
        assert "You cannot call them" not in section
        for phrase in (
            "call `ask_community`",
            "complete question",
            "say which assistant that part came from",
            "give its link",
            "do not answer from memory",
        ):
            assert phrase in section

    def test_no_tool_for_a_caller_that_cannot_account_for_a_peer(self, enabled):  # noqa: ARG002
        assistant = self._build(CALLER, ledger=False)
        assert ASK_COMMUNITY_TOOL_NAME not in [tool.name for tool in assistant.tools]

    def test_no_tool_when_there_is_nobody_to_ask(self, enabled):  # noqa: ARG002
        for community_id in COMMUNITY_IDS:
            if community_id != CALLER:
                registry._assistants.pop(community_id)
        assistant = self._build(CALLER, ledger=True)
        assert ASK_COMMUNITY_TOOL_NAME not in [tool.name for tool in assistant.tools]


async def test_the_chat_session_keeps_the_callers_reply_only(rig):
    """What the next turn is built from holds nothing of the peer."""
    session = ChatSession("sess-peers", CALLER)
    session.add_user_message(READER_QUESTION)
    await collect(
        community_module._stream_chat_response(
            CALLER, session, resolve_byok(KEY, None), None, None, http_request=real_request()
        )
    )
    assert len(rig.peers) == 1
    assert [m.content for m in session.messages] == [READER_QUESTION, CALLER_ANSWER]
