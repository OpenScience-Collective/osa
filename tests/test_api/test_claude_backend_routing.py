"""Routing with CLAUDE_BACKEND=bedrock, the default (issue #776, ADR 0018).

The Bedrock key pays for Claude itself, so a deployment with only that key answers
platform-funded requests on Claude and serves the non-Claude Bedrock models, and an
``ANTHROPIC_API_KEY`` on its own pays for nothing. The real shipped communities, routers
and registry, on a deployment whose platform keys the test sets.
"""

import logging

import pytest
from fastapi import HTTPException

from src.api.config import get_settings
from src.api.routers.community import (
    _funded_provider,
    _platform_choice,
    _route_request,
    _serves_bedrock_models,
    log_unserved_bedrock_defaults,
)
from src.assistants import discover_assistants, registry
from src.core.services.anthropic_models import LUNA, normalize_model
from tests.helpers.deployment import name_luna_as_the_default, set_platform_keys


@pytest.fixture(autouse=True, scope="module")
def _load_communities():
    discover_assistants()


@pytest.fixture(autouse=True)
def _fresh_settings():
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _hed():
    info = registry.get("hed")
    assert info is not None and info.community_config is not None
    return info


def _origin(info) -> str:
    origin = next((o for o in info.community_config.cors_origins if "*" not in o), None)
    assert origin is not None, "no exact CORS origin"
    return origin


def _bedrock(
    monkeypatch,
    *,
    anthropic: str | None = None,
    openrouter: str | None = None,
    bedrock: str | None = "bedrock-key",
) -> None:
    set_platform_keys(
        monkeypatch,
        anthropic=anthropic,
        openrouter=openrouter,
        bedrock=bedrock,
        claude_backend="bedrock",
    )


class TestTheBedrockKeyPaysForClaude:
    def test_a_bedrock_key_alone_routes_platform_requests_to_claude(self, monkeypatch):
        _bedrock(monkeypatch)
        info = _hed()

        route = _route_request(info, "hed", None, _origin(info), None)

        assert route.choice.provider == "anthropic"
        assert route.choice.key_source == "platform"
        assert route.choice.api_key is None
        assert route.model == normalize_model(info.community_config.default_model)

    def test_a_bedrock_key_alone_serves_the_bedrock_models(self, monkeypatch):
        _bedrock(monkeypatch)
        info = _hed()

        route = _route_request(info, "hed", None, _origin(info), LUNA)

        assert route.choice.provider == "bedrock"
        assert _serves_bedrock_models(get_settings(), info.community_config)

    def test_an_anthropic_key_alone_pays_for_nothing(self, monkeypatch, caplog):
        _bedrock(monkeypatch, anthropic="anthropic-key", bedrock=None)
        caplog.set_level(logging.ERROR)
        settings = get_settings()

        assert _funded_provider(settings, None) is None
        with pytest.raises(HTTPException) as raised:
            _platform_choice(settings, "hed")

        assert raised.value.status_code == 500
        (record,) = [r for r in caplog.records if r.levelno >= logging.ERROR]
        assert "AWS_BEARER_TOKEN_BEDROCK and OPENROUTER_API_KEY" in record.getMessage()
        assert record.claude_backend == "bedrock"

    def test_without_the_bedrock_key_platform_requests_fall_back_to_openrouter(
        self, monkeypatch, caplog
    ):
        _bedrock(monkeypatch, anthropic="anthropic-key", openrouter="openrouter-key", bedrock=None)
        caplog.set_level(logging.WARNING)

        choice = _platform_choice(get_settings(), "hed")

        assert choice.provider == "openrouter"
        messages = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
        assert any("AWS_BEARER_TOKEN_BEDROCK is not configured" in m for m in messages)


class TestTheStartupCheck:
    def test_a_bedrock_only_deployment_serves_a_bedrock_default_and_logs_nothing(
        self, monkeypatch, caplog
    ):
        _bedrock(monkeypatch)
        name_luna_as_the_default(monkeypatch)
        caplog.set_level(logging.WARNING)

        assert log_unserved_bedrock_defaults(get_settings()) == []

    def test_a_deployment_without_the_bedrock_key_names_only_that_key(self, monkeypatch, caplog):
        _bedrock(monkeypatch, anthropic="anthropic-key", openrouter="openrouter-key", bedrock=None)
        info = name_luna_as_the_default(monkeypatch)
        caplog.set_level(logging.WARNING)

        logged = log_unserved_bedrock_defaults(get_settings())

        assert info.id in logged
        (record,) = [r for r in caplog.records if getattr(r, "community_id", None) == info.id]
        message = record.getMessage()
        assert record.outcome == "openrouter"
        assert "AWS_BEARER_TOKEN_BEDROCK is unset" in message
        assert "It needs AWS_BEARER_TOKEN_BEDROCK." in message
        assert "ANTHROPIC_API_KEY" not in message
