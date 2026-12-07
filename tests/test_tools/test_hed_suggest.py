"""Tests for the suggest_hed_tags tool and how it calls the hed-lsp daemon.

The tests marked `network` ask a real daemon at HED_LSP_URL (for local runs, start one
from a hed-lsp checkout with `node server/out/daemon/main.js` and set
HED_LSP_URL=http://127.0.0.1:38530) and are skipped when it does not answer.
HTTP fixtures (respx) stand in for the daemon only for the error, retry, and timeout
paths, where the point is how the tool behaves under a given HTTP answer.
"""

import json
import os

import httpx
import pytest
import respx

from src.api.config import get_settings
from src.assistants.hed.tools import suggest_hed_tags

_VALIDATE_INSTRUCTION = "You MUST use validate_hed_string to verify any tags you want to use."
_FIXTURE_URL = "http://hed-lsp.test"
# Port 9 (discard) on loopback is closed, so a connection there is refused.
_CLOSED_URL = "http://127.0.0.1:9"


@pytest.fixture
def hed_lsp_url(monkeypatch: pytest.MonkeyPatch):
    """Set HED_LSP_URL for one test; the cached settings are rebuilt before and after."""

    def _set(url: str) -> str:
        monkeypatch.setenv("HED_LSP_URL", url)
        get_settings.cache_clear()
        return url

    yield _set
    get_settings.cache_clear()


@pytest.fixture
def daemon_url(hed_lsp_url):
    """The suggest endpoint of the fixture host that respx answers for."""
    return f"{hed_lsp_url(_FIXTURE_URL)}/v1/suggest"


def _error_body(code: str, message: str, **details) -> dict:
    error = {"code": code, "message": message}
    if details:
        error["details"] = details
    return {"apiVersion": "1.0", "error": error}


class TestRetry:
    def test_429_with_a_short_retry_after_is_retried_once(self, daemon_url):
        ok = {
            "apiVersion": "1.0",
            "results": [{"index": 0, "query": "noun", "suggestions": [{"tag": "la:Noun"}]}],
        }
        with respx.mock(assert_all_called=True) as mock:
            route = mock.post(daemon_url).mock(
                side_effect=[
                    httpx.Response(
                        429,
                        headers={"Retry-After": "1"},
                        json=_error_body("RATE_LIMITED", "too many requests"),
                    ),
                    httpx.Response(200, json=ok),
                ]
            )
            result = suggest_hed_tags.invoke(
                {"search_terms": ["noun"], "top_n": 3, "library_schemas": ["la:lang_1.2.0"]}
            )

        assert route.call_count == 2
        assert result == {"noun": ["la:Noun"]}
        # One request carries every term, the joined schema spec, and top_n.
        sent = json.loads(route.calls.last.request.content)
        assert sent == {"queries": ["noun"], "schema": "8.5.0,la:lang_1.2.0", "top": 3}

    def test_503_with_a_long_retry_after_is_not_retried(self, daemon_url):
        with respx.mock() as mock:
            route = mock.post(daemon_url).mock(
                return_value=httpx.Response(
                    503,
                    headers={"Retry-After": "30"},
                    json=_error_body("SCHEMA_UNAVAILABLE", "schema is not available"),
                )
            )
            result = suggest_hed_tags.invoke({"search_terms": ["press", "flash"]})

        assert route.call_count == 1
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result["press"] == []
        assert result["flash"] == []

    def test_a_second_429_is_not_retried_again(self, daemon_url):
        busy = httpx.Response(
            429, headers={"Retry-After": "1"}, json=_error_body("RATE_LIMITED", "slow down")
        )
        with respx.mock() as mock:
            route = mock.post(daemon_url).mock(side_effect=[busy, busy, busy])
            result = suggest_hed_tags.invoke({"search_terms": ["press"]})

        assert route.call_count == 2
        assert "busy" in result["error"]
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result["press"] == []


class TestDaemonErrors:
    def test_unknown_schema_lists_the_served_specs(self, daemon_url):
        allowed = ["8.5.0", "8.5.0,la:lang_1.2.0", "8.5.0,sc:score_2.2.0"]
        with respx.mock() as mock:
            mock.post(daemon_url).mock(
                return_value=httpx.Response(
                    400,
                    json=_error_body(
                        "UNKNOWN_SCHEMA",
                        "schema is not one of the allowed schemas",
                        allowed=allowed,
                    ),
                )
            )
            result = suggest_hed_tags.invoke(
                {"search_terms": ["noun"], "library_schemas": ["la:lang_1.1.0"]}
            )

        assert "8.5.0,la:lang_1.1.0" in result["error"]
        for spec in allowed:
            assert spec in result["error"]
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result["noun"] == []

    def test_invalid_request_is_reported_as_refused_with_the_code(self, daemon_url):
        with respx.mock() as mock:
            mock.post(daemon_url).mock(
                return_value=httpx.Response(
                    400, json=_error_body("INVALID_REQUEST", "top must be an integer")
                )
            )
            result = suggest_hed_tags.invoke({"search_terms": ["press"]})

        assert "refused the request (INVALID_REQUEST: top must be an integer)" in result["error"]
        assert result["press"] == []

    @pytest.mark.parametrize(
        "response",
        [
            httpx.Response(403, text="<html><title>403 Forbidden</title></html>"),
            httpx.Response(500, json=_error_body("INTERNAL_ERROR", "internal error")),
            httpx.Response(502, text="Bad Gateway"),
            httpx.Response(404, text="not json"),
        ],
        ids=["403-html", "500-json", "502-text", "404-not-json"],
    )
    def test_a_proxy_or_server_failure_is_reported_as_not_available(self, daemon_url, response):
        with respx.mock() as mock:
            mock.post(daemon_url).mock(return_value=response)
            result = suggest_hed_tags.invoke({"search_terms": ["press"]})

        assert "not available" in result["error"], result
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result["press"] == []

    def test_a_failed_item_is_named_and_the_others_keep_their_tags(self, daemon_url):
        body = {
            "apiVersion": "1.0",
            "results": [
                {"index": 0, "query": "press", "suggestions": [{"tag": "Press"}]},
                {
                    "index": 1,
                    "query": "flash",
                    "error": {"code": "INTERNAL_ERROR", "message": "internal error"},
                },
            ],
        }
        with respx.mock() as mock:
            mock.post(daemon_url).mock(return_value=httpx.Response(200, json=body))
            result = suggest_hed_tags.invoke({"search_terms": ["press", "flash"]})

        assert result["press"] == ["Press"]
        assert result["flash"] == []
        assert "'flash' (INTERNAL_ERROR)" in result["error"]
        assert "'press'" not in result["error"]
        assert _VALIDATE_INSTRUCTION in result["error"]

    @pytest.mark.parametrize(("top_n", "sent"), [(0, 1), (99, 50)])
    def test_top_n_is_held_to_the_daemons_range(self, daemon_url, top_n, sent):
        busy = httpx.Response(
            503, headers={"Retry-After": "30"}, json=_error_body("OVERLOADED", "busy")
        )
        with respx.mock() as mock:
            route = mock.post(daemon_url).mock(return_value=busy)
            suggest_hed_tags.invoke({"search_terms": ["press"], "top_n": top_n})

        assert json.loads(route.calls[0].request.content)["top"] == sent

    def test_timeout_returns_the_error_result(self, daemon_url):
        with respx.mock() as mock:
            mock.post(daemon_url).mock(side_effect=httpx.ReadTimeout("timed out"))
            result = suggest_hed_tags.invoke({"search_terms": ["press"]})

        assert "timed out" in result["error"]
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result["press"] == []


class TestWithoutTheDaemon:
    def test_unreachable_daemon_reports_unavailable_with_every_term(self, hed_lsp_url):
        hed_lsp_url(_CLOSED_URL)

        result = suggest_hed_tags.invoke({"search_terms": ["press", "flash"]})

        assert "not available" in result["error"]
        assert _VALIDATE_INSTRUCTION in result["error"]
        assert result == {"error": result["error"], "press": [], "flash": []}

    def test_malformed_library_schema_is_refused_before_any_request(self, hed_lsp_url):
        hed_lsp_url(_CLOSED_URL)

        result = suggest_hed_tags.invoke(
            {"search_terms": ["noun"], "library_schemas": ["lang_1.2.0"]}
        )

        assert "Malformed library schema" in result["error"]
        assert result["noun"] == []

    def test_more_than_50_terms_are_refused_before_any_request(self, hed_lsp_url):
        hed_lsp_url(_CLOSED_URL)
        terms = [f"term {i}" for i in range(51)]

        result = suggest_hed_tags.invoke({"search_terms": terms})

        assert "At most 50 search terms per call" in result["error"]
        assert all(result[term] == [] for term in terms)


def _live_daemon_url() -> str | None:
    """HED_LSP_URL (or the default) when a daemon answers there, else None."""
    url = os.environ.get("HED_LSP_URL") or get_settings().hed_lsp_url
    try:
        response = httpx.get(f"{url.rstrip('/')}/v1/schemas", timeout=3.0)
    except httpx.HTTPError:
        return None
    return url if response.status_code == 200 else None


@pytest.fixture
def live_daemon(hed_lsp_url):
    url = _live_daemon_url()
    if url is None:
        pytest.skip("no hed-lsp daemon answers at HED_LSP_URL")
    return hed_lsp_url(url)


@pytest.mark.network
@pytest.mark.usefixtures("live_daemon")
class TestRealDaemon:
    def test_button_press_returns_a_standard_tag(self):
        result = suggest_hed_tags.invoke({"search_terms": ["button press"], "top_n": 10})

        assert "error" not in result, result
        assert {"Button", "Press"} & set(result["button press"]), result

    def test_library_schemas_return_prefixed_library_tags(self):
        result = suggest_hed_tags.invoke(
            {"search_terms": ["noun"], "library_schemas": ["la:lang_1.2.0"]}
        )

        assert "error" not in result, result
        assert result["noun"], result
        assert result["noun"][0].startswith("la:"), result

    def test_a_blank_term_is_named_in_the_error_and_the_others_still_answer(self):
        """The daemon answers a blank query with INVALID_QUERY on its own item."""
        result = suggest_hed_tags.invoke({"search_terms": ["press", " "]})

        assert result[" "] == []
        assert result["press"], result
        assert "' ' (INVALID_QUERY)" in result["error"], result
        assert _VALIDATE_INSTRUCTION in result["error"]

    @pytest.mark.parametrize("top_n", [0, 99])
    def test_top_n_outside_the_daemons_range_is_held_to_it(self, top_n):
        result = suggest_hed_tags.invoke({"search_terms": ["press"], "top_n": top_n})

        assert "error" not in result, result
        assert 1 <= len(result["press"]) <= 50, result
