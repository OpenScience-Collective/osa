"""Unit tests for the Claude LLM integration (Amazon Bedrock, the retired Claude Platform, BYOK).

No real API calls here: these tests assert real constructed ``ChatAnthropic``/
``CachingChatAnthropic`` objects and the real payload dicts produced by
``_get_request_payload``, never a mocked model standing in for API behavior.
Live-endpoint behavior (thinking, tool calls, streaming against the real
Claude on Amazon Bedrock) is covered by tests/test_integration/test_anthropic_platform.py.
"""

import inspect
import json

import anthropic
import pytest
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.tools import tool
from pydantic import ValidationError

from src.api.config import Settings
from src.core.services.anthropic_endpoints import FIRST_PARTY_BASE_URL
from src.core.services.anthropic_llm import (
    CACHE_TTLS,
    DEFAULT_MODEL,
    MODEL_ALIASES,
    OFFERED_MODELS,
    BedrockChatAnthropic,
    CachingBedrockChatAnthropic,
    CachingChatAnthropic,
    _validate_thinking,
    create_anthropic_llm,
    default_thinking,
    normalize_model,
)
from src.core.services.anthropic_models import HAIKU, SONNET, THINKING_OFF


def _settings(**overrides: object) -> Settings:
    """Build a Settings instance with explicit Anthropic fields for tests.

    Every anthropic_* field is passed explicitly (even when overrides do not
    touch it) so tests never depend on, or accidentally exercise, the real
    values Settings would otherwise load from the worktree's .env file.
    """
    defaults: dict[str, object] = {
        # The retired Claude Platform on AWS backend, which these credential tests
        # are about; TestBedrockBackend covers the default (Claude on Bedrock).
        "claude_backend": "claude_platform_aws",
        "anthropic_api_key": "test-server-key",
        "anthropic_base_url": "https://aws-anthropic.example.test",
        "anthropic_workspace_id": "wrkspc_test123",
        "anthropic_max_output_tokens": 8000,
        "anthropic_cache_ttl": "5m",
    }
    defaults.update(overrides)
    return Settings(**defaults)


def _count_cache_control(payload: dict) -> int:
    """Count cache_control markers anywhere in a request payload.

    A top-level cache_control parameter counts as one, since it asks the
    API for exactly one breakpoint on the last cacheable block.
    """
    count = 1 if payload.get("cache_control") else 0
    system = payload.get("system")
    if isinstance(system, list):
        count += sum(1 for block in system if isinstance(block, dict) and "cache_control" in block)
    for message in payload.get("messages", []):
        content = message.get("content")
        if isinstance(content, list):
            count += sum(
                1 for block in content if isinstance(block, dict) and "cache_control" in block
            )
    return count


@tool
def get_weather(city: str) -> str:
    """Get the current weather for a city."""
    return f"Sunny in {city}"


@pytest.mark.parametrize("method", ["_generate", "_stream", "_agenerate", "_astream"])
def test_chat_anthropic_still_calls_get_request_payload(method: str) -> None:
    """Guard the upgrade risk CachingChatAnthropic's docstring calls out.

    Every caching test below calls ``_get_request_payload`` directly, so an
    upstream langchain-anthropic release that keeps the method but stops
    calling it from these real code paths would leave all of them green
    while caching silently stopped working in production. This introspects
    the installed library's source instead of calling it, so it catches that
    upgrade even though nothing here exercises the real HTTP path.
    """
    assert "_get_request_payload" in inspect.getsource(getattr(ChatAnthropic, method))


class TestNormalizeModel:
    """Tests for normalize_model()."""

    def test_offered_models_resolve_to_themselves(self) -> None:
        for model in OFFERED_MODELS:
            assert normalize_model(model) == model

    def test_none_returns_default(self) -> None:
        assert normalize_model(None) == DEFAULT_MODEL

    def test_all_aliases_resolve_to_an_offered_model(self) -> None:
        # Iterate the real alias table rather than hardcoding entries, so a
        # future alias addition is covered automatically.
        for alias, resolved in MODEL_ALIASES.items():
            assert normalize_model(alias) == resolved
            assert resolved in OFFERED_MODELS

    def test_unoffered_openai_model_raises(self) -> None:
        with pytest.raises(ValueError, match="not available"):
            normalize_model("openai/gpt-5")

    def test_unoffered_claude_model_raises(self) -> None:
        with pytest.raises(ValueError, match="not available"):
            normalize_model("claude-opus-4-6")


class TestOfferedModelsLabels:
    """Tests for OFFERED_MODELS label content.

    The community config endpoint serves these labels verbatim to the
    widget's model menu, so they must be plain display names: no policy
    words like "(default)" baked in. Which model is the default is a
    separate, per-community fact (``default_model``) that the same
    response already carries; encoding it into the label string would
    create two sources of truth that can drift apart.
    """

    def test_labels_do_not_encode_default_status(self) -> None:
        for label in OFFERED_MODELS.values():
            assert "default" not in label.lower()

    def test_labels_are_non_empty_plain_strings(self) -> None:
        for label in OFFERED_MODELS.values():
            assert label.strip() == label
            assert len(label) > 0


class TestDefaultThinking:
    """Tests for default_thinking()."""

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_a_claude_model_thinks_adaptively_by_default(self, model: str) -> None:
        """Neither offered Claude model takes a token budget; adaptive is the only "on"."""
        assert default_thinking(model) == {"type": "adaptive"}

    def test_a_class_name_and_a_retired_id_name_the_same_default(self) -> None:
        assert default_thinking("haiku") == default_thinking(HAIKU)
        assert default_thinking("claude-haiku-4-5") == default_thinking(HAIKU)

    def test_a_model_that_does_not_think_with_claude_thinking_is_refused(self) -> None:
        """A Bedrock model has no Claude thinking configuration to default to."""
        with pytest.raises(ValueError, match="adaptive thinking"):
            default_thinking("openai.gpt-6-luna")


class TestValidateThinking:
    """Tests for _validate_thinking()."""

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_accepts_adaptive_and_the_models_own_off_value(self, model: str) -> None:
        _validate_thinking({"type": "adaptive"}, model)
        _validate_thinking(dict(THINKING_OFF[model]), model)

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_rejects_a_token_budget(self, model: str) -> None:
        """budget_tokens was removed on the Claude 5 generation: a 400 on both models."""
        with pytest.raises(ValueError, match="adaptive"):
            _validate_thinking({"type": "enabled", "budget_tokens": 2048}, model)

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_rejects_fields_alongside_the_off_value(self, model: str) -> None:
        """The API rejects display, budget_tokens or block_binding next to it."""
        with pytest.raises(ValueError, match="no other field"):
            _validate_thinking({**THINKING_OFF[model], "display": "summarized"}, model)

    def test_each_model_rejects_the_others_off_value(self) -> None:
        """Sonnet 5.5 answers "disabled" with a 400 and Haiku 5.5 has no "between_tools"."""
        with pytest.raises(ValueError, match="between_tools"):
            _validate_thinking({"type": "disabled"}, SONNET)
        with pytest.raises(ValueError, match="disabled"):
            _validate_thinking({"type": "between_tools"}, HAIKU)

    def test_the_two_models_really_differ(self) -> None:
        """The reason THINKING_OFF is a table and not a constant."""
        assert THINKING_OFF[SONNET] != THINKING_OFF[HAIKU]

    def test_a_model_without_adaptive_thinking_is_refused(self) -> None:
        with pytest.raises(ValueError, match="adaptive thinking"):
            _validate_thinking({"type": "adaptive"}, "openai.gpt-6-luna")


class TestCreateAnthropicLLMCredentials:
    """Tests for server-mode vs BYOK credential handling in create_anthropic_llm()."""

    def test_server_mode_sets_base_url_and_workspace_header(self) -> None:
        settings = _settings()
        llm = create_anthropic_llm(settings=settings)
        assert llm.anthropic_api_url == settings.anthropic_base_url
        assert llm.default_headers == {"anthropic-workspace-id": settings.anthropic_workspace_id}

    def test_server_mode_missing_key_raises(self) -> None:
        settings = _settings(anthropic_api_key=None)
        with pytest.raises(RuntimeError, match="ANTHROPIC_API_KEY"):
            create_anthropic_llm(settings=settings)

    def test_server_mode_without_base_url_or_workspace_omits_them(self) -> None:
        settings = _settings(anthropic_base_url=None, anthropic_workspace_id=None)
        llm = create_anthropic_llm(settings=settings)
        # ChatAnthropic falls back to its own client default when base_url is
        # not supplied; compare against a real no-argument instance instead
        # of settings.anthropic_base_url, which is None here and would make
        # the old "!= settings.anthropic_base_url or ... is None" assertion
        # vacuously true regardless of what create_anthropic_llm actually did.
        default_url = ChatAnthropic(model=DEFAULT_MODEL, api_key="x").anthropic_api_url
        assert llm.anthropic_api_url == default_url
        assert not llm.default_headers

    def test_base_url_without_workspace_id_raises(self) -> None:
        """Settings itself now rejects this combination at construction
        time (see tests/test_api/test_config.py), so this exercises it via
        _settings() rather than via create_anthropic_llm."""
        with pytest.raises(ValidationError, match="ANTHROPIC_WORKSPACE_ID"):
            _settings(anthropic_workspace_id=None)

    def test_create_anthropic_llm_rechecks_settings_mutated_after_construction(self) -> None:
        """Defense-in-depth: Settings.validate_workspace_id_with_base_url
        only runs at construction time, and Settings is mutable, so a value
        changed afterward (e.g. by a bug elsewhere) is not re-validated by
        pydantic. create_anthropic_llm's own check still catches it."""
        settings = _settings()
        settings.anthropic_workspace_id = None
        with pytest.raises(RuntimeError, match="ANTHROPIC_WORKSPACE_ID"):
            create_anthropic_llm(settings=settings)

    def test_workspace_id_without_base_url_still_constructs(self) -> None:
        settings = _settings(anthropic_base_url=None)
        llm = create_anthropic_llm(settings=settings)
        assert llm.default_headers == {"anthropic-workspace-id": settings.anthropic_workspace_id}

    def test_byok_mode_pins_first_party_url_and_sends_no_workspace_header(self) -> None:
        settings = _settings()
        llm = create_anthropic_llm(api_key="byok-key", settings=settings)
        assert llm.anthropic_api_url == "https://api.anthropic.com"
        assert not llm.default_headers
        # URL and header shape alone would also be satisfied by a regression
        # that silently falls back to the server key instead of the
        # caller's -- the exact bug class #393/#394 already shipped once.
        assert llm.anthropic_api_key.get_secret_value() == "byok-key"


class TestCreateAnthropicLLMBehavior:
    """Tests for streaming, temperature, thinking, and caching selection."""

    def test_streaming_always_true(self) -> None:
        settings = _settings()
        assert create_anthropic_llm(settings=settings).streaming is True
        assert create_anthropic_llm(api_key="byok-key", settings=settings).streaming is True

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_temperature_is_never_forwarded_to_a_claude_5_model(self, model: str) -> None:
        """The Claude 5 generation rejects any non-default temperature, thinking or not."""
        settings = _settings()
        with_default_thinking = create_anthropic_llm(
            model=model, temperature=0.7, settings=settings
        )
        with_thinking_off = create_anthropic_llm(
            model=model, temperature=0.7, thinking=None, settings=settings
        )
        assert with_default_thinking.temperature is None
        assert with_thinking_off.temperature is None

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_dropped_temperature_says_which_reason_applied(
        self, model: str, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Dropping a caller's parameter should leave a trace, cheaply.

        Debug rather than warning because this runs per request; the loud
        version of the same fact is the config-load warning in
        FAQGenerationConfig.validate_agent_roles.
        """
        settings = _settings()

        with caplog.at_level("DEBUG", logger="src.core.services.anthropic_llm"):
            create_anthropic_llm(model=model, temperature=0.7, thinking=None, settings=settings)

        assert f"Dropping temperature=0.7 for {model}" in caplog.text
        assert "only accepts its default temperature" in caplog.text

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_default_thinking_applied_per_model(self, model: str) -> None:
        llm = create_anthropic_llm(model=model, settings=_settings())
        assert llm.thinking == {"type": "adaptive"}

    def test_the_retired_budget_setting_is_not_a_source(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """ANTHROPIC_THINKING_BUDGET_TOKENS was the deployment's budget before reasoning
        levels; a server that still exports it (the example file shipped 2048) must not
        change what Haiku sends."""
        monkeypatch.setenv("ANTHROPIC_THINKING_BUDGET_TOKENS", "1500")
        llm = create_anthropic_llm(model=HAIKU, settings=_settings())
        assert llm.thinking == {"type": "adaptive"}

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_explicit_none_thinking_sends_the_models_own_off_value(self, model: str) -> None:
        """An omitted `thinking` key means adaptive-on on these models, never "off".

        thinking=None must therefore produce the model's explicit off value
        (Sonnet 5.5: between_tools; Haiku 5.5: disabled). The other model's value is not
        the answer: the API rejects it with a 400.
        """
        llm = create_anthropic_llm(model=model, thinking=None, settings=_settings())
        assert llm.thinking == THINKING_OFF[model]

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_invalid_thinking_for_model_raises(self, model: str) -> None:
        with pytest.raises(ValueError, match="adaptive"):
            create_anthropic_llm(
                model=model,
                thinking={"type": "enabled", "budget_tokens": 2048},
                settings=_settings(),
            )

    @pytest.mark.parametrize(
        "model", ["openai.gpt-6-luna", "us.openai.gpt-6-luna", "qwen.qwen3-next-80b-a3b"]
    )
    def test_a_bedrock_model_is_refused_with_a_pointer_to_the_right_factory(
        self, model: str
    ) -> None:
        with pytest.raises(ValueError, match="create_bedrock_llm"):
            create_anthropic_llm(model=model, settings=_settings())

    def test_unsupported_cache_ttl_raises(self) -> None:
        settings = _settings()
        with pytest.raises(ValueError, match="Unsupported prompt cache TTL"):
            create_anthropic_llm(settings=settings, cache_ttl="10m")

    @pytest.mark.parametrize("ttl", CACHE_TTLS)
    def test_supported_cache_ttls_accepted(self, ttl: str) -> None:
        settings = _settings()
        llm = create_anthropic_llm(settings=settings, cache_ttl=ttl)
        assert llm.cache_ttl == ttl

    def test_enable_caching_true_returns_caching_subclass(self) -> None:
        settings = _settings()
        llm = create_anthropic_llm(settings=settings, enable_caching=True)
        assert isinstance(llm, CachingChatAnthropic)

    def test_enable_caching_false_returns_plain_chat_anthropic(self) -> None:
        settings = _settings()
        llm = create_anthropic_llm(settings=settings, enable_caching=False)
        assert type(llm) is ChatAnthropic

    def test_max_tokens_defaults_from_settings(self) -> None:
        settings = _settings(anthropic_max_output_tokens=4096)
        llm = create_anthropic_llm(model=HAIKU, thinking=None, settings=settings)
        assert llm.max_tokens == 4096

    def test_max_tokens_override_wins_over_settings(self) -> None:
        settings = _settings(anthropic_max_output_tokens=4096)
        llm = create_anthropic_llm(model=HAIKU, thinking=None, max_tokens=1234, settings=settings)
        assert llm.max_tokens == 1234


class TestThinkingOffPayload:
    """What actually goes on the wire when a caller turns thinking off."""

    @pytest.mark.parametrize("model", sorted(THINKING_OFF))
    def test_the_model_gets_its_own_off_value_and_nothing_it_rejects(self, model: str) -> None:
        """The Claude 5 models 400 on the wrong off value, on any non-default sampling
        parameter, and on a forced tool_choice, so none of them may appear."""
        llm = create_anthropic_llm(
            model=model, temperature=0.7, thinking=None, settings=_settings()
        )
        payload = llm._get_request_payload([HumanMessage(content="Hi")])

        assert payload["thinking"] == THINKING_OFF[model]
        for rejected in ("temperature", "top_p", "top_k", "tool_choice"):
            assert rejected not in payload

    def test_legacy_sonnet_id_sends_the_same_payload(self) -> None:
        llm = create_anthropic_llm(model="claude-sonnet-5", thinking=None, settings=_settings())
        payload = llm._get_request_payload([HumanMessage(content="Hi")])

        assert payload["model"] == SONNET
        assert payload["thinking"] == THINKING_OFF[SONNET]

    def test_a_class_name_and_a_retired_haiku_id_send_the_same_payload(self) -> None:
        for name in ("haiku", "claude-haiku-4-5", "anthropic/claude-haiku-4.5"):
            llm = create_anthropic_llm(model=name, thinking=None, settings=_settings())
            payload = llm._get_request_payload([HumanMessage(content="Hi")])

            assert payload["model"] == HAIKU
            assert payload["thinking"] == THINKING_OFF[HAIKU]


class TestCachingChatAnthropicPayload:
    """Tests for CachingChatAnthropic._get_request_payload()."""

    def _llm(self, model: str = HAIKU, **overrides: object) -> CachingChatAnthropic:
        settings = _settings(**overrides)
        llm = create_anthropic_llm(model=model, thinking=None, settings=settings)
        assert isinstance(llm, CachingChatAnthropic)
        return llm

    def test_system_becomes_block_form_with_cache_control(self) -> None:
        llm = self._llm()
        payload = llm._get_request_payload(
            [SystemMessage(content="You are a helpful assistant."), HumanMessage(content="Hi")]
        )
        system = payload["system"]
        assert isinstance(system, list)
        assert system[-1]["type"] == "text"
        assert system[-1]["cache_control"] == {"type": "ephemeral"}

    def test_conversation_gets_a_cache_breakpoint(self) -> None:
        """The conversation prefix is marked for caching, in either shape.

        Against the direct Anthropic API, langchain-anthropic forwards
        cache_control as a top-level request parameter and the API attaches
        the breakpoint to the last cacheable block. On a transport that does
        not accept that parameter it expands the kwarg into a block-level
        marker instead. Either satisfies the intent, so assert the intent
        rather than one library's placement, and fail when neither happened.
        """
        llm = self._llm()
        payload = llm._get_request_payload(
            [SystemMessage(content="You are a helpful assistant."), HumanMessage(content="Hi")]
        )
        top_level = payload.get("cache_control")
        last_message_content = payload["messages"][-1]["content"]
        block_level = isinstance(last_message_content, list) and any(
            isinstance(block, dict) and "cache_control" in block for block in last_message_content
        )
        assert top_level == {"type": "ephemeral"} or block_level, (
            f"No conversation cache breakpoint in either shape: payload={payload!r}"
        )

    def test_total_cache_control_markers_within_anthropic_limit(self) -> None:
        llm = self._llm()
        payload = llm._get_request_payload(
            [SystemMessage(content="You are a helpful assistant."), HumanMessage(content="Hi")]
        )
        markers = _count_cache_control(payload)
        assert 1 <= markers <= 4

    def test_non_default_ttl_adds_ttl_field(self) -> None:
        llm = self._llm(anthropic_cache_ttl="1h")
        payload = llm._get_request_payload(
            [SystemMessage(content="sys"), HumanMessage(content="hi")]
        )
        expected = {"type": "ephemeral", "ttl": "1h"}
        assert payload["system"][-1]["cache_control"] == expected
        # The conversation breakpoint carries the same TTL, wherever the
        # library places it (top-level parameter or block-level marker).
        last_message_content = payload["messages"][-1]["content"]
        block_markers = (
            [
                block["cache_control"]
                for block in last_message_content
                if isinstance(block, dict) and "cache_control" in block
            ]
            if isinstance(last_message_content, list)
            else []
        )
        assert payload.get("cache_control") == expected or expected in block_markers

    def test_tool_bound_model_still_caches(self) -> None:
        """bind_tools() must not bypass caching (the bug the subclass avoids)."""
        llm = self._llm()
        bound = llm.bind_tools([get_weather])

        # bind_tools() returns a RunnableBinding around the same
        # CachingChatAnthropic instance, proving tool binding does not
        # silently drop into a plain, non-caching model.
        underlying = bound.bound
        assert isinstance(underlying, CachingChatAnthropic)

        payload = underlying._get_request_payload(
            [SystemMessage(content="You are a helpful assistant."), HumanMessage(content="Hi")]
        )
        assert _count_cache_control(payload) >= 1
        assert payload["system"][-1]["cache_control"] == {"type": "ephemeral"}

    def test_plain_chat_anthropic_has_no_cache_control(self) -> None:
        """Regression guard: catches the subclass silently becoming a no-op."""
        plain = ChatAnthropic(model=HAIKU, api_key="test-key", max_tokens=100)
        payload = plain._get_request_payload(
            [SystemMessage(content="You are a helpful assistant."), HumanMessage(content="Hi")]
        )
        assert _count_cache_control(payload) == 0


class TestCachingChatAnthropicCacheTtlValidation:
    """Tests that cache_ttl validity is enforced on the class itself (fix 5)."""

    def test_direct_construction_with_invalid_ttl_raises(self) -> None:
        """Constructing the class directly must not bypass the CACHE_TTLS check."""
        with pytest.raises(ValidationError, match="Unsupported prompt cache TTL"):
            CachingChatAnthropic(model=HAIKU, api_key="test-key", max_tokens=100, cache_ttl="10m")

    @pytest.mark.parametrize("ttl", CACHE_TTLS)
    def test_direct_construction_with_valid_ttl_succeeds(self, ttl: str) -> None:
        llm = CachingChatAnthropic(model=HAIKU, api_key="test-key", max_tokens=100, cache_ttl=ttl)
        assert llm.cache_ttl == ttl

    def test_assignment_after_construction_revalidates(self) -> None:
        """model_config's validate_assignment=True means a post-construction
        mutation is checked too, not just the initial value."""
        llm = CachingChatAnthropic(model=HAIKU, api_key="test-key", max_tokens=100)
        with pytest.raises(ValidationError, match="Unsupported prompt cache TTL"):
            llm.cache_ttl = "10m"


class TestCachingChatAnthropicSystemListForm:
    """Tests for the list-form system content branch, previously uncovered."""

    def _llm(self, **overrides: object) -> CachingChatAnthropic:
        settings = _settings(**overrides)
        llm = create_anthropic_llm(model=HAIKU, thinking=None, settings=settings)
        assert isinstance(llm, CachingChatAnthropic)
        return llm

    def test_breakpoint_lands_on_last_block_only(self) -> None:
        llm = self._llm()
        system_message = SystemMessage(
            content=[
                {"type": "text", "text": "Block one."},
                {"type": "text", "text": "Block two."},
            ]
        )
        payload = llm._get_request_payload([system_message, HumanMessage(content="Hi")])
        system = payload["system"]
        assert "cache_control" not in system[0]
        assert system[-1]["cache_control"] == {"type": "ephemeral"}

    def test_already_marked_system_list_is_not_double_marked(self) -> None:
        llm = self._llm()
        system_message = SystemMessage(
            content=[
                {"type": "text", "text": "Block one.", "cache_control": {"type": "ephemeral"}},
                {"type": "text", "text": "Block two."},
            ]
        )
        payload = llm._get_request_payload([system_message, HumanMessage(content="Hi")])
        system = payload["system"]
        assert system[0]["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in system[-1]

    def test_callers_system_message_is_not_mutated(self) -> None:
        """Regression guard for fix 1.

        langchain_anthropic's _format_messages reuses the caller's own dict
        objects for list-content system messages, so applying the cache
        breakpoint must copy rather than mutate them in place; otherwise a
        later request built from the same SystemMessage instance would see
        a stale cache_control marker and silently ship the wrong TTL.
        """
        llm = self._llm()
        system_message = SystemMessage(
            content=[
                {"type": "text", "text": "Block one."},
                {"type": "text", "text": "Block two."},
            ]
        )
        original_content = [dict(block) for block in system_message.content]

        llm._get_request_payload([system_message, HumanMessage(content="Hi")])

        assert system_message.content == original_content
        assert "cache_control" not in system_message.content[-1]

    def test_two_calls_with_same_system_message_do_not_leak_state(self) -> None:
        """More directly mirrors the original bug report than the
        single-call regression guard above: a second call built from the
        same SystemMessage instance must not see a cache_control marker
        left over from the first call's payload construction.
        """
        llm = self._llm()
        system_message = SystemMessage(
            content=[
                {"type": "text", "text": "Block one."},
                {"type": "text", "text": "Block two."},
            ]
        )

        first_payload = llm._get_request_payload([system_message, HumanMessage(content="Hi")])
        second_payload = llm._get_request_payload(
            [system_message, HumanMessage(content="Hi again")]
        )

        assert "cache_control" not in system_message.content[-1]
        assert first_payload["system"][-1]["cache_control"] == {"type": "ephemeral"}
        assert second_payload["system"][-1]["cache_control"] == {"type": "ephemeral"}


class TestReplayingABedrockTurn:
    """A chat that switched from a Bedrock model to Claude sends the earlier turns back."""

    def _bedrock_turn(self) -> AIMessage:
        return AIMessage(
            content=[
                {"type": "reasoning_content", "reasoning_content": {"text": "hm"}, "index": 0},
                {
                    "type": "text",
                    "text": "HED tags come from a schema.",
                    "index": 1,
                    "citations": [
                        {
                            "type": "search_result_location",
                            "source": "https://hedtags.org/schema",
                            "title": "Schema",
                            "cited_text": "Tags come from a schema.",
                            "search_result_index": 0,
                            "start_block_index": 0,
                            "end_block_index": 1,
                        }
                    ],
                },
            ],
            response_metadata={"model_provider": "bedrock_converse"},
        )

    def _payload(self, messages: list) -> dict:
        llm = create_anthropic_llm(model=HAIKU, thinking=None, settings=_settings())
        return llm._get_request_payload(messages)

    def test_reasoning_and_tagged_citations_are_not_sent_to_claude(self) -> None:
        payload = self._payload(
            [
                HumanMessage(content="What are HED tags?"),
                self._bedrock_turn(),
                HumanMessage(content="And validation?"),
            ]
        )
        sent = json.dumps(payload["messages"])
        assert "reasoning_content" not in sent
        assert "search_result_location" not in sent
        assert "HED tags come from a schema." in sent

    def test_a_claude_turn_keeps_its_own_citations(self) -> None:
        claude_turn = self._bedrock_turn().model_copy(
            update={"response_metadata": {"model_provider": "anthropic"}}
        )
        claude_turn.content = [b for b in claude_turn.content if b["type"] == "text"]

        payload = self._payload(
            [HumanMessage(content="q"), claude_turn, HumanMessage(content="next")]
        )

        assert "search_result_location" in json.dumps(payload["messages"])

    def test_the_callers_messages_are_left_alone(self) -> None:
        turn = self._bedrock_turn()
        self._payload([HumanMessage(content="q"), turn, HumanMessage(content="next")])
        assert [b["type"] for b in turn.content] == ["reasoning_content", "text"]
        assert "citations" in turn.content[1]


class TestBedrockBackend:
    """Server mode with CLAUDE_BACKEND=bedrock, the default: Claude on Amazon Bedrock."""

    @staticmethod
    def _bedrock_settings(**overrides: object) -> Settings:
        fields: dict[str, object] = {
            "claude_backend": "bedrock",
            "anthropic_api_key": None,
            "anthropic_base_url": None,
            "anthropic_workspace_id": None,
            "bedrock_api_key": "test-bedrock-key",
            "bedrock_region": "us-east-2",
        }
        return _settings(**{**fields, **overrides})

    def test_bedrock_is_the_default_backend(self) -> None:
        assert Settings.model_fields["claude_backend"].default == "bedrock"

    def test_server_mode_builds_a_bedrock_model(self) -> None:
        llm = create_anthropic_llm(settings=self._bedrock_settings())
        assert isinstance(llm, CachingBedrockChatAnthropic)
        plain = create_anthropic_llm(settings=self._bedrock_settings(), enable_caching=False)
        assert type(plain) is BedrockChatAnthropic

    def test_clients_are_anthropic_bedrock_on_the_bedrock_key_and_region(self) -> None:
        llm = create_anthropic_llm(settings=self._bedrock_settings(), timeout=30.0)
        for client in (llm._client, llm._async_client):
            assert isinstance(client, (anthropic.AnthropicBedrock, anthropic.AsyncAnthropicBedrock))
            assert client.api_key == "test-bedrock-key"
            assert client.aws_region == "us-east-2"
            assert client.timeout == 30.0

    def test_the_key_is_not_in_the_models_repr(self) -> None:
        llm = create_anthropic_llm(settings=self._bedrock_settings())
        assert "test-bedrock-key" not in repr(llm)

    @pytest.mark.parametrize("model", [HAIKU, SONNET])
    def test_the_payload_names_the_us_inference_profile(self, model: str) -> None:
        llm = create_anthropic_llm(model=model, settings=self._bedrock_settings())
        payload = llm._get_request_payload([HumanMessage(content="hi")])
        assert payload["model"] == f"us.anthropic.{model}"
        # The first-party id stays on the model: costs and metrics are keyed on it.
        assert llm.model == model

    def test_the_payload_is_the_first_party_one_but_for_the_model(self) -> None:
        messages = [SystemMessage(content="system prompt"), HumanMessage(content="hi")]
        on_bedrock = create_anthropic_llm(settings=self._bedrock_settings(), cache_ttl="1h")
        first_party = create_anthropic_llm(
            api_key="sk-ant-caller", settings=self._bedrock_settings(), cache_ttl="1h"
        )
        bedrock_payload = on_bedrock._get_request_payload(messages)
        first_party_payload = first_party._get_request_payload(messages)

        assert bedrock_payload["cache_control"] == {"type": "ephemeral", "ttl": "1h"}
        assert {**bedrock_payload, "model": first_party_payload["model"]} == first_party_payload

    def test_missing_bedrock_key_raises(self) -> None:
        settings = self._bedrock_settings()
        settings.bedrock_api_key = None
        with pytest.raises(RuntimeError, match="AWS_BEARER_TOKEN_BEDROCK"):
            create_anthropic_llm(settings=settings)

    def test_an_anthropic_key_does_not_stand_in_for_the_bedrock_key(self) -> None:
        settings = self._bedrock_settings(anthropic_api_key="platform-anthropic-key")
        settings.bedrock_api_key = None
        assert not settings.serves_platform_claude
        with pytest.raises(RuntimeError, match="AWS_BEARER_TOKEN_BEDROCK"):
            create_anthropic_llm(settings=settings)

    def test_byok_still_goes_to_the_first_party_api(self) -> None:
        llm = create_anthropic_llm(api_key="sk-ant-caller", settings=self._bedrock_settings())
        assert type(llm) is CachingChatAnthropic
        assert llm.anthropic_api_url == FIRST_PARTY_BASE_URL
        payload = llm._get_request_payload([HumanMessage(content="hi")])
        assert payload["model"] == DEFAULT_MODEL

    @pytest.mark.parametrize(
        ("backend", "bedrock", "anthropic_key", "serves", "key_var"),
        [
            ("bedrock", "b", None, True, "AWS_BEARER_TOKEN_BEDROCK"),
            ("bedrock", None, "a", False, "AWS_BEARER_TOKEN_BEDROCK"),
            ("claude_platform_aws", None, "a", True, "ANTHROPIC_API_KEY"),
            ("claude_platform_aws", "b", None, False, "ANTHROPIC_API_KEY"),
        ],
    )
    def test_which_key_pays_for_platform_claude(
        self, backend, bedrock, anthropic_key, serves, key_var
    ) -> None:
        settings = _settings(
            claude_backend=backend,
            anthropic_api_key=anthropic_key,
            anthropic_base_url=None,
            anthropic_workspace_id=None,
            bedrock_api_key=bedrock,
        )
        assert settings.serves_platform_claude is serves
        assert settings.platform_claude_key_var == key_var
