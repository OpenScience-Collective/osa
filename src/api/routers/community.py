"""Generic community assistant API router factory.

Creates parameterized routers for any registered community.
Each community gets endpoints like /{community_id}/ask, /{community_id}/chat, etc.
"""

import asyncio
import contextlib
import contextvars
import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import time
import uuid
from collections.abc import AsyncGenerator, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal, NamedTuple, Self

from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage
from langchain_core.tools import BaseTool
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from src.agents.base import (
    CLIENT_TOOLS_NODE,
    DEFAULT_MAX_CONVERSATION_TOKENS,
    FinalCall,
    FinalCallIgnored,
    count_conversation_tokens,
)
from src.agents.content import (
    CitationAssembler,
    CitationMark,
    ContentBlock,
    classify_content_blocks_with_indices,
    encode_citation_markers,
    extract_text,
    normalize_citation_markers,
)
from src.agents.model_routing import (
    OMITTED_TURNS_MARKER,
    QUICK_MODE_INSTRUCTIONS,
    RESEED_TURN_MAX_CHARS,
    RESEED_TURNS_MAX,
    SUMMARY_INPUT_MAX_CHARS,
    Summary,
    fit_turns,
    history_transcript,
    reader_turn,
    reseeded_message,
    routing_applies,
    strip_fences,
    tier_for_turn,
)
from src.agents.plan_first import plan_first_section
from src.api.config import Settings, get_settings
from src.api.handover import stream_handover
from src.api.overview import (
    OVERVIEW_MAX_TOKENS,
    OVERVIEW_REASONING_EFFORT,
    OverviewRequest,
    OverviewResponse,
    OverviewUnanswered,
    cache_key,
    generate_overview,
    overview_caches,
)
from src.api.routers.health import compute_community_health
from src.api.security import (
    AuthScope,
    ByokCredential,
    RequireAdminAuth,
    RequireAuth,
    RequireScopedAuth,
    anthropic_key_header,
    openrouter_key_header,
    resolve_byok,
)
from src.api.tool_results import (
    ClientToolResult,
    PendingClientCall,
    PlanDecision,
    build_history_tool_message,
    build_live_tool_message,
    build_plan_tool_message,
    build_unanswered_tool_message,
    scrub_stored_images,
)
from src.api.turn_outcome import (
    ModelRuns,
    ReplyProblem,
    current_turn,
    error_body,
    error_event,
    reply_problem,
    warning_event,
)
from src.assistants import registry
from src.assistants.community import CommunityAssistant, referral_link
from src.assistants.community import PageContext as AgentPageContext
from src.assistants.registry import AssistantInfo
from src.core.config.community import (
    GET_PROCEDURE_TOOL_NAME,
    MAX_DECLARED_CLIENT_TOOLS,
    PROPOSE_PLAN_TOOL_NAME,
    START_ANALYSIS_TOOL_NAME,
    ClientToolConfig,
    ClientToolRuntime,
    CommunityConfig,
    LauncherOffsetPx,
    LauncherSizePx,
    RuntimeConfig,
    Tier,
    WidgetConfig,
)
from src.core.config.deployment import current_deployment
from src.core.config.runtime_lock import (
    RuntimeLockError,
    RuntimeLockOverlay,
    load_runtime_lock,
    runtime_wheel,
)
from src.core.limits import MAX_BROWSER_RUNS_PER_REPLY
from src.core.services.anthropic_llm import OFFERED_MODELS, create_anthropic_llm, normalize_model
from src.core.services.anthropic_models import (
    BEDROCK_MODELS,
    DEFAULT_MODEL,
    OPENROUTER_MODEL_IDS,
    ProviderName,
    is_bedrock_model,
    openrouter_model_id,
    suggest_another_model,
)
from src.core.services.bedrock_llm import create_bedrock_llm
from src.core.services.litellm_llm import DEFAULT_MODEL as OPENROUTER_DEFAULT_MODEL
from src.core.services.litellm_llm import DEFAULT_PROVIDER as OPENROUTER_DEFAULT_PROVIDER
from src.core.services.litellm_llm import create_openrouter_llm, to_openrouter_model
from src.core.services.model_errors import classify_model_error, exception_text
from src.core.services.stream_retry import RetryState, astream_events_with_retry
from src.knowledge.db import active_mirror_context, get_active_mirror
from src.knowledge.mirror import get_mirror
from src.knowledge.search import FAQResult, get_citation_stats, list_faq_entries
from src.metrics.budget import SpendGate
from src.metrics.cost import COST_BLOCK_THRESHOLD, COST_WARN_THRESHOLD, MODEL_PRICING, estimate_cost
from src.metrics.db import (
    PEER_ROW_MARK,
    RequestLogEntry,
    TokenUsage,
    extract_token_usage,
    extract_tool_names,
    log_request,
    metrics_connection,
    now_iso,
    resolve_cache_creation_tokens,
)
from src.metrics.queries import (
    get_community_summary,
    get_public_community_summary,
    get_public_usage_stats,
    get_quality_metrics,
    get_quality_summary,
    get_usage_stats,
)
from src.metrics.reply_usage import USAGE_FIELD_DESCRIPTION, ReplyUsage, reply_usage
from src.tools.client_tools import client_tools_disabled
from src.tools.peers import (
    ASK_COMMUNITY_TOOL_NAME,
    FINAL_ANSWER_INSTRUCTION,
    PEER_FINAL_MODEL_CALL,
    PEER_RECURSION_LIMIT,
    Peer,
    PeerAnswer,
    PeerAsk,
    PeerCalls,
    PeerSource,
    create_ask_community_tool,
)

logger = logging.getLogger(__name__)

# A wheel's name is its identity (see get_runtime_wheel), so the bytes at a
# given URL never change: cacheable for a year, immutable. The worker
# (workers/osa-worker/index.js, IMMUTABLE) and the browser-harness test server
# (frontend/browser-harness/serve.js) each hold their own copy of this exact
# string, since neither can import Python; a drift test
# (tests/test_api/test_runtime_wheel_cache_control.py) keeps all three equal.
RUNTIME_WHEEL_CACHE_CONTROL = "public, max-age=31536000, immutable"

# ---------------------------------------------------------------------------
# Models (shared across all community routers)
# ---------------------------------------------------------------------------

# Built from OFFERED_MODELS rather than spelled out, so another offered model
# cannot leave this description (which is what /docs and the API reference
# show) out of date. See _select_model for the rule it describes: any offered
# model is allowed from any caller that is authorized to use the platform's
# keys, because the offered models are all priced under the cost block
# threshold and cannot run up an unbounded bill.
MODEL_OVERRIDE_DESCRIPTION = (
    "Optional model override: "
    + ", ".join(f"'{model}'" for model in sorted(OFFERED_MODELS))
    + ", or a legacy alias of one. "
    + ", ".join(f"'{model}'" for model in sorted(BEDROCK_MODELS))
    + " run on the service's own key only: a request carrying your own Anthropic key is "
    "refused for them, while an OpenRouter key runs the same model there. Any other id "
    "requires your own OpenRouter key via the X-OpenRouter-Key header."
)


class ChatMessage(BaseModel):
    """A single chat message."""

    role: Literal["user", "assistant"] = Field(..., description="Message role")
    content: str = Field(..., description="Message content")


# A dataset id as a host page names it, the widget's own rule (isValidDatasetId).
DATASET_ID_PATTERN = r"^[A-Za-z0-9._-]{1,64}$"


class MovedFrom(BaseModel):
    """The context a reader left in this conversation: a dataset, or the search page."""

    model_config = ConfigDict(extra="forbid")

    type: Literal["dataset", "search"] = Field(..., description="What the reader left")
    id: str | None = Field(
        default=None,
        pattern=DATASET_ID_PATTERN,
        description="The dataset id; required for a dataset, absent for search",
    )

    @model_validator(mode="after")
    def dataset_needs_id(self) -> Self:
        """A dataset context needs an id; the search page has none to give."""
        if self.type == "dataset" and self.id is None:
            raise ValueError("moved_from of type 'dataset' needs an id")
        if self.type == "search" and self.id is not None:
            raise ValueError("moved_from of type 'search' takes no id")
        return self


class PriorTurn(BaseModel):
    """One earlier turn of a conversation, as the widget stored it: who said it, and the text."""

    model_config = ConfigDict(extra="forbid")

    role: Literal["user", "assistant"] = Field(..., description="Who said it")
    text: str = Field(
        ...,
        max_length=RESEED_TURN_MAX_CHARS,
        description="What was said: plain text only, no tool result, code or figure",
    )

    @model_validator(mode="after")
    def text_is_not_blank(self) -> Self:
        """A turn with nothing in it carries no context, and a client that sends one is wrong."""
        if not self.text.strip():
            raise ValueError("a prior turn needs text")
        return self


class PageContext(BaseModel):
    """Context about the page where the widget is embedded."""

    url: str | None = Field(
        default=None,
        description="URL of the page where the assistant is embedded",
        max_length=2048,
    )
    title: str | None = Field(
        default=None,
        description="Title of the page where the assistant is embedded",
        max_length=500,
    )
    widget_instructions: str | None = Field(
        default=None,
        description="Per-page instructions for the assistant set by the widget embedder",
        max_length=2000,
    )
    dataset_id: str | None = Field(
        default=None,
        pattern=DATASET_ID_PATTERN,
        description="The dataset the page names with setDataset; sent whether or not the reader shares the page URL",
    )
    moved_from: MovedFrom | None = Field(
        default=None,
        description="Set on the first request after the reader chose to continue a conversation in a new context",
    )
    memory_budget_mb: Literal[256, 512, 1024, 2048] | None = Field(
        default=None,
        description=(
            "How much of the reader's browser memory one step of an analysis may use, in MB; "
            "sent by a widget that runs code in the browser, and stated in the system prompt"
        ),
    )

    @field_validator("url")
    @classmethod
    def validate_url_scheme(cls, url: str | None) -> str | None:
        """Ensure URL has valid scheme if provided."""
        if url is None:
            return url
        if not url.startswith(("http://", "https://")):
            raise ValueError("URL must start with http:// or https://")
        return url


SHARE_USAGE_DESCRIPTION = (
    'False when the reader turned off "Share usage data" in the widget\'s Privacy choices. '
    "The usage row for this request is then written without its conversation id and the "
    "tools it called (tokens, cost, tier and counts are kept, so budgets still add up). "
    "Feedback is unaffected."
)

# The `code` of the 409 a /chat answers when the client expected a live session and the
# server holds none. A sibling of the string `detail`, so a client that reads only
# `detail` still gets text it can show.
SESSION_UNKNOWN_CODE = "session_unknown"
SESSION_UNKNOWN_DETAIL = "The server no longer holds this conversation, so the message was not run."

EXPECT_SESSION_DESCRIPTION = (
    "True from a client that holds the conversation's earlier turns and has stopped "
    "sending them as `prior_turns` because the server confirmed the session. If the server "
    "then holds no live session for `session_id` (restarted, evicted or expired) and the "
    "request has no `prior_turns`, it answers 409 with code `session_unknown` and creates "
    "nothing, instead of silently starting an empty conversation. Needs `session_id`; "
    "`prior_turns` present reseeds as usual. Off by default, so other clients are unaffected."
)


class ChatRequest(BaseModel):
    """Request body for chat endpoint."""

    message: str = Field(..., description="User message", min_length=1)
    session_id: str | None = Field(
        default=None,
        description="Session ID for conversation continuity. If not provided, a new session is created.",
    )
    stream: bool = Field(default=True, description="Whether to stream the response")
    model: str | None = Field(default=None, description=MODEL_OVERRIDE_DESCRIPTION)
    page_context: PageContext | None = Field(
        default=None,
        description="Optional context about the page where the widget is embedded",
    )
    client_tools: list[str] = Field(
        default_factory=list,
        max_length=MAX_DECLARED_CLIENT_TOOLS,
        description=(
            "Names of client-executed tools this caller can actually run. The "
            "assistant binds only tools that are both configured on the community and "
            "declared here, so a caller that declares nothing gets the ordinary "
            "server-only behavior. Declaring is what keeps an old cached widget from "
            "being sent a tool_request it cannot answer, which would hang its reply "
            "rather than fail it."
        ),
    )
    prior_turns: list[PriorTurn] | None = Field(
        default=None,
        max_length=RESEED_TURNS_MAX,
        description=(
            "The conversation so far, oldest first, for a client that cannot tell whether "
            "the server still holds its session. Used only when this request creates the "
            "session (it has no messages yet): the server then starts it from a transcript "
            f"of these turns, whole oldest turns dropped to fit {SUMMARY_INPUT_MAX_CHARS:,} "
            "characters. A session that already exists ignores it, so a live conversation "
            "is never altered."
        ),
    )
    mode: Literal["quick", "analysis"] | None = Field(
        default=None,
        description=(
            "The tier the conversation was last on. Used only together with `prior_turns` "
            "on a request that is routed between a quick and an analysis model, where the "
            "reseeded session starts on it; ignored otherwise."
        ),
    )
    share_usage: bool = Field(default=True, description=SHARE_USAGE_DESCRIPTION)
    expect_session: bool = Field(default=False, description=EXPECT_SESSION_DESCRIPTION)

    @model_validator(mode="after")
    def expectation_needs_a_session(self) -> Self:
        """There is nothing to expect without an id to look up."""
        if self.expect_session and not self.session_id:
            raise ValueError("expect_session needs a session_id")
        return self


class ResumeRequest(BaseModel):
    """Run 2 of a browser-execution turn: the result of a call run 1 asked for.

    `result` is a `PlanDecision` for a `propose_plan` call and a `ClientToolResult` for
    every other; the two shapes share no required field but `call_id`, and each forbids
    extra keys, so a body parses as exactly one of them. `chat_resume` refuses a kind
    that does not match the parked call.
    """

    model_config = ConfigDict(extra="forbid")

    session_id: str = Field(min_length=1, max_length=256)
    result: ClientToolResult | PlanDecision
    model: str | None = Field(default=None, description=MODEL_OVERRIDE_DESCRIPTION)
    page_context: PageContext | None = None
    client_tools: list[str] = Field(default_factory=list, max_length=MAX_DECLARED_CLIENT_TOOLS)
    share_usage: bool = Field(default=True, description=SHARE_USAGE_DESCRIPTION)


class AskRequest(BaseModel):
    """Request body for single question (ask) endpoint."""

    question: str = Field(..., description="Question to ask", min_length=1)
    stream: bool = Field(default=False, description="Whether to stream the response")
    page_context: PageContext | None = Field(
        default=None,
        description="Optional context about the page where the widget is embedded",
    )
    model: str | None = Field(default=None, description=MODEL_OVERRIDE_DESCRIPTION)
    share_usage: bool = Field(default=True, description=SHARE_USAGE_DESCRIPTION)


class ToolCallInfo(BaseModel):
    """Information about a tool call made during response generation."""

    name: str = Field(..., description="Tool name")
    args: dict = Field(default_factory=dict, description="Tool arguments")


class CitationInfo(BaseModel):
    """One inline citation: the [n] marker in the answer, and its source.

    Populated when the model actually cited something: natively on the Anthropic
    path, and through tagged sources on the Bedrock and OpenRouter paths (see
    src/tools/citations.py, src/core/services/tagged_citations.py and
    src/agents/content.py's CitationTracker). Empty whenever the model cited
    nothing, so the field is always present on the response and never lies about
    what was cited.
    """

    marker: int = Field(..., description="The [n] used inline in the answer text")
    source: str = Field(..., description="Stable source identifier, typically a URL")
    title: str = Field(..., description="Human-readable title of the cited source")
    cited_text: str = Field(..., description="The exact span of source text the citation points at")


class ChatResponse(BaseModel):
    """Response body for chat/ask endpoints."""

    session_id: str = Field(..., description="Session ID for follow-up messages")
    message: ChatMessage = Field(..., description="Assistant response")
    tool_calls: list[ToolCallInfo] = Field(
        default_factory=list, description="Tools called during response generation"
    )
    citations: list[CitationInfo] = Field(
        default_factory=list,
        description="Inline citations backing the answer's [n] markers, in marker order",
    )
    request_id: str | None = Field(
        default=None,
        description="Per-request identifier the widget can attach to feedback",
    )
    model: str = Field(
        ...,
        description=(
            "The model that actually answered, after resolving requested/default/"
            "alias/cost-guard substitution. Model substitution is otherwise "
            "invisible to callers, detectable only in server logs."
        ),
    )
    warnings: list[str] = Field(
        default_factory=list,
        description=(
            "Things the caller should know about this reply. Today: the answer was cut "
            "off because the model reached its output limit or the conversation filled "
            "its context window. The streamed endpoint sends the same text as a "
            "`warning` event."
        ),
    )
    usage: ReplyUsage | None = Field(default=None, description=USAGE_FIELD_DESCRIPTION)


class UnansweredReplyResponse(BaseModel):
    """Body of the 502 a request that is not streamed gets when the model wrote no answer.

    The same ids the streamed ``error`` event carries, so a client that retries can tie its
    attempts to the log and to the request's row in the metrics.
    """

    detail: str = Field(..., description="Why there is no answer, as a reader should be told")
    error_id: str = Field(..., description="The id the error's log line carries")
    request_id: str | None = Field(
        default=None, description="Key of the request's row in the metrics"
    )


class AskResponse(BaseModel):
    """Response body for single question endpoint."""

    answer: str = Field(..., description="Assistant's answer")
    tool_calls: list[ToolCallInfo] = Field(
        default_factory=list, description="Tools called during response generation"
    )
    citations: list[CitationInfo] = Field(
        default_factory=list,
        description="Inline citations backing the answer's [n] markers, in marker order",
    )
    request_id: str | None = Field(
        default=None,
        description="Per-request identifier the widget can attach to feedback",
    )
    model: str = Field(
        ...,
        description=(
            "The model that actually answered, after resolving requested/default/"
            "alias/cost-guard substitution. Model substitution is otherwise "
            "invisible to callers, detectable only in server logs."
        ),
    )
    warnings: list[str] = Field(
        default_factory=list,
        description=(
            "Things the caller should know about this answer. Today: it was cut off "
            "because the model reached its output limit or the conversation filled its "
            "context window. The streamed endpoint sends the same text as a `warning` "
            "event."
        ),
    )
    usage: ReplyUsage | None = Field(default=None, description=USAGE_FIELD_DESCRIPTION)


class SessionInfo(BaseModel):
    """Information about a chat session."""

    session_id: str = Field(..., description="Unique session identifier", min_length=1)
    community_id: str = Field(..., description="Community this session belongs to", min_length=1)
    message_count: int = Field(..., description="Number of messages in session", ge=0)
    created_at: str = Field(..., description="ISO timestamp when session was created")
    last_active: str = Field(..., description="ISO timestamp of last activity")


class DatasetQuestionResponse(BaseModel):
    """A dataset-page question template, as the widget fills it."""

    text: str = Field(
        ..., description="The question, with {dataset_id}, {subject} or {task} blanks"
    )
    needs_zarr: bool = Field(..., description="Shown only when the dataset has a Zarr copy")


class CenterStartCapabilityResponse(BaseModel):
    """One card of the center-stage dialog's start screen."""

    title: str = Field(..., description="The card's heading")
    text: str = Field(..., description="One or two sentences under the heading")


class CenterStartResponse(BaseModel):
    """The center-stage dialog's start screen copy, as the widget draws it."""

    capabilities: list[CenterStartCapabilityResponse] = Field(
        default_factory=list, description="Up to three cards: what the assistant can do"
    )
    note: str | None = Field(default=None, description="A line in the start screen's footer")


class AnalysisDocsResponse(BaseModel):
    """A docs page the widget links from its start screen and its Settings."""

    title: str = Field(..., description="The link's text in Settings")
    url: str = Field(..., description="An https URL, opened in a new tab")


class WidgetConfigResponse(BaseModel):
    """Widget display configuration returned to the frontend."""

    title: str = Field(..., description="Widget header title", min_length=1)
    initial_message: str | None = Field(default=None, description="Greeting message on open")
    placeholder: str = Field(..., description="Input placeholder text")
    suggested_questions: list[str] = Field(
        default_factory=list, description="Clickable suggestion buttons"
    )
    dataset_suggested_questions: list[DatasetQuestionResponse] | None = Field(
        default=None,
        description=(
            "Question templates for a page that names a dataset with setDataset, in place "
            "of suggested_questions; omitted when the community sets none"
        ),
    )
    search_paths: list[str] | None = Field(
        default=None,
        description=(
            "Page paths where the reader is searching; the widget gives the conversation "
            "the 'search' context there. Omitted when the community sets none"
        ),
    )
    center_start: CenterStartResponse | None = Field(
        default=None,
        description=(
            "Copy for the center-stage dialog's start screen (capability cards and a "
            "footer note); omitted when the community sets none"
        ),
    )
    analysis_docs: AnalysisDocsResponse | None = Field(
        default=None,
        description=(
            "A docs page linked from the start screen and the widget's Settings, "
            "https only; omitted when the community sets none"
        ),
    )
    privacy_url: str | None = Field(
        default=None,
        description=(
            "The privacy page the widget's Privacy choices dialog links to, https only; "
            "omitted when the community sets none (the widget then links to the platform's)"
        ),
    )
    logo_url: str | None = Field(
        default=None, description="URL for community logo/icon in widget header"
    )
    theme_color: str | None = Field(default=None, description="Primary theme color as hex #RRGGBB")
    user_bubble_color: str | None = Field(
        default=None, description="The reader's own message bubbles, as hex #RRGGBB"
    )
    theme_text_color: str | None = Field(
        default=None,
        description="Text and icons drawn on theme_color surfaces (header, buttons), as hex #RRGGBB",
    )
    accent_color: str | None = Field(
        default=None,
        description="theme_color used as a foreground on the white panel (links, borders), as hex #RRGGBB",
    )
    user_bubble_text_color: str | None = Field(
        default=None, description="Text in the reader's own message bubbles, as hex #RRGGBB"
    )
    launcher: str | None = Field(
        default=None,
        description="The launcher's shape: 'capsule' when set, omitted for the 'bubble' default",
    )
    launcher_label: str | None = Field(
        default=None, description="Tooltip text beside the collapsed launcher"
    )
    launcher_position: Literal["bottom-left"] | None = Field(
        default=None,
        description="'bottom-left' when set, omitted for the 'bottom-right' default",
    )
    launcher_size: LauncherSizePx | None = Field(
        default=None, description="Launcher diameter in px while the panel is closed"
    )
    launcher_open_size: LauncherSizePx | None = Field(
        default=None, description="Launcher diameter in px while the panel is open"
    )
    launcher_offset_x: LauncherOffsetPx | None = Field(
        default=None, description="Launcher distance in px from its side edge of the window"
    )
    launcher_offset_y: LauncherOffsetPx | None = Field(
        default=None, description="Launcher distance in px from the bottom edge of the window"
    )
    launcher_mobile_offset_x: LauncherOffsetPx | None = Field(
        default=None, description="launcher_offset_x at 600px wide and narrower"
    )
    launcher_mobile_offset_y: LauncherOffsetPx | None = Field(
        default=None, description="launcher_offset_y at 600px wide and narrower"
    )
    # Only "auto" is ever sent: resolve() omits the "light" default, and "dark" is a
    # host page's choice (setColorScheme), never a community's.
    color_scheme: Literal["auto"] | None = Field(
        default=None,
        description="'auto' to follow the reader's light or dark setting; omitted for the 'light' default",
    )
    expand: Literal["center", "none"] | None = Field(
        default=None,
        description="What the header's expand button does: 'center' opens the center-stage "
        "dialog, 'none' hides it; omitted for the 'popout' default (a separate window)",
    )


class OfferedModelResponse(BaseModel):
    """A model offered by the platform, for widget model-menu display."""

    id: str = Field(..., description="First-party model identifier")
    label: str = Field(..., description="Human-readable display label")
    platform_only: bool = Field(
        default=False,
        description=(
            "True when only the service's own key can run this model: a request that "
            "carries the caller's own Anthropic key is refused for it. A menu should not "
            "offer it next to such a key."
        ),
    )


class ClientToolInfo(BaseModel):
    """A client tool the widget may be asked to run, as the widget needs to know it.

    `runtime` is carried so the widget declares only the tools it has a runtime
    for. Phase 1's rule is that a caller declares what it can execute; a widget
    that declared every listed name would break that the day a second runtime
    kind is added.
    """

    name: str
    runtime: ClientToolRuntime
    requires_permission: bool


class CommunityConfigResponse(BaseModel):
    """Community configuration information."""

    id: str = Field(..., description="Community identifier")
    name: str = Field(..., description="Community display name")
    description: str = Field(..., description="Community description")
    default_model: str = Field(..., description="Default LLM model for this community")
    default_model_provider: str | None = Field(
        default=None, description="Default provider for model routing"
    )
    offered_models: list[OfferedModelResponse] = Field(
        ..., description="Models the platform offers, for the widget model menu"
    )
    widget: WidgetConfigResponse = Field(
        ..., description="Widget display configuration (title, placeholder, etc.)"
    )
    status: str = Field(..., description="Health status: healthy, degraded, or error")
    client_tools: list[ClientToolInfo] = Field(
        default_factory=list,
        description=(
            "Client tools this community configures, which the widget can offer to run. "
            "Empty when none are configured or the server's kill switch is set, and the "
            "widget loads no runtime at all in that case. get_full_output is not listed: "
            "it is derived, not configured, and bound beside any python tool."
        ),
    )
    runtime: RuntimeConfig | None = Field(
        default=None,
        description=(
            "The execution environment those tools run in, as configured for the deployment "
            "serving this response (one fetch_allow list and one prelude). None "
            "whenever client_tools is empty."
        ),
    )
    runtime_lock: RuntimeLockOverlay | None = Field(
        default=None,
        description=(
            "The Pyodide lock entries the runtime adds to its Pyodide version's own lock, "
            "verified against the wheels this server serves at runtime/{file_name}. None "
            "when the runtime names no lockfile, and whenever client_tools is empty."
        ),
    )

    @field_validator("runtime")
    @classmethod
    def _runtime_is_resolved(cls, value: RuntimeConfig | None) -> RuntimeConfig | None:
        """A per-deployment map never reaches the widget, which reads one list and one
        prelude and, handed a map, would run with no egress and no prelude and say
        nothing (docs/adr/0013-the-chat-follows-its-deployment.md). The one caller
        resolves it first; this makes a caller that forgets a server error instead."""
        python = value.python if value else None
        if python and (isinstance(python.fetch_allow, dict) or isinstance(python.prelude, dict)):
            raise ValueError(
                "runtime is served resolved for one deployment: call "
                "RuntimeConfig.for_deployment(current_deployment()) first"
            )
        return value


class FAQEntryResponse(BaseModel):
    """A single FAQ entry exposed via the public feed."""

    question: str = Field(..., description="Synthesized question")
    answer: str = Field(..., description="Synthesized answer")
    tags: list[str] = Field(default_factory=list, description="Keyword tags")
    category: str = Field(..., description="Entry category (how-to, troubleshooting, etc.)")
    quality_score: float = Field(..., description="LLM quality score (0.0-1.0)")
    message_count: int = Field(..., description="Number of source messages in the thread")
    first_message_date: str = Field(..., description="Date of the first message in the thread")
    thread_url: str = Field(..., description="URL of the source discussion thread")


class FAQFeedResponse(BaseModel):
    """Paginated public FAQ feed for a community."""

    community_id: str = Field(..., description="Community identifier")
    total: int = Field(..., description="Total entries matching the filters")
    limit: int = Field(..., description="Page size used for this response")
    offset: int = Field(..., description="Offset used for this response")
    entries: list[FAQEntryResponse] = Field(default_factory=list, description="FAQ entries")


class CitationsFeedResponse(BaseModel):
    """Public citation dashboard data for a community's canonical papers."""

    community_id: str = Field(..., description="Community identifier")
    total: int = Field(..., description="Total citing papers with a recorded canonical link")
    per_year: dict[str, int] = Field(
        default_factory=dict, description="Citing-paper count per year across all papers"
    )
    by_paper: dict[str, dict[str, int]] = Field(
        default_factory=dict,
        description="Stacked breakdown: canonical DOI -> year -> citing-paper count",
    )
    canonical_dois: list[str] = Field(
        default_factory=list, description="Canonical DOIs tracked for this community"
    )
    labels: dict[str, str] = Field(
        default_factory=dict,
        description="Human-readable labels per canonical DOI (DOI -> label), when configured",
    )


# Matches bare email addresses so they can be stripped from the public feed.
_EMAIL_PATTERN = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def _redact_emails(text: str) -> str:
    """Replace any email address in ``text`` with a redaction marker.

    The FAQ feed is derived from public mailing-list content. The summarizer
    strips most personal data, but a handful of entries still embed addresses
    (mostly vendor support lines). A public JSON feed should not emit raw
    addresses, so they are redacted at serialization time.
    """
    return _EMAIL_PATTERN.sub("[email redacted]", text)


def _faq_result_to_response(entry: FAQResult) -> FAQEntryResponse:
    """Convert a knowledge-layer FAQResult into a public response model."""
    return FAQEntryResponse(
        question=_redact_emails(entry.question),
        answer=_redact_emails(entry.answer),
        tags=[_redact_emails(tag) for tag in entry.tags],
        category=entry.category,
        quality_score=entry.quality_score,
        message_count=entry.message_count,
        first_message_date=entry.first_message_date,
        thread_url=entry.thread_url,
    )


# ---------------------------------------------------------------------------
# Session Management (In-Memory, per-community isolation)
# ---------------------------------------------------------------------------

# Session limits and constraints
MAX_SESSIONS_PER_COMMUNITY = 1000  # Prevent memory exhaustion
SESSION_TTL_HOURS = 24  # Auto-delete inactive sessions after 24h

# A turn used to be two messages, one human and one assistant. A turn that runs code in
# the browser is three or four: the human message, the assistant message carrying the
# tool call, the tool result, and the assistant's reply to it. At the old cap of 100 a
# session that used the browser reached the ceiling in roughly 25 real turns, which is
# well inside a working session. Raised to keep the same conversational length available
# whether or not a community runs code. The token budget in `_prepare_messages` is what
# bounds context; this bounds memory.
MAX_MESSAGES_PER_SESSION = 300

MAX_MESSAGE_LENGTH = 10000  # Max characters per message a PERSON sends

#: Max characters of one model reply kept in a session. A person's 10,000 does not fit what
#: a model writes: a reply cut off at Bedrock's 16,000-token output limit is about 64,000
#: characters of ordinary text. Refusing to store such a reply threw away an answer that was
#: already paid for, and in a text-bound cut-off lost the warning that explains it. This
#: bounds memory; the model's own output limit is what bounds the reply.
MAX_ASSISTANT_MESSAGE_LENGTH = 100000

#: How long one turn may hold a session before a later turn assumes it was abandoned.
#: Generous, because a turn spans a model response and any server tool calls it makes,
#: and the cost of being wrong in the strict direction is refusing a legitimate turn.
TURN_CLAIM_TTL_SECONDS = 300


def _trim_preserving_tool_turns(messages: Sequence[BaseMessage], limit: int) -> list[BaseMessage]:
    """Drop the oldest messages without ever orphaning a tool call or its result.

    Cutting at an arbitrary index is what makes this subtle. An assistant message
    carrying `tool_calls` and the tool results answering it are one indivisible unit to
    the provider: a result whose call is gone, or a call whose result is gone, is
    rejected outright rather than ignored. So the cut advances forward to the next human
    message, which is the only index where no tool round trip is in flight.

    If no such boundary exists after the naive cut, the whole list is kept. Exceeding a
    memory cap is recoverable; sending a message list the provider refuses is not.
    """
    if len(messages) <= limit:
        return list(messages)

    start = len(messages) - limit
    while start < len(messages) and not isinstance(messages[start], HumanMessage):
        start += 1

    if start >= len(messages):
        logger.warning(
            "Session history is %d messages, over the %d cap, but holds no turn "
            "boundary to cut at; keeping it whole rather than orphaning a tool call.",
            len(messages),
            limit,
            extra={"reason": "no_turn_boundary", "message_count": len(messages), "limit": limit},
        )
        return list(messages)

    return list(messages[start:])


class Reseed(NamedTuple):
    """What a session reseeded from a client transcript started from.

    `stored` is the one message the history holds (framing, transcript and the reader's
    message); `turns` are the earlier turns inside it as messages, and `reader_message` is
    the reader's own words. Later steps that read the history as the reader's words (the
    tier decision, a handover's summary) use the last two, never the framing in `stored`.
    """

    stored: str
    turns: list[BaseMessage]
    reader_message: str


class ChatSession:
    """A chat session with message history.

    Enforces constraints:
    - Max messages per session: 300 (see MAX_MESSAGES_PER_SESSION)
    - Max message length: 10,000 characters for a person's text
      (MAX_MESSAGE_LENGTH), 100,000 for a model's (MAX_ASSISTANT_MESSAGE_LENGTH)
    - Tool results are capped separately by MAX_TOOL_RESULT_LENGTH, because machine
      output is not something a person typed and the smaller cap forbids every real
      figure (issue #422)
    - TTL: 24 hours from last activity

    A session also holds at most one `pending_call`: a browser execution that has been
    requested and not yet answered. See `claim_pending_call` for why the claim is
    deliberately synchronous.
    """

    def __init__(self, session_id: str, community_id: str) -> None:
        self.session_id = session_id
        self.community_id = community_id
        self.messages: list[BaseMessage] = []
        self.created_at = datetime.now(UTC)
        self.last_active = self.created_at
        self.pending_call: PendingClientCall | None = None
        self.turn_started_at: datetime | None = None
        # Which model tier this conversation runs on, for a community that routes between
        # a quick and an analysis model (`src.agents.model_routing`). Starts quick and
        # only ever moves one way: a handover opens a NEW session already in analysis, and
        # a first message that asks for analysis flips its own, so a session never changes
        # model with quick-model thinking blocks in its history (issue #522).
        self.mode: Tier = "quick"
        # Set when the session was started from a transcript the client carried (see
        # `reseed`). The tier decision and a handover read the parts inside the stored
        # message, so a keyword in the transcript is not the reader asking for analysis
        # and the framing is not summarized as if the reader had said it.
        self.reseeded_as: Reseed | None = None
        # Groups the usage-metrics rows of one conversation. It is this session's id until
        # a handover opens the analysis session, which inherits the old session's value,
        # so a conversation that changed sessions is still one conversation in the report.
        self.conversation_id = session_id

    def add_user_message(self, content: str, *, stored: str | None = None) -> None:
        """Add a user message to history.

        `content` is what the person sent and is the text the length limit applies to.
        `stored` is what goes into the history instead, for a message that carries more
        than the person typed (a reseed transcript).

        Raises:
            ValueError: If message exceeds length limit or session at max messages.
        """
        if len(content) > MAX_MESSAGE_LENGTH:
            raise ValueError(f"Message too long ({len(content)} chars). Max: {MAX_MESSAGE_LENGTH}")
        if len(self.messages) >= MAX_MESSAGES_PER_SESSION:
            raise ValueError(
                f"Session has reached max messages ({MAX_MESSAGES_PER_SESSION}). "
                "Start a new session."
            )
        self.messages.append(HumanMessage(content=content if stored is None else stored))
        self.last_active = datetime.now(UTC)

    def reseed(self, prior_turns: Sequence[PriorTurn], message: str) -> None:
        """Start this empty session from the client's transcript and the reader's message.

        One user message, never two in a row: the transcript and `message` are combined
        by `reseeded_message`. The tier is not touched here; the caller sets `mode`.

        Raises:
            ValueError: As `add_user_message`, about `message`.
        """
        kept, dropped = fit_turns(
            [
                (HumanMessage if turn.role == "user" else AIMessage)(
                    content=strip_fences(turn.text)
                )
                for turn in prior_turns
            ]
        )
        transcript = history_transcript(kept, max_chars=SUMMARY_INPUT_MAX_CHARS)
        if transcript and dropped:
            transcript = f"{OMITTED_TURNS_MARKER}\n\n{transcript}"
        seeded = reseeded_message(transcript, message) if transcript else message
        self.add_user_message(message, stored=seeded)
        self.reseeded_as = Reseed(seeded, kept, message)

    def handover_history(self, earlier: Sequence[BaseMessage]) -> list[BaseMessage]:
        """`earlier` (the messages before the reader's latest) as the reader and assistant said them.

        In a reseeded session the first message holds a transcript wrapped in framing; it
        is replaced by the turns it was built from and the reader's own message, so a
        summary is written from what was said and not from the framing.
        """
        seeded = self.reseeded_as
        if seeded and earlier and earlier[0].content == seeded.stored:
            return [*seeded.turns, HumanMessage(content=seeded.reader_message), *earlier[1:]]
        return list(earlier)

    def add_assistant_message(self, content: str) -> None:
        """Add an assistant message to history.

        Raises:
            ValueError: If message exceeds length limit or session at max messages.
        """
        if len(content) > MAX_ASSISTANT_MESSAGE_LENGTH:
            raise ValueError(
                f"Message too long ({len(content)} chars). Max: {MAX_ASSISTANT_MESSAGE_LENGTH}"
            )
        if len(self.messages) >= MAX_MESSAGES_PER_SESSION:
            raise ValueError(
                f"Session has reached max messages ({MAX_MESSAGES_PER_SESSION}). "
                "Start a new session."
            )
        self.messages.append(AIMessage(content=content))
        self.last_active = datetime.now(UTC)

    # -- Browser-executed tool turns ---------------------------------------

    def replace_history(self, messages: Sequence[BaseMessage]) -> None:
        """Adopt the message list a graph run finished with.

        A run that ends on a browser call produces more than a final string: the
        assistant message carrying `tool_calls`, any server tool results from the same
        batch, and a refusal for any second browser call. Re-deriving those from the
        stream would mean reassembling what the graph already assembled correctly, so
        the final state is taken whole.

        The cap is enforced by trimming from the FRONT and never between an assistant
        message and the tool results that answer it, because a tool result whose call is
        gone, or a call whose result is gone, is rejected by the provider outright.

        Scrubbed for images before it is kept (`scrub_stored_images`). The graph's own
        state can still carry a LIVE, image-bearing tool message here: a run that parks
        a second browser call was seeded with `initial_messages`, which includes the
        first call's live `build_live_tool_message` result, and a real MCP tool result
        with an image is built directly by LangGraph's `ToolNode` rather than through
        `build_history_tool_message`. Neither of those two sources is a
        `ClientToolResult` this method can hand to `build_history_tool_message` itself,
        so the scrub runs on the adopted messages generically instead.
        """
        adopted = scrub_stored_images(list(messages))
        if len(adopted) > MAX_MESSAGES_PER_SESSION:
            adopted = _trim_preserving_tool_turns(adopted, MAX_MESSAGES_PER_SESSION)
        self.messages = adopted
        self.last_active = datetime.now(UTC)

    def begin_turn(self) -> bool:
        """Claim this session for one turn, or report that another already holds it.

        Two turns on one session interleave badly and silently. Each copies the message
        list, runs, and writes the whole list back, so whichever finishes last discards
        the other's messages entirely, along with any browser call the discarded turn
        had parked. Nothing raises; the conversation just loses a turn.

        Synchronous for the same reason `claim_pending_call` is: the session store has
        no locking, and a check-then-set with no `await` between the two cannot
        interleave under asyncio.

        The claim goes stale on its own. A generator that is never closed, which a
        dropped connection can cause, would otherwise wedge the session until its
        24-hour TTL, trading a rare lost turn for a permanently broken conversation.
        """
        now = datetime.now(UTC)
        if self.turn_started_at is not None:
            age = (now - self.turn_started_at).total_seconds()
            if age < TURN_CLAIM_TTL_SECONDS:
                return False
            logger.warning(
                "Session %s held a turn claim for %.0fs; treating it as abandoned",
                self.session_id,
                age,
                extra={"session_id": self.session_id, "reason": "stale_turn_claim"},
            )
        self.turn_started_at = now
        return True

    def end_turn(self) -> None:
        self.turn_started_at = None

    def set_pending_call(self, call: PendingClientCall) -> None:
        """Park a browser call, refusing to silently replace an unanswered one.

        A session holds at most one pending call, which the scalar field expresses.
        What the field cannot express is that an occupied slot must not be overwritten,
        and that is the dangerous half: clobbering leaves the first `call_id` referenced
        by an assistant message in stored history with nothing that will ever answer it,
        which the provider rejects on every later turn. There is no error today because
        the only two callers happen to clear the slot first.

        So the guard lives here rather than in the discipline of its call sites. A third
        entry point is exactly the thing that would get this wrong, and it would get it
        wrong silently.
        """
        if self.pending_call is not None and self.pending_call.call_id != call.call_id:
            self.abandon_pending_call("it was replaced by a newer browser call")
        self.pending_call = call
        self.last_active = datetime.now(UTC)

    def claim_pending_call(self, call_id: str) -> PendingClientCall | None:
        """Take the outstanding call named by `call_id`, or return None.

        DELIBERATELY SYNCHRONOUS, and it must stay that way. The session store is a
        plain module-global dict with no locking anywhere, so the only thing keeping a
        check-then-clear atomic is that no `await` appears between them: under asyncio a
        coroutine cannot be preempted mid-body. Making this `async` for symmetry with
        its callers would reintroduce a window in which the same result is accepted
        twice, and accepting once is the whole of the idempotency this transport needs
        in exchange for having no checkpointer.

        Returning None covers all three refusals a caller must treat alike: no call is
        outstanding, a different call is outstanding, or the call expired. The caller
        answers 409 and does not say which, because the distinction is only useful to
        someone guessing.
        """
        pending = self.pending_call
        if pending is None:
            logger.info(
                "Browser result refused for session %s: no call is outstanding",
                self.session_id,
                extra={"session_id": self.session_id, "reason": "none_outstanding"},
            )
            return None
        if pending.is_expired():
            # Repair rather than merely refuse. Leaving a stale call parked would keep
            # the unanswered tool_call in history, and that is what makes a session
            # unusable, so the expiry path has to clear it here too.
            #
            # Logged at warning because this is the reliability signal for a feature
            # with no checkpointer: without it there is no way to measure how often
            # browser calls are timing out rather than being answered.
            logger.warning(
                "Browser call %s on session %s expired before it was answered",
                pending.call_id,
                self.session_id,
                extra={"session_id": self.session_id, "reason": "expired"},
            )
            self.abandon_pending_call("it was not answered in time")
            return None
        if pending.call_id != call_id:
            logger.info(
                "Browser result refused for session %s: a different call is outstanding",
                self.session_id,
                extra={"session_id": self.session_id, "reason": "id_mismatch"},
            )
            return None
        self.pending_call = None
        return pending

    def abandon_pending_call(self, reason: str) -> bool:
        """Close out an unanswered browser call so the history stays valid.

        Called when the person moves on instead of answering, and when the call ages
        out. Without it the session holds an assistant message with `tool_calls` and no
        matching result, which the provider rejects, so every later turn fails rather
        than just the abandoned one.

        Returns whether there was anything to abandon.
        """
        pending = self.pending_call
        if pending is None:
            return False
        self.pending_call = None
        self.messages.append(
            build_unanswered_tool_message(pending.call_id, reason, tool=pending.tool)
        )
        self.last_active = datetime.now(UTC)
        return True

    def is_expired(self) -> bool:
        """Check if session has exceeded TTL."""
        age_hours = (datetime.now(UTC) - self.last_active).total_seconds() / 3600
        return age_hours > SESSION_TTL_HOURS

    def to_info(self) -> SessionInfo:
        """Convert to SessionInfo model."""
        return SessionInfo(
            session_id=self.session_id,
            community_id=self.community_id,
            message_count=len(self.messages),
            created_at=self.created_at.isoformat(),
            last_active=self.last_active.isoformat(),
        )


# Global session store: {community_id: {session_id: ChatSession}}
_community_sessions: dict[str, dict[str, ChatSession]] = {}


def _get_session_store(community_id: str) -> dict[str, ChatSession]:
    """Get or create session store for a community."""
    if community_id not in _community_sessions:
        _community_sessions[community_id] = {}
    return _community_sessions[community_id]


def _evict_expired_sessions(community_id: str) -> int:
    """Remove expired sessions from store. Returns count of evicted sessions."""
    store = _get_session_store(community_id)
    expired = [sid for sid, session in store.items() if session.is_expired()]
    for sid in expired:
        del store[sid]
    if expired:
        logger.info("Evicted %d expired sessions from community %s", len(expired), community_id)
    return len(expired)


def _evict_lru_session(community_id: str) -> None:
    """Remove the least-recently-used session, preferring one with nothing in flight.

    A session waiting on a browser call is mid-turn, and evicting it destroys work that
    is running on someone's machine right now: their `/chat/resume` then gets a bare 404
    with no way back, and the code they were shown is simply gone. The pending-call TTL
    is deliberately generous precisely because a person may take minutes to read code
    before approving it, and `last_active` does not move while they read, so a parked
    session is exactly the one a naive least-recently-used rule picks first.

    So parked sessions are evicted only when every session in the store is parked. That
    is a real possibility rather than a theoretical one, so it has to remain possible;
    it is just the last resort rather than the first choice. The design note lists this
    as a Phase 0 prerequisite ("session eviction can drop a parked call").
    """
    store = _get_session_store(community_id)
    if not store:
        return

    idle = [sid for sid, session in store.items() if session.pending_call is None]
    candidates = idle or list(store.keys())
    lru_id = min(candidates, key=lambda sid: store[sid].last_active)
    had_pending = store[lru_id].pending_call is not None
    del store[lru_id]

    logger.warning(
        "Evicted LRU session %s from community %s (limit: %d, had a parked browser call: %s)",
        lru_id,
        community_id,
        MAX_SESSIONS_PER_COMMUNITY,
        had_pending,
        extra={"community_id": community_id, "evicted_with_pending_call": had_pending},
    )


def get_or_create_session(community_id: str, session_id: str | None) -> ChatSession:
    """Get existing session or create a new one.

    Enforces session limits:
    - Evicts expired sessions (TTL)
    - Evicts LRU session if at capacity
    - Max sessions per community: 1000
    """
    store = _get_session_store(community_id)

    # Try to get existing session
    if session_id and session_id in store:
        session = store[session_id]
        # Check if expired
        if session.is_expired():
            del store[session_id]
            logger.info("Removed expired session %s", session_id)
        else:
            return session

    # Evict expired sessions before creating new one
    _evict_expired_sessions(community_id)

    # If at capacity, evict LRU
    if len(store) >= MAX_SESSIONS_PER_COMMUNITY:
        _evict_lru_session(community_id)

    # Create new session
    new_id = session_id or str(uuid.uuid4())
    session = ChatSession(new_id, community_id)
    store[new_id] = session
    return session


def _restore_tier(community_id: str, session: ChatSession, body: ChatRequest) -> None:
    """Put a reseeded session back on the tier the conversation was on.

    The widget sends the tier of the last reply it showed. It is used only where the
    request is routed (`routing_applies`), because only there does a session's tier mean
    anything; elsewhere it is ignored. Setting `session.mode` before the turn is what
    keeps the turn on that tier: an analysis session is not "handing over", so no
    handover runs and no summary is asked for.
    """
    if body.mode is None:
        return
    info = registry.get(community_id)
    config = info.community_config if info else None
    if routing_applies(config, set(body.client_tools), body.model):
        session.mode = body.mode


def get_session(community_id: str, session_id: str) -> ChatSession | None:
    """Get a session by ID, returns None if not found or expired."""
    store = _get_session_store(community_id)
    session = store.get(session_id)
    if session and session.is_expired():
        del store[session_id]
        logger.info("Removed expired session %s", session_id)
        return None
    return session


def delete_session(community_id: str, session_id: str) -> bool:
    """Delete a session. Returns True if deleted, False if not found."""
    store = _get_session_store(community_id)
    if session_id in store:
        del store[session_id]
        return True
    return False


def list_sessions(community_id: str) -> list[ChatSession]:
    """List all active (non-expired) sessions for a community."""
    _evict_expired_sessions(community_id)
    store = _get_session_store(community_id)
    return list(store.values())


# ---------------------------------------------------------------------------
# Assistant Factory
# ---------------------------------------------------------------------------


def _match_wildcard_origin(pattern: str, origin: str) -> bool:
    """Check if an origin matches a wildcard pattern like 'https://*.example.com'.

    Converts '*' to a subdomain-safe regex and uses fullmatch.
    """
    escaped = re.escape(pattern)
    regex = escaped.replace(r"\*", r"[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?")
    return bool(re.fullmatch(regex, origin))


def _is_authorized_origin(origin: str | None, community_id: str) -> bool:
    """Check if Origin header matches allowed CORS origins.

    This determines if a request is coming from an authorized widget embed
    (vs CLI, unauthorized web page, or API client).

    Checks against:
    1. Platform default origins (demo.osc.earth, *-demo.osc.earth)
    2. Community-specific CORS origins from config

    Args:
        origin: Origin header from HTTP request (e.g., "https://hedtags.org")
        community_id: Community identifier

    Returns:
        True if origin matches platform defaults or community's cors_origins.
        Returns False if origin is None (CLI, mobile apps, browser extensions).
    """
    if not origin:
        return False

    # Platform default origins - always allowed for all communities
    platform_exact_origins = [
        "https://demo.osc.earth",
    ]
    platform_wildcard_origins = [
        "https://*-demo.osc.earth",
    ]

    # Check platform exact matches
    if origin in platform_exact_origins:
        return True

    # Check platform wildcard patterns
    for allowed in platform_wildcard_origins:
        if _match_wildcard_origin(allowed, origin):
            return True

    # Check community-specific origins
    community_info = registry.get(community_id)
    if not community_info or not community_info.community_config:
        return False

    cors_origins = community_info.community_config.cors_origins
    if not cors_origins:
        return False

    for allowed in cors_origins:
        if "*" not in allowed:
            if origin == allowed:
                return True
        elif _match_wildcard_origin(allowed, origin):
            return True

    return False


@dataclass(frozen=True)
class ProviderChoice:
    """Resolved LLM provider, API key, and key source for a request.

    Attributes:
        provider: Which LLM backend to build: "anthropic" (Claude, through the
            Anthropic Messages API: on Amazon Bedrock when platform-funded, see
            Settings.claude_backend), "bedrock" (the OpenAI and Qwen models, through
            the Bedrock Converse API), or "openrouter".
        api_key: The key to use, or None to let the provider layer read its
            own server-mode credentials from Settings (only possible for
            "anthropic" and "bedrock": create_anthropic_llm's server mode reads
            the credentials of the backend CLAUDE_BACKEND names, Bedrock's
            AWS_BEARER_TOKEN_BEDROCK by default, rather than sending the request to
            the first-party api.anthropic.com, and create_bedrock_llm reads
            AWS_BEARER_TOKEN_BEDROCK).
        key_source: "byok", "community", or "platform".
    """

    provider: ProviderName
    api_key: str | None
    key_source: Literal["byok", "community", "platform"]

    def __post_init__(self) -> None:
        """Enforce the invariant every current construction site already
        follows (_platform_choice, _resolve_provider): api_key is None only
        for server mode on the Anthropic or Bedrock provider, and every other
        combination carries a non-empty key. Nothing today constructs an out-of-line instance,
        but a future call site that got this wrong would otherwise run on
        the platform's own key with cost enforcement disabled
        (_check_model_cost skips it whenever key_source == "byok", and
        create_anthropic_llm / create_openrouter_llm both treat a falsy key
        as "use server credentials instead")."""
        if self.api_key is None:
            if self.key_source != "platform" or self.provider not in ("anthropic", "bedrock"):
                raise ValueError(
                    "api_key=None is only valid for provider='anthropic' or 'bedrock' with "
                    f"key_source='platform' (server mode); got provider="
                    f"{self.provider!r}, key_source={self.key_source!r}"
                )
        elif not self.api_key:
            raise ValueError("api_key must not be an empty string; use None for server mode")
        if self.provider == "bedrock" and (
            self.api_key is not None or self.key_source != "platform"
        ):
            # The Bedrock models are paid for by the platform's Bedrock key, which
            # create_bedrock_llm reads itself. A caller's key cannot stand in for it, and
            # a choice that said "byok" would spend that token while _check_model_cost
            # skips the model: cost enforcement off for the platform's money.
            raise ValueError(
                "provider='bedrock' is always platform-funded: it needs api_key=None and "
                f"key_source='platform'; got api_key={'set' if self.api_key else None}, "
                f"key_source={self.key_source!r}"
            )

    @property
    def takes_native_blocks(self) -> bool:
        """Whether this path has been shown to accept Anthropic's native content
        blocks, as MCP images and browser figures are. The one place that answers it for
        images; citations use ``cites_sources``, which also covers the tagged path."""
        return self.provider == "anthropic"

    @property
    def tags_citations(self) -> bool:
        """Whether citations come from tagged sources instead of native blocks.

        The Bedrock models reject search_result blocks and OpenRouter's chat API
        has no such block, so the model layer (src.core.services.tagged_citations)
        turns them into tagged text and the model's tags back into citations. Tools
        still return search_result blocks, exactly as on the Anthropic path.
        """
        return self.provider in ("bedrock", "openrouter")

    @property
    def cites_sources(self) -> bool:
        """Whether tools return citable search_result blocks: natively or by tags."""
        return self.takes_native_blocks or self.tags_citations


def _platform_choice(settings: Settings, community_id: str, *, log: bool = True) -> ProviderChoice:
    """Fall back to the platform's own key, preferring Claude.

    When no BYOK or community key applies, an authorized request runs Claude on
    the platform's account (server mode, api_key=None so the provider layer reads
    the credentials of the backend Settings.claude_backend names: Amazon Bedrock by
    default, issue #776). OpenRouter is a fallback only for deployments that cannot
    pay for Claude themselves (``Settings.serves_platform_claude``).

    Args:
        settings: Server settings, for the platform's keys.
        community_id: The community the request is for, named in the error log.
        log: Whether to log what it finds (the OpenRouter fallback, no key at all). False
            for a probe of a request that is routed again for real (see ``_route_request``).

    Raises:
        HTTPException(500): If neither platform key is configured.
    """
    if settings.serves_platform_claude:
        return ProviderChoice(provider="anthropic", api_key=None, key_source="platform")
    key_var = settings.platform_claude_key_var
    if settings.openrouter_api_key:
        # Falling back this far means the Claude backend's key is unset or empty, so
        # platform-funded requests silently leave Claude's backend for OpenRouter. A
        # DEBUG-level default would leave that invisible.
        if log:
            logger.warning(
                "%s is not configured; platform-funded requests are falling back to "
                "OpenRouter and are NOT running Claude on the platform's own account "
                "(CLAUDE_BACKEND=%s). Set %s to fix this.",
                key_var,
                settings.claude_backend,
                key_var,
                extra={"provider": "openrouter", "key_source": "platform"},
            )
        return ProviderChoice(
            provider="openrouter", api_key=settings.openrouter_api_key, key_source="platform"
        )
    # Every platform-funded request to this community fails from here, and the caller
    # only sees a 500: the log is where an operator learns why. On the retired Claude
    # Platform backend a Bedrock key alone does not help, since a Bedrock model is only
    # ever reached from the Anthropic provider.
    if log:
        logger.error(
            "No platform API key is configured for community %s: %s and "
            "OPENROUTER_API_KEY are both unset, so platform-funded requests fail with "
            "HTTP 500.%s",
            community_id,
            key_var,
            f" AWS_BEARER_TOKEN_BEDROCK is set but serves nothing without {key_var}."
            if settings.bedrock_api_key
            else "",
            extra={
                "community_id": community_id,
                "claude_backend": settings.claude_backend,
                "claude_key_configured": False,
                "openrouter_key_configured": False,
                "bedrock_key_configured": bool(settings.bedrock_api_key),
            },
        )
    raise HTTPException(
        status_code=500,
        detail="No API key configured for this community. Please contact support.",
    )


@dataclass(frozen=True)
class CommunityKey:
    """The key a community names to fund its own requests, and whether it is there.

    Attributes:
        provider: "anthropic" or "openrouter", by which env var the community names.
        env_var: The name of the environment variable the key is read from.
        key: The key, or None when that variable is unset or empty.
    """

    provider: Literal["anthropic", "openrouter"]
    env_var: str
    key: str | None


def _community_key(config: CommunityConfig | None) -> CommunityKey | None:
    """The key a community funds itself with, read as ``_resolve_provider`` reads it.

    The Anthropic variable is checked before OpenRouter's, and naming one settles it: a
    community that names an Anthropic variable which is unset goes to the platform's key,
    never on to its OpenRouter variable. The one place that precedence lives, so the
    request, the ``/config`` default and the startup log cannot read it differently.

    Returns:
        The variable the community names first, with its key (None if unset or empty), or
        None when it names neither.
    """
    if config is None:
        return None
    if config.anthropic_api_key_env_var:
        name = config.anthropic_api_key_env_var
        return CommunityKey("anthropic", name, os.getenv(name) or None)
    if config.openrouter_api_key_env_var:
        name = config.openrouter_api_key_env_var
        return CommunityKey("openrouter", name, os.getenv(name) or None)
    return None


def _resolve_provider(
    community_id: str,
    byok: ByokCredential | None,
    origin: str | None,
    *,
    log: bool = True,
) -> ProviderChoice:
    """Resolve which LLM provider, API key, and key source to use.

    **Authorization Logic:**
    1. If BYOK provided → use it (always allowed), for whichever provider
       the caller's header selected (see ``resolve_byok``).
    2. If origin matches community CORS → allow fallback to a community key
       (Anthropic env var checked before OpenRouter's, see ``_community_key``), then
       the platform key.
    3. Otherwise → reject (CLI or unauthorized origin must provide BYOK).

    Args:
        community_id: Community identifier.
        byok: Caller-supplied credential, if any (see ``resolve_byok``).
        origin: Origin header from the HTTP request.
        log: Whether to log the community key it uses or finds missing, and what
            ``_platform_choice`` finds. False for a probe of a request that is routed
            again for real (see ``_route_request``).

    Returns:
        The resolved ProviderChoice.

    Raises:
        HTTPException(403): If origin is not authorized and BYOK is not provided.
        HTTPException(500): If no platform API key is configured and no other key is available.
    """
    # Case 1: BYOK provided - always allowed
    if byok is not None:
        logger.debug(
            "Using BYOK (%s) for community %s",
            byok.provider,
            community_id,
            extra={"community_id": community_id, "key_source": "byok", "provider": byok.provider},
        )
        return ProviderChoice(provider=byok.provider, api_key=byok.key, key_source="byok")

    # Case 2: Check if origin is authorized for platform key usage
    if not _is_authorized_origin(origin, community_id):
        raise HTTPException(
            status_code=403,
            detail=(
                "API key required. Please provide your Anthropic API key via the "
                "X-Anthropic-API-Key header, or your OpenRouter API key via the "
                "X-OpenRouter-Key header. Get an Anthropic key at: "
                "https://platform.claude.com/settings/keys, or an OpenRouter key at: "
                "https://openrouter.ai/keys"
            ),
        )

    # Origin is authorized - allow fallback to community/platform keys
    settings = get_settings()
    community_info = registry.get(community_id)
    community = _community_key(community_info.community_config if community_info else None)

    if community is not None:
        label = "Anthropic" if community.provider == "anthropic" else "OpenRouter"
        if community.key:
            if log:
                logger.info(
                    "Using community-specific %s API key from %s for %s",
                    label,
                    community.env_var,
                    community_id,
                    extra={
                        "community_id": community_id,
                        "key_source": "community",
                        "provider": community.provider,
                        "env_var": community.env_var,
                    },
                )
            return ProviderChoice(
                provider=community.provider, api_key=community.key, key_source="community"
            )
        if log:
            logger.error(
                "Community %s configured to use %s but env var not set, falling back to "
                "the platform key. This may incur unexpected costs. Set the environment "
                "variable to fix this.",
                community_id,
                community.env_var,
                extra={
                    "community_id": community_id,
                    "key_source": "platform",
                    "configured_env_var": community.env_var,
                    "env_var_missing": True,
                    "fallback_to_platform": True,
                    "origin": origin,
                },
            )

    return _platform_choice(settings, community_id, log=log)


def _to_openrouter_model_via_canonical(model: str) -> str | None:
    """Map a model id to its OpenRouter slug, canonicalizing aliases first.

    ``to_openrouter_model`` only recognizes the canonical ids in
    ``OPENROUTER_MODEL_IDS`` (the offered Claude and Bedrock-served models, for
    example "claude-haiku-5-5"), not the class names or legacy aliases in ``MODEL_ALIASES``
    (e.g. "haiku", "claude-haiku-4.5", "claude-sonnet-4.5"). Passing one of those straight to
    ``to_openrouter_model`` returns None and falls through to the emergency
    default -- the exact model-family substitution this migration set out to
    eliminate. Resolving through ``normalize_model`` first fixes that, since
    it knows every alias; a value that is not a recognized Anthropic id at
    all (an existing OpenRouter slug, or garbage) raises ``ValueError``
    there, so the raw value is passed through unchanged to
    ``to_openrouter_model``, which still handles "already a slug" and
    "unmappable" correctly.
    """
    try:
        canonical = normalize_model(model)
    except ValueError:
        canonical = model
    return to_openrouter_model(canonical)


def _same_model(first: str | None, second: str | None) -> bool:
    """Whether two model names are one model, whatever spelling each uses.

    A community names a class ("haiku") or an offered id, the widget may send a legacy
    alias, and a caller may name an OpenRouter slug. A name that ``normalize_model``
    accepts is compared by the model it resolves to; any other pair is compared as written.
    """
    if not first or not second:
        return first == second
    try:
        return normalize_model(first) == normalize_model(second)
    except ValueError:
        return first == second


def _current_slug_for_retired(slug: str) -> str | None:
    """The OpenRouter slug that a retired Claude slug runs today, else None.

    ``anthropic/claude-haiku-4.5`` names a model whose class has moved on (ADR 0016).
    Run as written, OpenRouter would answer with the retired model while the config
    endpoint reports the current id, so the slug is mapped to the current one. None when
    the slug already is the current one, or is not an offered model's.
    """
    try:
        current = to_openrouter_model(normalize_model(slug))
    except ValueError:
        return None
    return current if current and current != slug else None


def _select_model(
    community_info: AssistantInfo,
    requested_model: str | None,
    provider: ProviderName,
    has_byok: bool,
    *,
    log: bool = True,
    tier: Tier | None = None,
) -> tuple[str, str | None]:
    """Select the model (and, on OpenRouter, its provider-routing hint).

    A routed turn's ``tier`` stands in for the community's default model (see
    ``_configured_default``); a caller-named ``requested_model`` is never combined with one,
    because a request that names a model is not routed.

    **Anthropic:** the requested model, or else the community/platform
    default, is normalized against the offered models (see
    ``normalize_model``). An id that is not offered is rejected with 400
    regardless of key source, since the platform only ever runs the offered
    models; there is no cost-abuse risk in letting any request pick one,
    because each is priced under the cost block threshold. The offered models
    include the Bedrock-served ones; ``_route_request`` moves a request that
    picked one of those onto the Bedrock provider. ``default_model_provider``
    is ignored here: it is OpenRouter-only routing.

    **OpenRouter** (reached via BYOK, a community's own funded OpenRouter key, or
    the platform's when it cannot pay for Claude, see ``_resolve_provider``
    and ``_platform_choice``): a custom model requires
    BYOK, otherwise the community or platform default (and its
    provider-routing hint) is used.

    Args:
        community_info: Community information from registry.
        requested_model: User-requested model from the request body.
        provider: The provider resolved by ``_resolve_provider``.
        has_byok: Whether the caller provided their own API key.
        log: Whether to log a configured default that cannot be served. False for a
            probe of a request that is routed again for real (see ``_route_request``).
        tier: The routed turn's model tier, or None when the request is not routed.

    Returns:
        Tuple of (model, provider_routing_hint). The routing hint is always
        None on the Anthropic path.

    Raises:
        HTTPException(400): On the Anthropic path, if the resolved model is
            not one of the offered models.
        HTTPException(403): On the OpenRouter path, if a custom model is
            requested without BYOK.
    """
    # The community's default model, else the platform's
    default_model, default_provider = _configured_default(community_info, get_settings(), tier)

    if provider in ("anthropic", "bedrock"):
        try:
            resolved_model = normalize_model(requested_model or default_model)
        except ValueError as e:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"{e} Provide your own OpenRouter API key via the X-OpenRouter-Key "
                    "header to use other models."
                ),
            ) from e
        return (resolved_model, None)

    # OpenRouter path: if user requests a custom model, require BYOK
    if requested_model and not _same_model(requested_model, default_model):
        if not has_byok:
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Custom model '{requested_model}' requires your own API key. "
                    "Please provide your OpenRouter API key via the X-OpenRouter-Key header. "
                    "Get your key at: https://openrouter.ai/keys"
                ),
            )
        # User has BYOK, allow custom model. A caller may name an offered
        # model by its first-party id or a legacy alias (e.g.
        # "claude-sonnet-5-5" or "claude-sonnet-4.5", or a class such as "sonnet"), none of which is a
        # valid OpenRouter slug, so map it across; anything else passes
        # through untouched. Provider routing is left to OpenRouter, which
        # auto-selects the Anthropic provider for anthropic/* models.
        return (_to_openrouter_model_via_canonical(requested_model) or requested_model, None)

    if default_model and "/" not in default_model:
        # A community or platform default_model is a bare offered-model id such as
        # "claude-haiku-5-5" or "openai.gpt-6-luna" (or a class name or legacy alias of one), which is
        # not a valid OpenRouter slug. Map it to the same model's OpenRouter slug so a
        # request funded by an OpenRouter key still answers with the model
        # the community chose. Switching to OpenRouter's own default here
        # instead would silently change model family based on which key paid
        # for the request.
        mapped = _to_openrouter_model_via_canonical(default_model)
        if mapped:
            # Provider routing is left to OpenRouter, which auto-selects the
            # Anthropic provider for anthropic/* models.
            return (mapped, None)
        # An unmappable bare id means a default was configured that is
        # neither an offered model (or alias of one) nor an OpenRouter slug.
        # Falling back to the factory default keeps the request serviceable,
        # but it is a misconfiguration worth seeing in the logs, and naming
        # the community is what makes it actionable.
        if log:
            logger.error(
                "Community %s: default model %r is neither an offered model "
                "nor an OpenRouter slug; falling back to %s for this "
                "OpenRouter-funded request",
                community_info.id,
                default_model,
                OPENROUTER_DEFAULT_MODEL,
                extra={"community_id": community_info.id},
            )
        return (OPENROUTER_DEFAULT_MODEL, OPENROUTER_DEFAULT_PROVIDER)

    # A retired slug runs the model its class is today, as the config endpoint reports it.
    current = _current_slug_for_retired(default_model) if default_model else None
    if current:
        return (current, None)
    # Use community or platform default
    return (default_model, default_provider)


def _bedrock_choice(choice: ProviderChoice, model: str, settings: Settings) -> ProviderChoice:
    """Move a request that picked a Bedrock model onto the Bedrock provider.

    Bedrock models are paid for by the platform's Bedrock key, whoever else holds a
    key, so the request's authorization decides whether it may spend that. A caller's
    own Anthropic key (BYOK) is accepted without an origin check, because it pays for
    itself; letting it select a model the platform pays for would hand any caller
    with a plausible-looking key the platform's Bedrock budget.

    Args:
        choice: The provider ``_resolve_provider`` picked (Anthropic).
        model: The normalized Bedrock model id the request selected.
        settings: Server settings, for the Bedrock key.

    Returns:
        A platform-funded Bedrock ProviderChoice.

    Raises:
        HTTPException(403): If the caller brought their own Anthropic key.
        HTTPException(400): If this deployment has no Bedrock key configured.
    """
    if choice.key_source == "byok":
        raise HTTPException(
            status_code=403,
            detail=(
                f"Model '{model}' is provided by this service and cannot be used with your "
                "own Anthropic API key. Remove your key to use it, or choose a Claude model."
            ),
        )
    if not settings.bedrock_api_key:
        raise HTTPException(
            status_code=400,
            detail=f"Model '{model}' is not available on this server.",
        )
    return ProviderChoice(provider="bedrock", api_key=None, key_source="platform")


def _funded_provider(settings: Settings, config: CommunityConfig | None) -> ProviderName | None:
    """The provider a request with no caller key of its own resolves to, without raising.

    What ``_resolve_provider`` decides for an authorized origin: the community's own key
    when it names one and that is set (``_community_key``), otherwise the platform's
    (``_platform_choice``: Anthropic before OpenRouter). The startup log, the ``/config``
    default and the model menu ask this instead of deciding from the platform's keys alone,
    which is wrong for a community that funds itself.

    Args:
        settings: Server settings, for the platform's keys.
        config: The community's config, or None for a community that has none.

    Returns:
        "anthropic" or "openrouter", or None when no key can serve the request (it fails
        with HTTP 500).
    """
    community = _community_key(config)
    if community is not None and community.key:
        return community.provider
    if settings.serves_platform_claude:
        return "anthropic"
    if settings.openrouter_api_key:
        return "openrouter"
    return None


def _serves_bedrock_models(settings: Settings, config: CommunityConfig | None = None) -> bool:
    """Whether this deployment can route a request for this community to a Bedrock model.

    Routing moves a request to Bedrock only from the Anthropic provider (see
    ``_route_request``), and a request with no caller key resolves to Anthropic only when
    the community's own Anthropic key or else the platform's is there
    (``_funded_provider``). A deployment with a Bedrock key and an OpenRouter fallback
    would list models it then refuses.
    """
    return bool(settings.bedrock_api_key) and _funded_provider(settings, config) == "anthropic"


def _claude_fallback(settings: Settings) -> str:
    """The Claude model that stands in for a Bedrock default that cannot be served.

    The deployment's own default when that is a Claude model, else the platform-wide
    default. Settings has already refused a default_model that is not offered.
    """
    candidate = normalize_model(settings.default_model)
    return DEFAULT_MODEL if is_bedrock_model(candidate) else candidate


BedrockDefaultOutcome = Literal["bedrock", "openrouter", "claude_fallback", "unavailable"]


def _bedrock_default_outcome(
    settings: Settings, config: CommunityConfig | None = None
) -> BedrockDefaultOutcome:
    """What a request with no caller key and no model named does with a Bedrock default.

    The same decisions ``_resolve_provider`` and ``_route_request`` make, read off the
    keys the request would use (``_funded_provider``): the community's own when it names
    one and that is set, else the platform's. "bedrock" when Bedrock serves it
    (``_serves_bedrock_models``); "claude_fallback" when the key is an Anthropic one but
    the request cannot have Bedrock (no Bedrock key), so it runs ``_claude_fallback``;
    "openrouter" when the key is an OpenRouter one, where the model runs under its slug
    whatever the Bedrock key; "unavailable" when no key can serve the request at all
    (HTTP 500).

    Args:
        settings: Server settings, for the platform's keys.
        config: The community's config, for a key of its own. None reads the platform's
            keys alone, which is all a community that funds no requests itself has.
    """
    provider = _funded_provider(settings, config)
    if provider == "anthropic":
        return "bedrock" if settings.bedrock_api_key else "claude_fallback"
    if provider == "openrouter":
        return "openrouter"
    return "unavailable"


def _configured_default(
    info: AssistantInfo, settings: Settings, tier: Tier | None = None
) -> tuple[str, str | None]:
    """A community's default model and OpenRouter routing hint: its own, else the platform's.

    A routed turn's `tier` picks the community's quick or analysis model in place of its
    default. It is threaded down here rather than passed as the request's `requested_model`
    because a caller-named model other than the default is a 403 on OpenRouter without a
    key of the caller's own, and a tier is the community's choice, not the caller's. The
    OpenRouter routing hint belongs to the default model, so a tier's model has none.
    """
    config = info.community_config
    if tier and config and config.quick_model and config.analysis_model:
        return (config.quick_model if tier == "quick" else config.analysis_model, None)
    if info.community_config and info.community_config.default_model:
        return (
            info.community_config.default_model,
            info.community_config.default_model_provider,
        )
    return settings.default_model, settings.default_model_provider


def _effective_default(info: AssistantInfo, settings: Settings) -> tuple[str, str | None]:
    """The default model this deployment actually runs for a community, and its hint.

    What the community configures, unless that is a Bedrock model nothing on this
    deployment can run, in which case ``_claude_fallback`` with no routing hint: the
    community's hint is for the model it named, the platform's is an OpenRouter upstream
    host that means nothing next to a Claude model, and a request for a bare Claude id
    carries none (see ``_select_model``). What the widget shows as the community default
    has to be what a request runs, and the model menu already leaves out the models the
    server cannot run.
    """
    default_model, default_provider = _configured_default(info, settings)
    if is_bedrock_model(default_model) and _bedrock_default_outcome(
        settings, info.community_config
    ) in ("claude_fallback", "unavailable"):
        return _claude_fallback(settings), None
    return default_model, default_provider


def log_unserved_bedrock_defaults(settings: Settings | None = None) -> list[str]:
    """At startup, log each community whose Bedrock default this deployment cannot serve.

    Without the keys, the request runs the deployment's Claude default instead of the
    model the community chose, and the only signal was a log line per request, after the
    bill had started.
    One record per community, at ERROR when requests run Claude or fail, and WARNING
    when they run the model through OpenRouter (which works, and is warned about on
    every such request too). Every record names the keys that serve the model from
    Bedrock: ``AWS_BEARER_TOKEN_BEDROCK`` (and on the retired Claude Platform backend
    ``ANTHROPIC_API_KEY`` too, ``Settings.platform_claude_key_var``), or for a community
    that funds itself with a key of its own (``anthropic_api_key_env_var`` or
    ``openrouter_api_key_env_var``, set), the one it needs instead. Each community is
    judged on the key its requests use, the same one ``_resolve_provider`` picks.

    Args:
        settings: The deployment's settings. Defaults to ``get_settings()``.

    Returns:
        The ids of the communities logged.
    """
    settings = settings or get_settings()
    logged: list[str] = []
    for info in registry.list_all():
        default_model, _ = _configured_default(info, settings)
        if default_model is None or not is_bedrock_model(default_model):
            continue
        outcome = _bedrock_default_outcome(settings, info.community_config)
        if outcome == "bedrock":
            continue
        model = normalize_model(default_model)
        own = _community_key(info.community_config)
        own = own if own is not None and own.key else None
        if own is None:
            subject = "every platform-funded request"
            needs = (
                "It needs AWS_BEARER_TOKEN_BEDROCK."
                if settings.platform_claude_key_var == "AWS_BEARER_TOKEN_BEDROCK"
                else f"It needs both AWS_BEARER_TOKEN_BEDROCK and {settings.platform_claude_key_var}."
            )
        else:
            subject = f"every request funded by its own key ({own.env_var})"
            needs = (
                "It needs AWS_BEARER_TOKEN_BEDROCK."
                if own.provider == "anthropic"
                else "It needs AWS_BEARER_TOKEN_BEDROCK, and to fund itself with an Anthropic "
                "key (anthropic_api_key_env_var) instead of an OpenRouter one."
            )
        if outcome == "claude_fallback":
            level = logging.ERROR
            consequence = (
                f"{subject} runs {_claude_fallback(settings)} instead, at several times the price"
            )
        elif outcome == "openrouter":
            level = logging.WARNING
            because = (
                f"{settings.platform_claude_key_var} is unset, so platform-funded requests"
                if own is None
                else f"{own.env_var} is an OpenRouter key, so its requests"
            )
            consequence = (
                f"{because} go to OpenRouter and run it there as "
                f"{OPENROUTER_MODEL_IDS.get(model, model)}"
            )
        else:
            level = logging.ERROR
            consequence = (
                f"no platform key is set ({settings.platform_claude_key_var}, "
                "OPENROUTER_API_KEY), so every platform-funded request fails with HTTP 500"
            )
        logger.log(
            level,
            "Community %s defaults to %s, which is served from Amazon Bedrock, and this "
            "deployment cannot serve it: %s. %s",
            info.id,
            model,
            consequence,
            needs,
            extra={"community_id": info.id, "model": model, "outcome": outcome},
        )
        logged.append(info.id)
    return logged


def _offered_model_id(provider: ProviderName, model: str) -> str | None:
    """The ``OFFERED_MODELS`` id a provider's model id stands for, or None if unknown.

    The Anthropic and Bedrock providers are handed the offered id itself; OpenRouter is
    handed a slug (``openai/gpt-6-luna``), which maps back to ``openai.gpt-6-luna``, or
    to None when the slug is a caller's own choice.
    """
    return openrouter_model_id(model) if provider == "openrouter" else model


@dataclass(frozen=True)
class RequestRoute:
    """Where one request goes: its provider, the model it runs, and which offered model that is.

    Attributes:
        choice: The provider, key and key source.
        model: The id handed to the provider: an offered model id on the Anthropic and
            Bedrock providers, an OpenRouter slug on OpenRouter.
        provider_hint: OpenRouter's upstream-host routing hint. Only OpenRouter has one.
        offered_model_id: The ``OFFERED_MODELS`` id ``model`` stands for, which is what
            per-model prompt notes and the community's ``model_instructions`` are keyed
            by: ``model`` itself on the Anthropic and Bedrock providers, the model an
            OpenRouter slug maps back to (``openai/gpt-6-luna`` is ``openai.gpt-6-luna``)
            on OpenRouter, and None for a slug OSA does not know (a caller's own choice).
    """

    choice: ProviderChoice
    model: str
    provider_hint: str | None
    offered_model_id: str | None

    def __post_init__(self) -> None:
        """Refuse a route whose parts contradict each other.

        ``_route_request`` builds every route from the same three decisions, so these
        hold today; a construction that broke one would run a model on a provider that
        cannot serve it (a Bedrock model on the Anthropic endpoint, a Claude slug on
        Bedrock) or drop the notes of the model it runs.
        """
        provider = self.choice.provider
        if self.provider_hint is not None and provider != "openrouter":
            raise ValueError(
                f"provider_hint={self.provider_hint!r} is OpenRouter's routing hint; "
                f"the {provider!r} provider has none"
            )
        if is_bedrock_model(self.model) != (provider == "bedrock"):
            raise ValueError(
                f"model {self.model!r} and provider {provider!r} disagree: a Bedrock model "
                "runs on the bedrock provider, and nothing else does"
            )
        expected = _offered_model_id(provider, self.model)
        if self.offered_model_id != expected:
            raise ValueError(
                f"offered_model_id={self.offered_model_id!r} is not the offered model "
                f"{self.model!r} stands for on {provider!r} ({expected!r})"
            )


def _log_bedrock_fallback(
    community_id: str,
    model: str,
    fallback: str,
    choice: ProviderChoice,
    settings: Settings,
) -> None:
    """Say that a community's Bedrock default was replaced by a Claude model, and why.

    ERROR when the deployment itself cannot serve the model (no Bedrock key): every
    platform-funded request to the community runs the pricier Claude model until it is
    fixed, which is the misconfiguration worth paging on. WARNING when the cause is the
    caller's own key and no model named, which is ordinary (every CLI request) and would
    otherwise bury the ERROR above.
    """
    deployment_cannot = not settings.bedrock_api_key
    logger.log(
        logging.ERROR if deployment_cannot else logging.WARNING,
        "Community %s: default model %r cannot serve this request (%s); running %s instead",
        community_id,
        model,
        "this deployment has no AWS_BEARER_TOKEN_BEDROCK"
        if deployment_cannot
        else "the caller's own Anthropic key cannot spend the platform's Bedrock key",
        fallback,
        extra={
            "community_id": community_id,
            "model": model,
            "fallback": fallback,
            "key_source": choice.key_source,
            "cause": "no_bedrock_key" if deployment_cannot else "callers_own_key",
        },
    )


def _route_request(
    community_info: AssistantInfo,
    community_id: str,
    byok: ByokCredential | None,
    origin: str | None,
    requested_model: str | None,
    *,
    log: bool = True,
    tier: Tier | None = None,
) -> RequestRoute:
    """Decide the provider and model for a request, with authorization checks.

    The provider is first chosen by whose key pays (``_resolve_provider``), the
    model by what was asked for (``_select_model``), and then the two are
    reconciled: a Bedrock model needs the Bedrock provider whichever key the
    request carried.

    Args:
        community_info: The community the request is for.
        community_id: Its id.
        byok: The caller's own credential, if any.
        origin: The request's Origin header.
        requested_model: The model the caller named, if any.
        log: Whether to log what routing finds: a community key in use or missing, the
            platform falling back to OpenRouter or having no key, a default that cannot
            be served, a Bedrock default replaced by Claude. A caller that routes the same
            request a second time (``/chat/resume`` probes the route before the stream
            makes it for real) passes False, so the request logs once.
        tier: The routed turn's model tier (``src.agents.model_routing``): the community's
            quick or analysis model runs in place of its default. None for a request that
            is not routed.

    Raises:
        HTTPException: As ``_resolve_provider``, ``_select_model`` and
            ``_bedrock_choice`` do.
    """
    choice = _resolve_provider(community_id, byok, origin, log=log)
    model, provider_hint = _select_model(
        community_info,
        requested_model,
        provider=choice.provider,
        has_byok=choice.key_source == "byok",
        log=log,
        tier=tier,
    )
    if choice.provider == "anthropic" and is_bedrock_model(model):
        settings = get_settings()
        try:
            choice = _bedrock_choice(choice, model, settings)
        except HTTPException:
            if requested_model:
                # The caller named this model: they are told why they cannot have it.
                raise
            # The community's default is a Bedrock model this request cannot use: the
            # caller has their own key, or the deployment has no Bedrock key. Nobody
            # asked for that model, so refusing would take the whole community down for
            # them (the CLI never sends a model). Run a Claude model instead.
            fallback = _claude_fallback(settings)
            if log:
                _log_bedrock_fallback(community_id, model, fallback, choice, settings)
            model = fallback
    # The offered model this is, found once here for everything keyed by offered id.
    return RequestRoute(
        choice=choice,
        model=model,
        provider_hint=provider_hint,
        offered_model_id=_offered_model_id(choice.provider, model),
    )


def _check_model_cost(model: str, key_source: Literal["byok", "community", "platform"]) -> None:
    """Check if a model's cost exceeds platform thresholds.

    Only enforced when using platform or community API keys (not BYOK).
    Logs a warning for moderately expensive models and blocks very expensive ones.

    Args:
        model: Model identifier (e.g., "openai/gpt-4o").
        key_source: One of "byok", "community", or "platform".

    Raises:
        HTTPException(403): If model cost exceeds the block threshold.
    """
    if key_source == "byok":
        return

    pricing = MODEL_PRICING.get(model)
    if pricing is None:
        logger.error(
            "Model %s not in pricing table; blocking on platform/community key. "
            "Add this model to MODEL_PRICING in src/metrics/cost.py.",
            model,
        )
        raise HTTPException(
            status_code=403,
            detail=(
                f"Model '{model}' is not in the approved pricing list and cannot be used "
                "with platform or community keys. To use this model, provide your own "
                "API key via the X-OpenRouter-Key header."
            ),
        )
    input_rate = pricing.input_per_1m

    if input_rate >= COST_BLOCK_THRESHOLD:
        raise HTTPException(
            status_code=403,
            detail=(
                f"Model '{model}' costs ${input_rate:.2f}/1M input tokens, "
                f"which exceeds the platform limit of ${COST_BLOCK_THRESHOLD:.2f}/1M. "
                "To use expensive models, provide your own API key via the "
                "X-OpenRouter-Key header. Get a key at: https://openrouter.ai/keys"
            ),
        )

    if input_rate >= COST_WARN_THRESHOLD:
        logger.warning(
            "Model %s costs $%.2f/1M input tokens (warn threshold: $%.2f)",
            model,
            input_rate,
            COST_WARN_THRESHOLD,
        )


def _derive_user_id(token: str) -> str:
    """Derive a stable user ID from API token for cache optimization.

    Uses PBKDF2 to create a stable, anonymous identifier from the token.
    Each unique token gets its own cache lane in OpenRouter.

    Based on HEDit's implementation for consistency across projects.

    Args:
        token: OpenRouter API token (already a secret, not user password)

    Returns:
        16-character hexadecimal cache ID
    """
    # PBKDF2 is a computationally expensive KDF that satisfies CodeQL
    # Using minimal iterations (1000) since input is already high-entropy
    salt = b"osa-cache-id-v1"
    derived = hashlib.pbkdf2_hmac("sha256", token.encode(), salt, iterations=1000, dklen=8)
    return derived.hex()


def _get_cache_user_id(community_id: str, api_key: str | None, user_id: str | None) -> str:
    """Determine the user_id for prompt caching optimization.

    For BYOK users (bring your own key), we derive a stable hash from their API
    key so they get their own cache lane. If they provide an explicit user_id,
    that takes precedence over the derived ID.

    For platform/widget users (using our API key), we use a consistent user_id
    per community so all users benefit from cached system prompts. This is
    important because the system prompt with preloaded docs is large, and
    caching it across users significantly reduces costs and latency.
    Note: user_id parameter is ignored for platform users to ensure cache sharing.

    Args:
        community_id: The community identifier
        api_key: User's API key if BYOK, None for platform users
        user_id: User-provided user_id (only used for BYOK users; ignored for platform users)

    Returns:
        User ID for OpenRouter sticky routing
    """
    if api_key:
        # BYOK user: use their explicit ID or derive from their API key
        return user_id or _derive_user_id(api_key)
    # Platform/widget user: shared ID per community for prompt caching
    return f"{community_id}_widget"


def _build_chat_model(
    route: RequestRoute,
    community_id: str,
    *,
    byok: ByokCredential | None,
    user_id: str | None,
    reasoning_effort: str | None,
    max_tokens: int | None = None,
) -> BaseChatModel:
    """The bare chat model for a routed request, built by the provider that serves it.

    Shared by ``create_community_assistant`` (which wraps the model in an agent) and the
    endpoints that call a model directly (``/overview``), so the three provider paths and
    their settings live in one place.

    Args:
        route: The provider, key and model ``_route_request`` chose.
        community_id: The community, for the OpenRouter prompt-cache lane.
        byok: The caller's own credential, if any.
        user_id: The ``X-User-ID`` header, for the OpenRouter prompt-cache lane.
        reasoning_effort: The level from the neutral scale, or None for high. Every
            provider path resolves it against the model it actually runs.
        max_tokens: The most tokens to generate, or None for the provider's default.
    """
    settings = get_settings()
    provider_choice = route.choice
    limits: dict[str, Any] = {} if max_tokens is None else {"max_tokens": max_tokens}

    if provider_choice.provider == "anthropic":
        # Prompt caching on this path is handled by the provider layer
        # (CachingChatAnthropic's cache_control breakpoints in
        # src/core/services/anthropic_llm.py), not by a per-user cache
        # lane, so there is no cache_user_id to compute here.
        return create_anthropic_llm(
            model=route.model,
            api_key=provider_choice.api_key,
            temperature=settings.llm_temperature,
            reasoning_effort=reasoning_effort,
            **limits,
        )
    if provider_choice.provider == "bedrock":
        # Automatic prompt caching (Luna) needs nothing from this layer: the
        # provider reports cache reads and writes, and a stable prompt prefix,
        # which the agent already keeps, is what earns the reads.
        return create_bedrock_llm(
            model=route.model,
            temperature=settings.llm_temperature,
            reasoning_effort=reasoning_effort,
            **limits,
        )
    # Determine user_id for prompt caching optimization
    cache_user_id = _get_cache_user_id(community_id, byok.key if byok else None, user_id)
    return create_openrouter_llm(
        model=route.model,
        api_key=provider_choice.api_key,
        temperature=settings.llm_temperature,
        provider=route.provider_hint,
        user_id=cache_user_id,
        reasoning_effort=reasoning_effort,
        **limits,
    )


@dataclass
class AssistantWithMetrics:
    """Community assistant bundled with metadata for metrics logging."""

    assistant: CommunityAssistant
    model: str
    key_source: Literal["byok", "community", "platform"]
    langfuse_config: dict | None = None
    langfuse_trace_id: str | None = None


def _langfuse_trace_metadata(
    community_id: str, user_id: str | None, session_id: str | None
) -> dict[str, Any]:
    """LangChain run metadata the LangFuse callback handler maps onto the trace.

    Lets traces be filtered by community, and grouped by user (``X-User-ID``)
    and by chat session.
    """
    metadata: dict[str, Any] = {"langfuse_tags": [community_id]}
    if user_id:
        metadata["langfuse_user_id"] = user_id
    if session_id:
        metadata["langfuse_session_id"] = session_id
    return metadata


def _start_trace(
    settings: Settings,
    community_id: str,
    user_id: str | None,
    session_id: str | None,
    extra_tags: Sequence[str] = (),
) -> tuple[dict[str, Any] | None, str | None]:
    """The run config that traces one assistant run in LangFuse, and the trace's id.

    (None, None) when LangFuse is not configured or cannot be set up. The caller checks the
    reader's usage-sharing choice first.
    """
    try:
        from src.core.services.llm import get_llm_service
    except ImportError:
        logger.debug("LangFuse tracing not available (module not installed)")
        return None, None
    try:
        llm_service = get_llm_service(settings)
        # LangFuse requires a 32-char lowercase hex trace id. It rejects
        # anything else (such as a community prefix), which leaves the root
        # span unset: every LLM and tool call then becomes its own trace and
        # request_log.langfuse_trace_id matches nothing (issue #515). The
        # community is recorded as a tag instead.
        trace_id = uuid.uuid4().hex
        config = llm_service.get_config_with_tracing(trace_id=trace_id)
        if config.get("callbacks"):
            metadata = _langfuse_trace_metadata(community_id, user_id, session_id)
            metadata["langfuse_tags"].extend(extra_tags)
            config["metadata"] = metadata
            return config, trace_id
    except (AttributeError, ValueError, RuntimeError, OSError, ImportError) as e:
        logger.warning(
            "LangFuse tracing setup failed for %s: %s, continuing without it",
            community_id,
            e,
            exc_info=True,
        )
    return None, None


@dataclass
class PeerSpend:
    """What one peer run has used so far, read off the peer's own events as they come."""

    peer_id: str
    route: RequestRoute
    row_suffix: str
    started: float = field(default_factory=time.monotonic)
    seconds: float | None = None
    status_code: int | None = None
    langfuse_trace_id: str | None = None
    tools_called: list[str] = field(default_factory=list)
    calls_started: int = 0
    model_runs: ModelRuns = field(default_factory=ModelRuns)
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    longest_prompt_tokens: int = 0

    def note(self, event: Any) -> None:
        """Count one event of the peer's graph."""
        kind = event.get("event")
        if kind == "on_chat_model_start":
            self.calls_started += 1
        elif kind == "on_tool_start":
            self.tools_called.append(event.get("name", ""))
        elif kind == "on_chat_model_end":
            data = event.get("data", {})
            input_tokens, output_tokens, cache_read, cache_creation = _extract_token_usage(data)
            self.input_tokens += input_tokens
            self.output_tokens += output_tokens
            self.cache_read_tokens += cache_read
            self.cache_creation_tokens += cache_creation
            self.longest_prompt_tokens = max(self.longest_prompt_tokens, input_tokens)
            self.model_runs.note(data.get("output"))

    @property
    def unreported_calls(self) -> int:
        """Model calls whose tokens are not known: cut off part way (a time limit, a reader
        who left), or finished without saying."""
        return self.calls_started - self.model_runs.runs + self.model_runs.without_usage


#: Whether a community's budget for the day or the month is spent, for the runs that could ask a peer.
_spend_gate = SpendGate()


@dataclass
class PeerLedger:
    """The peers one run of a reply asked: what they spent, and one metrics row for each.

    A handler makes one per run, awaits ``check_budget``, passes it to
    ``create_community_assistant`` (which binds ``ask_community`` only for a caller that has
    one, so no peer runs unaccounted for, and only while ``budget_spent`` is False),
    adds it to the usage it tells the reader, and calls ``calls.stop()`` in its ``finally``,
    so that no peer outlives the run. ``calls`` is the reply's, shared by its runs.

    A peer's row is ``<request id>:peer:<peer id>`` (then ``:2`` for the second time the
    request asks the same one), under the calling community, which pays. When the reader turned
    usage sharing off, nothing kept with the request's id may name the community asked, so the
    row is ``<request id>:peer:1``, then ``:peer:2``, in the order the calls start. The queries that count
    requests leave these rows out (``PEER_ROW_MARK``) and those that add up cost do not. Writing it never
    touches ``request.state.metrics_logged``: the request still owes its own row, which the
    metrics middleware writes when the request is not streamed.
    """

    http_request: Request | None
    community_id: str
    endpoint: str
    stream: bool
    tier: Tier | None = None
    conversation_id: str | None = None
    calls: PeerCalls = field(default_factory=PeerCalls)
    spends: list[PeerSpend] = field(default_factory=list)
    budget_spent: bool = False
    _request_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    _times_asked: dict[str, int] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.http_request is None:
            return
        state = self.http_request.state
        self._request_id = getattr(state, "request_id", None) or self._request_id
        # Kept on the request, since a handover answers one request with two runs, each
        # with a ledger of its own, and their rows must not share an id.
        if not hasattr(state, "peer_times_asked"):
            state.peer_times_asked = self._times_asked
        self._times_asked = state.peer_times_asked

    async def check_budget(self, byok: ByokCredential | None) -> None:
        """Set ``budget_spent``, once, before the run's assistant is built.

        A run that crosses the limit later finishes. A request on the caller's own key does
        not spend the community's budget and is not checked, and with the setting off there
        is no tool to withhold, so nothing is read.
        """
        if byok is not None or not get_settings().ask_community_enabled:
            return
        config = registry.get_community_config(self.community_id)
        if config is None or config.budget is None:
            return
        self.budget_spent = await _spend_gate.is_spent(self.community_id, config.budget)

    def row_id(self, spend: PeerSpend) -> str:
        """The ``request_id`` of the peer's row."""
        return self._request_id + spend.row_suffix

    def open(self, peer_id: str, route: RequestRoute) -> PeerSpend:
        """Start accounting for one run of a peer."""
        times = self._times_asked[peer_id] = self._times_asked.get(peer_id, 0) + 1
        if _shares_usage(self.http_request):
            asked = peer_id + (f":{times}" if times > 1 else "")
        else:
            asked = str(sum(self._times_asked.values()))
        spend = PeerSpend(peer_id=peer_id, route=route, row_suffix=f"{PEER_ROW_MARK}{asked}")
        self.spends.append(spend)
        return spend

    def close(self, spend: PeerSpend, *, status_code: int, error_message: str | None) -> None:
        """The peer's run has ended, however it did: write its row. Synchronous, so it
        finishes inside a cancelled task."""
        spend.seconds = time.monotonic() - spend.started
        spend.status_code = status_code
        self._log_row(spend, error_message)

    def _log_row(self, spend: PeerSpend, error_message: str | None) -> None:
        """Never raises: a peer's answer must not be lost over its bookkeeping."""
        try:
            unreported = spend.unreported_calls
            if unreported and error_message:
                error_message += f"; tokens of {unreported} model call(s) not reported"
            spend.model_runs.warn_about_usage(
                community_id=self.community_id,
                model=spend.route.model,
                endpoint=self.endpoint,
                request_id=self.row_id(spend),
            )
            total_tokens = spend.input_tokens + spend.output_tokens
            has_tokens = total_tokens > 0
            log_request(
                RequestLogEntry(
                    request_id=self.row_id(spend),
                    timestamp=now_iso(),
                    endpoint=self.endpoint,
                    method="POST",
                    community_id=self.community_id,
                    duration_ms=round((spend.seconds or 0) * 1000, 1),
                    status_code=spend.status_code,
                    model=spend.route.model,
                    key_source=spend.route.choice.key_source,
                    tools_called=spend.tools_called,
                    tool_call_count=len(spend.tools_called),
                    stream=self.stream,
                    langfuse_trace_id=spend.langfuse_trace_id,
                    input_tokens=spend.input_tokens if has_tokens else None,
                    output_tokens=spend.output_tokens if has_tokens else None,
                    total_tokens=total_tokens if has_tokens else None,
                    estimated_cost=(
                        estimate_cost(
                            spend.route.model,
                            spend.input_tokens,
                            spend.output_tokens,
                            cache_read_tokens=spend.cache_read_tokens,
                            cache_creation_tokens=spend.cache_creation_tokens,
                            longest_prompt_tokens=spend.longest_prompt_tokens,
                        )
                        if has_tokens
                        else None
                    ),
                    error_message=error_message,
                    tier=self.tier,
                    conversation_id=self.conversation_id,
                    share_usage=_shares_usage(self.http_request),
                )
            )
        except Exception:
            logger.exception(
                "Failed to log the metrics of a peer run (community=%s, peer=%s)",
                self.community_id,
                spend.peer_id,
            )

    def add_to(self, own: ReplyUsage | None) -> ReplyUsage | None:
        """The usage to tell the reader: the reply's own and its peers' together.

        Each run is priced alone and the prices are added, so the total is what the rows
        come to: a peer's long prompt does not move the caller's tokens into the long-prompt
        rate. ``partial`` when any run left tokens out: its counts may be missing, or be ones
        that cannot be usage.
        """
        if not self.spends:
            return own
        peers = [
            _safe_reply_usage(
                spend.route.model,
                input_tokens=spend.input_tokens,
                output_tokens=spend.output_tokens,
                cache_read_tokens=spend.cache_read_tokens,
                cache_creation_tokens=spend.cache_creation_tokens,
                longest_prompt_tokens=spend.longest_prompt_tokens,
                model_runs=spend.model_runs,
                community_id=self.community_id,
                request_id=self.row_id(spend),
            )
            for spend in self.spends
        ]
        known = [usage for usage in (own, *peers) if usage is not None]
        if not known:
            return None
        costs = [usage.estimated_cost for usage in known]
        return ReplyUsage(
            input_tokens=sum(usage.input_tokens for usage in known),
            output_tokens=sum(usage.output_tokens for usage in known),
            cache_read_tokens=sum(usage.cache_read_tokens for usage in known),
            cache_creation_tokens=sum(usage.cache_creation_tokens for usage in known),
            estimated_cost=(
                None if None in costs else round(sum(cost for cost in costs if cost), 6)
            ),
            partial=(
                own is None
                or any(usage.partial for usage in known)
                or any(
                    spend.unreported_calls > 0 or (usage is None and spend.calls_started > 0)
                    for spend, usage in zip(self.spends, peers, strict=True)
                )
            ),
        )


#: Threads that build peers. Building waits on documents and on MCP servers, up to 30 s for
#: each document, so a host that hangs would fill the event loop's default pool, where every
#: community's model calls run. Only peers wait for each other here, and the wait counts
#: toward their own time limit.
PEER_BUILD_WORKERS = 4
_PEER_BUILD_EXECUTOR = ThreadPoolExecutor(
    max_workers=PEER_BUILD_WORKERS, thread_name_prefix="peer-build"
)


def _no_tool_call_kwargs(choice: ProviderChoice) -> dict[str, Any]:
    """How to tell a provider that a model call may call no tool, or {} when it has no way.

    Anthropic's own API and OpenRouter have a ``none`` choice. Bedrock documents only
    ``auto``, ``any`` and ``tool``, for Claude's Messages API and for Converse alike, and
    that is where every server-mode request goes (``api_key`` is None).
    """
    if choice.api_key is None:
        return {}
    return {"tool_choice": {"type": "none"} if choice.provider == "anthropic" else "none"}


def _peers_of(community_id: str) -> list[Peer]:
    """The assistants that a community's assistant may ask: every other available one."""
    return [
        Peer(id=info.id, name=info.name, link=link[1] if (link := referral_link(info)) else None)
        for info in registry.list_available()
        if info.id != community_id
    ]


def _create_peer_tool(
    community_id: str,
    route: RequestRoute,
    ledger: PeerLedger,
    *,
    byok: ByokCredential | None,
    user_id: str | None,
    session_id: str | None,
    trace: bool,
) -> BaseTool | None:
    """The ``ask_community`` tool for a request, or None when there is nobody else to ask.

    A peer runs on ``route``, which is where the caller's own request goes: the same
    credential, model and user id. It is never routed as a request of its own. The reader's
    page is not among the peer's origins, so that would be refused, and whether this reader
    may spend this credential was decided when the caller was routed. What stays the
    peer's own is its prompt, tools, documents and reasoning level.
    """
    settings = get_settings()
    # A peer runs in an empty context, so the database mirror a request may name
    # (X-Mirror-ID) is handed over by hand; its tools would read the live databases instead.
    mirror_id = get_active_mirror()

    def databases_of(peer_id: str) -> contextlib.AbstractContextManager[None]:
        """The request's mirror when it holds the peer's database, else the live one: a
        mirror is a copy of the communities it was made for and no others."""
        mirror = get_mirror(mirror_id) if mirror_id else None
        if mirror_id and mirror and peer_id in mirror.community_ids:
            return active_mirror_context(mirror_id)
        return contextlib.nullcontext()

    def build(peer_id: str) -> CommunityAssistant:
        config = registry.get_community_config(peer_id)
        # No page context, client tools, tier or extra instructions, and no ask_community:
        # a peer cannot ask a peer.
        return registry.create_assistant(
            peer_id,
            model=_build_chat_model(
                route,
                community_id,
                byok=byok,
                user_id=user_id,
                reasoning_effort=config.reasoning_effort if config else None,
            ),
            citations=route.choice.cites_sources,
            tagged_citations=route.choice.tags_citations,
            model_id=route.offered_model_id,
            allow_mcp_images=route.choice.takes_native_blocks,
        )

    async def run_peer(ask: PeerAsk) -> PeerAnswer:
        spend = ledger.open(ask.community_id, route)
        status_code, error_message = 500, "the peer run ended without an outcome"
        try:
            with databases_of(ask.community_id):
                assistant = await asyncio.get_running_loop().run_in_executor(
                    _PEER_BUILD_EXECUTOR,
                    contextvars.copy_context().run,
                    build,
                    ask.community_id,
                )
                assistant.final_call = FinalCall(
                    model_call=PEER_FINAL_MODEL_CALL,
                    is_due=ask.must_answer_now,
                    instruction=FINAL_ANSWER_INSTRUCTION,
                    model_kwargs=_no_tool_call_kwargs(route.choice),
                )
                config: dict[str, Any] = {}
                if trace:
                    traced, spend.langfuse_trace_id = _start_trace(
                        settings, community_id, user_id, session_id, [f"peer:{ask.community_id}"]
                    )
                    config = traced or {}
                config["callbacks"] = [*ask.callbacks, *config.get("callbacks", [])]
                config["recursion_limit"] = PEER_RECURSION_LIMIT
                state = {
                    "messages": [HumanMessage(content=ask.question)],
                    "retrieved_docs": [],
                    "tool_calls": [],
                }
                final_state: dict[str, Any] = {}
                # Streamed like the caller's own run: it gives the tokens of each model call
                # as it ends, and a streamed call can be stopped part way.
                async with contextlib.aclosing(
                    astream_events_with_retry(
                        assistant.build_graph(),
                        state,
                        config,
                        # For its log lines, which carry the request and session ids: with
                        # usage sharing off they may not say which community was asked.
                        community_id=(
                            ask.community_id if _shares_usage(ledger.http_request) else community_id
                        ),
                        model=route.model,
                        endpoint=ledger.endpoint,
                        request_id=ledger.row_id(spend),
                        session_id=session_id,
                        retry_state=RetryState(),
                    )
                ) as events:
                    async for event in events:
                        spend.note(event)
                        if event.get("event") == "on_chain_end" and not event.get("parent_ids"):
                            final_state = event.get("data", {}).get("output") or {}
            answer = _peer_answer(final_state)
            cut_off_by = spend.model_runs.truncated_by
            if answer.text.strip() and cut_off_by:
                answer = replace(answer, cut_off=True)
                status_code = 200
                error_message = f"the peer's answer was cut off (stop reason {cut_off_by})"
            elif answer.text.strip():
                status_code, error_message = 200, None
            else:
                reason = spend.model_runs.stop_reason or "none"
                status_code = 502
                error_message = f"the peer wrote no answer (stop reason {reason})"
            return answer
        except asyncio.CancelledError:
            if ask.timed_out:
                status_code, error_message = 504, "the peer ran out of time"
            else:
                status_code = CLIENT_DISCONNECTED_STATUS
                error_message = "the reply that asked the peer ended first"
            raise
        except FinalCallIgnored:
            # The model's doing, not a fault: no answer, as when it writes nothing.
            status_code = 502
            error_message = "the peer called a tool in the call that had to be its answer"
            return PeerAnswer("")
        except Exception as error:
            error_message = classify_model_error(error).detail
            raise
        finally:
            ledger.close(spend, status_code=status_code, error_message=error_message)

    if not _peers_of(community_id):
        return None
    return create_ask_community_tool(
        caller_id=community_id,
        available=lambda: _peers_of(community_id),
        run_peer=run_peer,
        citations=route.choice.cites_sources,
        calls=ledger.calls,
    )


def _peer_answer(final_state: dict[str, Any]) -> PeerAnswer:
    """A peer's answer from its finished state: the text of its last message without the
    ``[n]`` markers a reader would get, which would number sources the caller does not have,
    and the sources behind them."""
    messages = final_state.get("messages") or []
    if not messages or not isinstance(messages[-1], AIMessage):
        return PeerAnswer("")
    content = messages[-1].content
    _marked_text, citations = _build_answer_with_citations(content)
    return PeerAnswer(
        text=extract_text(content),
        sources=[PeerSource(c.source, c.title, c.cited_text) for c in citations],
    )


def create_community_assistant(
    community_id: str,
    byok: ByokCredential | None = None,
    origin: str | None = None,
    user_id: str | None = None,
    requested_model: str | None = None,
    preload_docs: bool = True,
    page_context: PageContext | None = None,
    declared_client_tools: set[str] | None = None,
    browser_runs_left: int | None = None,
    session_id: str | None = None,
    tier: Tier | None = None,
    additional_instructions: str = "",
    trace: bool = True,
    peer_ledger: PeerLedger | None = None,
) -> AssistantWithMetrics:
    """Create a community assistant instance with authorization checks.

    **Authorization:**
    - If BYOK provided -> always allowed, for whichever provider it selects
    - If origin matches community CORS -> can use community/platform keys
    - Otherwise -> rejects with 403 (CLI/unauthorized must provide BYOK)

    **Model Selection:**
    - Anthropic: any offered model may be requested; an unoffered model is a 400
    - OpenRouter: custom model requests require BYOK

    Args:
        community_id: The community identifier (e.g., "hed", "bids")
        byok: Caller-supplied credential, if any (see ``resolve_byok``)
        origin: Origin header from HTTP request (for CORS authorization)
        user_id: User ID for cache optimization (sticky routing, OpenRouter only)
        requested_model: Optional model override from request body
        preload_docs: Whether to preload documents
        page_context: Optional context about the page where the widget is embedded
        session_id: Chat session ID, recorded on the LangFuse trace so a
            conversation's turns can be grouped (chat endpoints only)
        trace: False when the reader turned "Share usage data" off: no LangFuse config or
            trace id is attached, so no trace (with its messages and tool calls) is made
            and the request row has no trace id to link one by
        tier: The model tier of a routed turn (``src.agents.model_routing``), or None for a
            request that is not routed. It picks the community's quick or analysis model
            and decides which client tools are bound. A quick turn also gets the prompt
            section that tells it to call ``start_analysis``, added to
            ``additional_instructions`` here because it must exist exactly when that tool
            is bound, which is not something the YAML prompt can say. An analysis turn
            gets the community's ``plan_first_instructions`` on the same terms (see
            ``src.agents.plan_first``).
        additional_instructions: Extra text for the system prompt.
        peer_ledger: Where the peers this assistant asks are accounted for. With one, and
            ``Settings.ask_community_enabled``, the assistant gets the ``ask_community``
            tool, unless the community's budget for the day or the month is spent
            (``PeerLedger.check_budget``);
            without one it cannot ask a peer.

    Returns:
        AssistantWithMetrics containing the assistant, resolved model, and key source.
        Access the assistant via .assistant attribute.

    Raises:
        ValueError: If community_id is not registered
        HTTPException(400): If an unoffered model is requested on the Anthropic path
        HTTPException(403): If authorization fails, or a custom model is requested
            on the OpenRouter path without BYOK
    """
    community_info = registry.get(community_id)
    if community_info is None:
        raise ValueError(f"Unknown community: {community_id}")

    settings = get_settings()

    # Select provider, API key and model with authorization checks (including the
    # BYOK requirement for OpenRouter custom models)
    route = _route_request(community_info, community_id, byok, origin, requested_model, tier=tier)
    provider_choice = route.choice
    selected_model = route.model
    logger.debug(
        "Using %s API key for provider %s",
        provider_choice.key_source,
        provider_choice.provider,
        extra={
            "community_id": community_id,
            "origin": origin,
            "key_source": provider_choice.key_source,
            "provider": provider_choice.provider,
        },
    )

    # Block expensive models on platform/community keys
    _check_model_cost(selected_model, provider_choice.key_source)

    logger.debug(
        "Using model %s",
        selected_model,
        extra={"community_id": community_id, "origin": origin, "model": selected_model},
    )

    # The community's reasoning level (issue #545), or None for high. Every provider
    # path resolves it against the model it actually runs.
    community_config = community_info.community_config
    reasoning_effort = community_config.reasoning_effort if community_config else None

    model = _build_chat_model(
        route,
        community_id,
        byok=byok,
        user_id=user_id,
        reasoning_effort=reasoning_effort,
    )

    # Convert Pydantic PageContext to agent's dataclass PageContext
    agent_page_context = None
    if page_context:
        agent_page_context = AgentPageContext(
            url=page_context.url,
            title=page_context.title,
            widget_instructions=page_context.widget_instructions,
            dataset_id=page_context.dataset_id,
            memory_budget_mb=page_context.memory_budget_mb,
            moved_from=(
                page_context.moved_from.model_dump(exclude_none=True)
                if page_context.moved_from
                else None
            ),
        )

    # A quick turn gets the section that tells it to call `start_analysis`, after any
    # instructions the caller passed. An analysis turn gets the community's plan-first text
    # when `propose_plan` is declared (`plan_first_section` says when), for the same reason:
    # it must exist exactly when the tool it names is bound.
    merged_instructions = additional_instructions
    if tier == "quick":
        merged_instructions = "\n\n".join(
            part for part in (additional_instructions, QUICK_MODE_INSTRUCTIONS) if part
        )
    elif plan_first := plan_first_section(community_config, tier, declared_client_tools):
        merged_instructions = "\n\n".join(
            part for part in (additional_instructions, plan_first) if part
        )

    peer_tool = (
        _create_peer_tool(
            community_id,
            route,
            peer_ledger,
            byok=byok,
            user_id=user_id,
            session_id=session_id,
            trace=trace,
        )
        if settings.ask_community_enabled
        and peer_ledger is not None
        and not peer_ledger.budget_spent
        else None
    )

    assistant = registry.create_assistant(
        community_id,
        model=model,
        additional_tools=[peer_tool] if peer_tool else None,
        preload_docs=preload_docs,
        page_context=agent_page_context,
        # Tools return citable search_result blocks on every path: native citations
        # on Anthropic, tagged citations (turned into the same thing by the model
        # layer) on Bedrock and OpenRouter. Every search result in a request must
        # share one citations.enabled setting; the provider choice is already fixed
        # per request, so this satisfies that constraint for free.
        citations=provider_choice.cites_sources,
        tagged_citations=provider_choice.tags_citations,
        # The offered id, not the provider's: an OpenRouter slug would find neither the
        # built-in note (BEDROCK_MODELS) nor the community's model_instructions.
        model_id=route.offered_model_id,
        # The same gate, for the image block an MCP tool result (nemar_render_overview)
        # can carry. See src.tools.mcp_client._content_of.
        allow_mcp_images=provider_choice.takes_native_blocks,
        # None on the /ask path, which has no session to park a browser call in and so
        # binds no client-executed tools at all: /ask is one request and one answer, so
        # nothing could carry a browser result back. Enforced by the default rather
        # than by a check.
        declared_client_tools=declared_client_tools,
        browser_runs_left=browser_runs_left,
        tier=tier,
        additional_instructions=merged_instructions,
    )

    # Wire LangFuse tracing if configured, unless the reader opted out of usage sharing
    langfuse_config, langfuse_trace_id = (
        _start_trace(settings, community_id, user_id, session_id) if trace else (None, None)
    )

    return AssistantWithMetrics(
        assistant=assistant,
        model=selected_model,
        key_source=provider_choice.key_source,
        langfuse_config=langfuse_config,
        langfuse_trace_id=langfuse_trace_id,
    )


@dataclass
class AgentResult:
    """Extracted response content and metrics from an agent invocation."""

    response_content: str
    tool_calls_info: list[ToolCallInfo]
    tools_called: list[str]
    input_tokens: int
    output_tokens: int
    total_tokens: int
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    longest_prompt_tokens: int = 0
    citations: list[CitationInfo] = field(default_factory=list)
    model_runs: ModelRuns = field(default_factory=ModelRuns)


def _build_answer_with_citations(content: str | list[Any]) -> tuple[str, list[CitationInfo]]:
    """Assemble the answer text (with inline [n] markers) and its citation list.

    Walks the message content's text blocks in order (see
    ``classify_content_blocks_with_indices``): each block's own text is
    followed by protected marker tokens for whatever it cited, then the
    completed answer moves those markers to sentence ends.
    ``CitationAssembler`` also handles a citation-only delta that arrives
    before its matching text block. Numbering is delegated to the shared
    tracker so streaming and non-streaming responses number identically.

    Args:
        content: A final AIMessage's ``content`` (plain string, or a list
            of content blocks; see src/agents/content.py's module
            docstring).

    Returns:
        The answer text with inline markers, and the citation list in
        marker order (empty when nothing was cited).
    """
    assembler = CitationAssembler()
    parts: list[str] = []
    for block, block_index in classify_content_blocks_with_indices(content):
        if block.kind != "text":
            continue
        parts.append(block.text)
        marker_text, _new_marks = assembler.add_block(block, block_index)
        if marker_text:
            parts.append(encode_citation_markers(marker_text))

    assembler.finish_model_run()
    answer = normalize_citation_markers("".join(parts), assembler.marks)
    citations = [
        CitationInfo(marker=m.marker, source=m.source, title=m.title, cited_text=m.cited_text)
        for m in assembler.marks
    ]
    return answer, citations


def _build_citation_sse_events(
    assembler: CitationAssembler,
    block: ContentBlock,
    block_index: int | None,
) -> list[dict[str, Any]]:
    """Build the shared SSE events emitted for one citation-bearing block."""
    marker_text, new_marks = assembler.add_block(block, block_index)
    events: list[dict[str, Any]] = []
    # Announce the metadata before the marker so clients can link it
    # atomically when the inline token is rendered.
    events.extend(
        {
            "event": "citation",
            "marker": mark.marker,
            "source": mark.source,
            "title": mark.title,
            "cited_text": mark.cited_text,
        }
        for mark in new_marks
    )
    if marker_text:
        events.append({"event": "content", "content": marker_text})
    return events


def _extract_agent_result(result: dict) -> AgentResult:
    """Extract response content, tool calls, citations, and token usage.

    Consolidates the common post-invocation logic shared by ask and chat endpoints.
    """
    response_content = ""
    citations: list[CitationInfo] = []
    if result.get("messages"):
        last_msg = result["messages"][-1]
        if isinstance(last_msg, AIMessage):
            # last_msg.content is a plain string unless thinking is enabled or
            # tools are bound, in which case it is a list of typed content
            # blocks (see src/agents/content.py's module docstring).
            response_content, citations = _build_answer_with_citations(last_msg.content)

    tools_called = extract_tool_names(result)
    tool_calls_info = [
        ToolCallInfo(name=tc.get("name", ""), args=tc.get("args", {}))
        for tc in result.get("tool_calls", [])
    ]

    # This request's messages only. The state holds the session's history too, whose model
    # messages carry the usage they reported when they ran (a browser turn keeps them).
    usage = extract_token_usage({"messages": current_turn(result.get("messages", []))})
    return AgentResult(
        response_content=response_content,
        tool_calls_info=tool_calls_info,
        tools_called=tools_called,
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        total_tokens=usage.total_tokens,
        cache_read_tokens=usage.cache_read_tokens,
        cache_creation_tokens=usage.cache_creation_tokens,
        longest_prompt_tokens=usage.longest_prompt_tokens,
        citations=citations,
        model_runs=ModelRuns.from_messages(result.get("messages", [])),
    )


def _safe_reply_usage(
    model: str | None,
    *,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_creation_tokens: int,
    longest_prompt_tokens: int,
    model_runs: ModelRuns,
    community_id: str,
    request_id: str | None,
) -> ReplyUsage | None:
    """``reply_usage``, but None instead of an exception.

    The usage is only a note beside the answer, and counts a provider reported badly (cached
    tokens above the input, say) must not cost the reader the answer; ``_extract_token_usage``
    follows the same rule for the metrics. Counts that cannot be usage are a provider's
    anomaly and are logged at WARNING; anything else is a defect here and is logged at
    ERROR, since it would take the usage line from every reply. A model run that reported no
    tokens makes the usage ``partial``.
    """
    context = {
        "community_id": community_id,
        "model": model,
        "request_id": request_id,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": cache_read_tokens,
        "cache_creation_tokens": cache_creation_tokens,
    }
    try:
        return reply_usage(
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            partial=model_runs.without_usage > 0,
            longest_prompt_tokens=longest_prompt_tokens,
        )
    except ValidationError as error:
        problems = "; ".join(
            f"{'.'.join(str(part) for part in e['loc']) or 'usage'}: {e['msg']}"
            for e in error.errors()
        )
        if all(e["loc"] and e["loc"][0] == "estimated_cost" for e in error.errors()):
            # The counts were fine and the price was not: a defect in the price table.
            logger.error(
                "The cost of a reply cannot be told as usage (community=%s, model=%s, "
                "request_id=%s): %s",
                community_id,
                model,
                request_id,
                problems,
                exc_info=True,
                extra=context,
            )
        else:
            # One line per reply and no traceback: the problem is in the counts, which the
            # line gives, and how often it recurs is the number worth seeing.
            logger.warning(
                "The token counts of a reply cannot be told as usage (community=%s, "
                "model=%s, request_id=%s): input=%s output=%s cache_read=%s "
                "cache_creation=%s (%s)",
                community_id,
                model,
                request_id,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                problems,
                extra=context,
            )
    except Exception:
        logger.error(
            "Failed to build the usage of a reply (community=%s, model=%s, request_id=%s)",
            community_id,
            model,
            request_id,
            exc_info=True,
            extra=context,
        )
    return None


def _reply_usage_of(
    http_request: Request,
    community_id: str,
    awm: AssistantWithMetrics,
    agent_result: AgentResult,
    peers: PeerLedger,
) -> ReplyUsage | None:
    """The usage for the response to a request that is not streamed, from the tokens of
    this request's own messages only (``_extract_agent_result``) and of the peers it asked."""
    own = _safe_reply_usage(
        awm.model,
        input_tokens=agent_result.input_tokens,
        output_tokens=agent_result.output_tokens,
        cache_read_tokens=agent_result.cache_read_tokens,
        cache_creation_tokens=agent_result.cache_creation_tokens,
        longest_prompt_tokens=agent_result.longest_prompt_tokens,
        model_runs=agent_result.model_runs,
        community_id=community_id,
        request_id=getattr(http_request.state, "request_id", None),
    )
    return peers.add_to(own)


def _usage_for_event(
    awm: AssistantWithMetrics | None,
    *,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_creation_tokens: int,
    longest_prompt_tokens: int,
    model_runs: ModelRuns,
    community_id: str,
    request_id: str | None,
    peers: PeerLedger,
) -> dict[str, Any] | None:
    """The ``usage`` for a stream's ``done`` or ``tool_request`` event: the tokens of the
    run it ends and of the peers that run asked, as a dict, or None when there is nothing to tell (no model, no tokens, or
    a request ``reply_usage`` leaves out)."""
    usage = _safe_reply_usage(
        awm.model if awm else None,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read_tokens,
        cache_creation_tokens=cache_creation_tokens,
        longest_prompt_tokens=longest_prompt_tokens,
        model_runs=model_runs,
        community_id=community_id,
        request_id=request_id,
    )
    usage = peers.add_to(usage)
    return usage.model_dump(mode="json") if usage else None


def _shares_usage(http_request: Request | None) -> bool:
    """Whether the reader lets this request's usage row carry its conversation and tools.

    The handlers record the body's ``share_usage`` on ``request.state`` once it is parsed;
    a request with none (an overview, a route that has no such field) shares, as before.
    ``log_request`` does the blanking, so every writer of the row goes through one place.
    """
    return getattr(http_request.state, "share_usage", True) if http_request else True


def _set_metrics_on_request(
    http_request: Request,
    awm: AssistantWithMetrics,
    agent_result: AgentResult,
    *,
    conversation_id: str | None = None,
) -> None:
    """Store agent metrics on request.state for the metrics middleware to log.

    ``conversation_id`` groups the row with the rest of its conversation in
    ``osa metrics cost-report`` (``/chat``; ``/ask`` has none). A request that is not
    streamed is never routed between the quick and the analysis model, so it has no tier.

    A request whose runs reported no usage is NULL in the row, not zero tokens at no cost,
    as for a streamed one (``_log_streaming_metrics``): a zero would read as a free
    request, and ``warn_about_usage`` says the cost is missing.
    """
    # The test _log_streaming_metrics and ModelRuns use: some token count, not the total field.
    has_tokens = (agent_result.input_tokens + agent_result.output_tokens) > 0
    http_request.state.metrics_agent_data = {
        "model": awm.model,
        "key_source": awm.key_source,
        "input_tokens": agent_result.input_tokens if has_tokens else None,
        "output_tokens": agent_result.output_tokens if has_tokens else None,
        "total_tokens": agent_result.total_tokens if has_tokens else None,
        "estimated_cost": (
            estimate_cost(
                awm.model,
                agent_result.input_tokens,
                agent_result.output_tokens,
                cache_read_tokens=agent_result.cache_read_tokens,
                cache_creation_tokens=agent_result.cache_creation_tokens,
                longest_prompt_tokens=agent_result.longest_prompt_tokens,
            )
            if has_tokens
            else None
        ),
        "tools_called": agent_result.tools_called,
        "tool_call_count": len(agent_result.tools_called),
        "langfuse_trace_id": awm.langfuse_trace_id,
        "stream": False,
        "tier": None,
        "conversation_id": conversation_id,
    }


def _overview_metrics(
    route: RequestRoute, usage: TokenUsage | None, error_message: str | None
) -> dict[str, Any]:
    """The metrics of an overview request: model, key source, tokens, cost, quick tier.

    The row is what the community's budget sums (``src.metrics.budget``), so it carries
    the model, the key source, the tokens and the cost, and the quick tier. ``usage`` is
    None for a request that called no model (a cache hit, or one that shared another's
    call): it spent nothing, which is zero and not missing. A call that reported no usage
    is NULL, as for every other request (see ``_set_metrics_on_request``).
    """
    if usage is None:
        tokens: tuple[int | None, int | None, int | None] = (0, 0, 0)
        cost: float | None = 0.0
    elif usage.input_tokens + usage.output_tokens > 0:
        tokens = (usage.input_tokens, usage.output_tokens, usage.total_tokens)
        cost = estimate_cost(
            route.model,
            usage.input_tokens,
            usage.output_tokens,
            cache_read_tokens=usage.cache_read_tokens,
            cache_creation_tokens=usage.cache_creation_tokens,
            longest_prompt_tokens=usage.longest_prompt_tokens,
        )
    else:
        tokens = (None, None, None)
        cost = None
    return {
        "model": route.model,
        "key_source": route.choice.key_source,
        "input_tokens": tokens[0],
        "output_tokens": tokens[1],
        "total_tokens": tokens[2],
        "estimated_cost": cost,
        "tools_called": [],
        "tool_call_count": 0,
        "langfuse_trace_id": None,
        "stream": False,
        "tier": "quick",
        "conversation_id": None,
        "error_message": error_message,
    }


def _set_overview_metrics(
    http_request: Request,
    route: RequestRoute,
    usage: TokenUsage | None,
    *,
    error_message: str | None = None,
) -> None:
    """Store an overview request's metrics on request.state for the middleware's row.

    The row is what the community's budget sums (``src.metrics.budget``). See
    ``_overview_metrics`` for what it carries.
    """
    http_request.state.metrics_agent_data = _overview_metrics(route, usage, error_message)


@dataclass
class _OverviewSpend:
    """What an overview's model call spent, and who books it.

    Normally the request that started the call books it, on its own row (written by the
    metrics middleware). When that request is cancelled (the reader left) the call goes on,
    because others may be waiting on it and its result is cached, so the call's own tail
    books the cost instead, on a 499 row: once, whoever is still waiting.
    """

    route: RequestRoute
    http_request: Request
    community_id: str
    called: bool = False
    finished: bool = False
    abandoned: bool = False
    booked: bool = False
    usage: TokenUsage | None = None

    def usage_of_this_request(self) -> TokenUsage | None:
        """None when this request called no model (it hit the cache or joined a call);
        zero tokens, read as missing, when its call reported none."""
        if not self.called:
            return None
        return self.usage if self.usage is not None else TokenUsage(0, 0, 0)

    def abandon(self) -> None:
        """The request that started the call is gone: book the call's cost on its own row."""
        if not self.called:
            return
        self.abandoned = True
        if self.finished:
            self.book()

    def finish(self) -> None:
        """The call has ended (answered, unanswered or failed)."""
        self.finished = True
        if self.abandoned:
            self.book()

    def book(self) -> None:
        if self.booked:
            return
        self.booked = True
        state = self.http_request.state
        try:
            data = _overview_metrics(
                self.route,
                self.usage_of_this_request(),
                "client disconnected before the overview was returned",
            )
            started = getattr(state, "start_time", None)
            log_request(
                RequestLogEntry(
                    request_id=getattr(state, "request_id", str(uuid.uuid4())),
                    timestamp=now_iso(),
                    endpoint=self.http_request.url.path,
                    method=self.http_request.method,
                    community_id=self.community_id,
                    duration_ms=(
                        round((time.monotonic() - started) * 1000, 1) if started else None
                    ),
                    status_code=CLIENT_DISCONNECTED_STATUS,
                    **data,
                )
            )
        except Exception:
            logger.exception(
                "Failed to book the spend of an abandoned overview for community %s",
                self.community_id,
            )


class UnansweredReply(Exception):
    """A request that is not streamed ended with no answer: the 502 to send instead.

    Not an ``HTTPException``, since FastAPI's handler for that puts only ``detail`` in the
    body and this 502 also carries the ids a client can quote (see ``error_body``). The
    endpoint returns ``response``.
    """

    def __init__(self, problem: ReplyProblem, request_id: str | None) -> None:
        super().__init__(problem.message)
        self.response = JSONResponse(
            status_code=502, content=error_body(problem, request_id=request_id)
        )


def _check_unstreamed_reply(
    http_request: Request,
    community_id: str,
    endpoint: str,
    awm: AssistantWithMetrics,
    agent_result: AgentResult,
) -> list[str]:
    """Report how a reply that was not streamed ended, before it is returned.

    Logs once that the request's cost row is incomplete, when it is, and once that the
    reply was cut off or came back empty, when it did (see ``turn_outcome``).

    Returns:
        The warnings to put on the response: the answer was cut off, but there is one.

    Raises:
        UnansweredReply: The model wrote no answer (it stopped at a limit, declined, or
            ended with nothing), so a 200 would carry nothing. Its ``response`` is the 502,
            whose body names the error id of the log line and the request id of the
            metrics row, which says why.
    """
    request_id = getattr(http_request.state, "request_id", None)
    agent_result.model_runs.warn_about_usage(
        community_id=community_id, model=awm.model, endpoint=endpoint, request_id=request_id
    )
    problem = reply_problem(
        agent_result.model_runs,
        reply_text=agent_result.response_content,
        code_ran=False,
        community_id=community_id,
        model=awm.model,
        endpoint=endpoint,
        request_id=request_id,
    )
    if problem is None:
        return []
    if problem.event == "error":
        http_request.state.metrics_agent_data["error_message"] = problem.summary
        raise UnansweredReply(problem, request_id)
    return [problem.message]


# ---------------------------------------------------------------------------
# Logo Helpers
# ---------------------------------------------------------------------------

_ASSISTANTS_DIR = Path(__file__).parent.parent.parent / "assistants"

_LOGO_MEDIA_TYPES: dict[str, str] = {
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}


def find_logo_file(community_id: str) -> Path | None:
    """Find a convention-based logo file in the community's folder.

    Looks for files named ``logo.*`` with a supported image extension
    (SVG, PNG, JPG, JPEG, WEBP) in ``src/assistants/{community_id}/``.
    Returns the first match or ``None``.  Priority follows the key
    order of ``_LOGO_MEDIA_TYPES``: SVG first, then PNG, then others.
    """
    community_dir = _ASSISTANTS_DIR / community_id
    try:
        if not community_dir.is_dir():
            return None
        for ext in _LOGO_MEDIA_TYPES:
            candidate = community_dir / f"logo{ext}"
            if candidate.is_file():
                return candidate
    except OSError:
        logger.warning(
            "Filesystem error checking logo for community %s at %s",
            community_id,
            community_dir,
            exc_info=True,
        )
    return None


def convention_logo_url(community_id: str, widget: WidgetConfig) -> str | None:
    """Return convention-based logo URL if no explicit logo is configured."""
    if not widget.logo_url and find_logo_file(community_id):
        return f"/{community_id}/logo"
    return None


# ---------------------------------------------------------------------------
# Router Factory
# ---------------------------------------------------------------------------


def _offered_client_tools(config: CommunityConfig | None) -> list[ClientToolConfig]:
    """The client tools a community offers right now: none under the kill switch.

    None, too, for an assistant registered without a YAML config, which configures
    nothing.
    """
    extensions = config.extensions if config is not None else None
    if extensions is None or client_tools_disabled():
        return []
    return list(extensions.client_tools)


def _runtime_lockfile(config: CommunityConfig) -> str | None:
    """The lock overlay the community's Python runtime names, or None."""
    python = config.runtime.python if config.runtime is not None else None
    return python.lockfile if python is not None else None


def _log_unusable_lock(community_id: str, err: RuntimeLockError) -> None:
    # Logged on every request that meets it: the verdict is cached, so this costs a
    # line and not a re-hash, and a broken deployment keeps saying so.
    logger.error("Community %s: its runtime lock overlay does not verify: %s", community_id, err)


def _client_tool_config(config: CommunityConfig | None) -> dict[str, Any]:
    """The client-tool part of the public config: what the widget needs to run them.

    Honors the kill switch here as well as at bind time. The widget decides from
    this response whether to download a Python runtime at all, so a switched-off
    feature must not still cost every visitor that download.

    Fails closed on a lock overlay that does not verify: no client tools, so the
    widget declares none and the model is never offered a tool whose runtime could
    not start. A test verifies every shipped community's overlay, so this is a
    deployment gone wrong rather than a state a reviewed config can reach.
    """
    none: dict[str, Any] = {"client_tools": [], "runtime": None, "runtime_lock": None}
    configured = _offered_client_tools(config)
    if config is None or not configured:
        return none
    lockfile = _runtime_lockfile(config)
    runtime_lock = None
    if lockfile is not None:
        try:
            runtime_lock = load_runtime_lock(_ASSISTANTS_DIR / config.id, lockfile)
        except RuntimeLockError as err:
            _log_unusable_lock(config.id, err)
            return none
    return {
        "client_tools": [
            ClientToolInfo(
                name=entry.name,
                runtime=entry.runtime,
                requires_permission=entry.requires_permission,
            )
            for entry in configured
        ],
        # Resolved for the deployment serving this response (#480): the develop
        # widget gets the staging hosts, and never a per-deployment map.
        "runtime": config.runtime.for_deployment(current_deployment()) if config.runtime else None,
        "runtime_lock": runtime_lock,
    }


def create_community_router(community_id: str) -> APIRouter:
    """Create an API router for a community.

    Args:
        community_id: The community identifier (e.g., "hed", "bids")

    Returns:
        Configured APIRouter with all community endpoints

    Raises:
        ValueError: If community_id is not registered
    """
    info = registry.get(community_id)
    if info is None:
        raise ValueError(f"Unknown community: {community_id}")

    # Use display name if available, otherwise capitalize ID
    display_name = info.name or community_id.upper()
    router = APIRouter(prefix=f"/{community_id}", tags=[f"{display_name} Assistant"])

    # -----------------------------------------------------------------------
    # Endpoints
    # -----------------------------------------------------------------------

    @router.post(
        "/ask",
        response_model=AskResponse,
        responses={
            200: {"description": "Successful response"},
            400: {"description": "Invalid request"},
            500: {"description": "Internal server error"},
            502: {
                "model": UnansweredReplyResponse,
                "description": "The model wrote no answer (cut off, declined, or empty)",
            },
        },
    )
    async def ask(
        body: AskRequest,
        http_request: Request,
        _auth: RequireAuth,
        x_anthropic_key: Annotated[
            str | None, Header(alias=anthropic_key_header.model.name)
        ] = None,
        x_openrouter_key: Annotated[
            str | None, Header(alias=openrouter_key_header.model.name)
        ] = None,
        x_user_id: Annotated[str | None, Header(alias="X-User-ID")] = None,
    ) -> AskResponse | StreamingResponse | JSONResponse:
        """Ask a single question to the community assistant.

        This endpoint is for one-off questions without conversation history.
        For multi-turn conversations, use the /chat endpoint.

        **BYOK (Bring Your Own Key):**
        Pass your Anthropic API key in the `X-Anthropic-API-Key` header, or
        your OpenRouter API key in the `X-OpenRouter-Key` header. Anthropic
        wins if both are provided. Required for CLI usage and, on the
        OpenRouter path, for custom model requests.

        **Custom Models:**
        Specify a custom model via the `model` field in the request body.
        On the Anthropic path, any offered model may be requested; on the
        OpenRouter path, custom models require BYOK.

        **Cache Optimization:**
        Pass a stable user ID in the `X-User-ID` header for better cache hit rates.
        """
        # The reader's usage-data choice, read by every writer of this request's row.
        http_request.state.share_usage = body.share_usage
        # Extract origin for authorization
        origin = http_request.headers.get("origin")
        byok = resolve_byok(x_anthropic_key, x_openrouter_key)

        if body.stream:
            _claim_metrics_row(http_request)
            return StreamingResponse(
                _stream_ask_response(
                    community_id,
                    body.question,
                    byok,
                    origin,
                    x_user_id,
                    body.page_context,
                    body.model,
                    http_request=http_request,
                ),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "Connection": "keep-alive",
                },
            )

        awm: AssistantWithMetrics | None = None
        peers = PeerLedger(http_request, community_id, f"/{community_id}/ask", stream=False)
        try:
            await peers.check_budget(byok)
            awm = create_community_assistant(
                community_id,
                byok=byok,
                origin=origin,
                user_id=x_user_id,
                requested_model=body.model,
                page_context=body.page_context,
                trace=body.share_usage,
                peer_ledger=peers,
            )
            messages = [HumanMessage(content=body.question)]
            result = await awm.assistant.ainvoke(messages, config=awm.langfuse_config)

            ar = _extract_agent_result(result)
            _set_metrics_on_request(http_request, awm, ar)
            warnings = _check_unstreamed_reply(
                http_request, community_id, f"/{community_id}/ask", awm, ar
            )

            return AskResponse(
                answer=ar.response_content,
                tool_calls=ar.tool_calls_info,
                citations=ar.citations,
                request_id=getattr(http_request.state, "request_id", None),
                model=awm.model,
                warnings=warnings,
                usage=_reply_usage_of(http_request, community_id, awm, ar, peers),
            )

        except UnansweredReply as unanswered:
            return unanswered.response
        except HTTPException:
            raise
        except Exception as e:
            if step_limit := _step_limit_error(e, awm, community_id=community_id):
                raise step_limit from e
            logger.error(
                "Error in ask endpoint for community %s: %s",
                community_id,
                e,
                exc_info=True,
            )
            raise HTTPException(
                status_code=500,
                detail="Internal server error. Please contact support if the issue persists.",
            ) from e
        finally:
            peers.calls.stop()

    @router.post(
        "/overview",
        response_model=OverviewResponse,
        responses={
            200: {"description": "The overview, as text and result-id segments"},
            403: {"description": "No authorized origin and no BYOK key"},
            404: {"description": "The community has no quick model"},
            422: {"description": "The query, filters or results are out of bounds"},
            502: {"description": "The model wrote nothing that could be shown"},
        },
    )
    async def overview(
        body: OverviewRequest,
        http_request: Request,
        _auth: RequireAuth,
        x_anthropic_key: Annotated[
            str | None, Header(alias=anthropic_key_header.model.name)
        ] = None,
        x_openrouter_key: Annotated[
            str | None, Header(alias=openrouter_key_header.model.name)
        ] = None,
        x_user_id: Annotated[str | None, Header(alias="X-User-ID")] = None,
    ) -> OverviewResponse:
        """A short, cited overview of the top results of a search, on the quick model.

        The caller sends the query, its filters and up to 20 results; the community's
        quick model writes a short lead-in, up to 10 picks and a suggestion of where to
        start, the prose as text and result-id segments. Only ids from the request's
        results can appear.

        The overview is cached in memory for 24 hours, keyed on the normalized query, the
        filters and the results, and identical requests in flight share one model call.
        See `.context/api-structure.md`.
        """
        config = info.community_config
        if config is None or not config.quick_model:
            raise HTTPException(
                status_code=404,
                detail=f"Community '{community_id}' has no quick model, so no search overview.",
            )
        origin = http_request.headers.get("origin")
        byok = resolve_byok(x_anthropic_key, x_openrouter_key)
        route = _route_request(info, community_id, byok, origin, None, tier="quick")
        _check_model_cost(route.model, route.choice.key_source)

        spend = _OverviewSpend(route=route, http_request=http_request, community_id=community_id)

        async def compute() -> OverviewResponse:
            spend.called = True
            try:
                chat_model = _build_chat_model(
                    route,
                    community_id,
                    byok=byok,
                    user_id=x_user_id,
                    reasoning_effort=OVERVIEW_REASONING_EFFORT,
                    max_tokens=OVERVIEW_MAX_TOKENS,
                )
                try:
                    run = await generate_overview(chat_model, body, model=route.model)
                except OverviewUnanswered as unanswered:
                    spend.usage = unanswered.usage
                    raise
                spend.usage = run.usage
                return run.response
            finally:
                spend.finish()

        usage_of_this_request = spend.usage_of_this_request

        try:
            answer, source = await overview_caches.for_community(community_id).get_or_compute(
                cache_key(body), compute
            )
        except asyncio.CancelledError:
            # The reader left. The call goes on for whoever else waits on it, so its cost
            # is booked by the call, not lost with this request's row.
            spend.abandon()
            raise
        except OverviewUnanswered as unanswered:
            logger.warning(
                "Search overview for community %s had no sentence to show: %s",
                community_id,
                unanswered.reason,
                extra={"community_id": community_id, "model": route.model},
            )
            _set_overview_metrics(
                http_request, route, usage_of_this_request(), error_message=unanswered.reason
            )
            raise HTTPException(
                status_code=502,
                detail="The model wrote no overview that could be shown. Try again.",
            ) from unanswered
        except Exception as error:
            failure = classify_model_error(error)
            error_id = str(uuid.uuid4())
            logger.error(
                "Search overview failed for community %s (ID: %s): %s [%s]: %s",
                community_id,
                error_id,
                failure.detail,
                failure.kind,
                exception_text(error),
                extra={"community_id": community_id, "error_id": error_id, "model": route.model},
                # A provider's failure says what it was; anything else is our own bug or
                # configuration, which needs its traceback.
                exc_info=None if failure.from_provider else error,
            )
            _set_overview_metrics(
                http_request, route, usage_of_this_request(), error_message=failure.detail
            )
            if not failure.from_provider:
                raise HTTPException(
                    status_code=500,
                    detail=f"Internal server error (ID: {error_id}). "
                    "Please contact support if the issue persists.",
                ) from error
            raise HTTPException(
                status_code=502,
                detail=f"The model could not write an overview (ID: {error_id}). Try again.",
            ) from error

        _set_overview_metrics(http_request, route, usage_of_this_request())
        return answer if source == "computed" else answer.model_copy(update={"cached": True})

    @router.post(
        "/chat",
        response_model=ChatResponse,
        responses={
            200: {"description": "Successful response"},
            400: {"description": "Invalid request"},
            409: {
                "description": (
                    "`expect_session` was set, no `prior_turns` came with it, and the server "
                    "holds no live session for `session_id`. Body: `detail` (text) and "
                    f"`code` ({SESSION_UNKNOWN_CODE!r}). Nothing was created or run."
                ),
            },
            500: {"description": "Internal server error"},
            502: {
                "model": UnansweredReplyResponse,
                "description": "The model wrote no answer (cut off, declined, or empty)",
            },
        },
    )
    async def chat(
        body: ChatRequest,
        http_request: Request,
        _auth: RequireAuth,
        x_anthropic_key: Annotated[
            str | None, Header(alias=anthropic_key_header.model.name)
        ] = None,
        x_openrouter_key: Annotated[
            str | None, Header(alias=openrouter_key_header.model.name)
        ] = None,
        x_user_id: Annotated[str | None, Header(alias="X-User-ID")] = None,
    ) -> ChatResponse | StreamingResponse | JSONResponse:
        """Chat with the community assistant.

        Supports multi-turn conversations with session persistence.

        **BYOK (Bring Your Own Key):**
        Pass your Anthropic API key in the `X-Anthropic-API-Key` header, or
        your OpenRouter API key in the `X-OpenRouter-Key` header. Anthropic
        wins if both are provided. Required for CLI usage and, on the
        OpenRouter path, for custom model requests.

        **Custom Models:**
        Specify a custom model via the `model` field in the request body.
        On the Anthropic path, any offered model may be requested; on the
        OpenRouter path, custom models require BYOK.

        **Cache Optimization:**
        Pass a stable user ID in the `X-User-ID` header for better cache hit rates.
        """
        # The reader's usage-data choice, read by every writer of this request's row.
        http_request.state.share_usage = body.share_usage
        # Extract origin for authorization
        origin = http_request.headers.get("origin")
        byok = resolve_byok(x_anthropic_key, x_openrouter_key)

        # A client that stopped sending its turns because the server confirmed the session
        # asks to be told when the server has lost it. Checked before anything is created
        # or claimed, so a refused request leaves no session, no usage row and no stream.
        if (
            body.expect_session
            and body.session_id
            and not body.prior_turns
            and get_session(community_id, body.session_id) is None
        ):
            logger.info(
                "Refused /chat for session %s: expected a live session, the server holds none",
                body.session_id,
                extra={"community_id": community_id, "reason": SESSION_UNKNOWN_CODE},
            )
            # An expected recovery (a restart or an eviction), not a failed request: the
            # middleware writes no stub row for it, so it is not counted as an error.
            http_request.state.metrics_logged = True
            return JSONResponse(
                status_code=409,
                content={"detail": SESSION_UNKNOWN_DETAIL, "code": SESSION_UNKNOWN_CODE},
            )

        session = get_or_create_session(community_id, body.session_id)
        user_id = x_user_id or session.session_id
        # Only a session this request just made is seeded: one that has messages is the
        # server's own record and is never overwritten by a client's.
        turns = body.prior_turns

        # The person moved on instead of answering a browser call. Close it out before
        # anything else: leaving an assistant message with tool_calls and no matching
        # result makes the provider reject EVERY later turn, not just this one.
        if session.abandon_pending_call("the conversation moved on before it was answered"):
            logger.info("Abandoned an unanswered browser call on session %s", session.session_id)

        # Add user message with constraint validation
        try:
            if turns and not session.messages:
                _restore_tier(community_id, session, body)
                session.reseed(turns, body.message)
                logger.info(
                    "Reseeded session %s from %d prior turns (mode: %s)",
                    session.session_id,
                    len(turns),
                    session.mode,
                    extra={"community_id": community_id, "reseeded": True},
                )
            else:
                session.add_user_message(body.message)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e

        if body.stream:
            _claim_metrics_row(http_request)
            return StreamingResponse(
                _stream_chat_response(
                    community_id,
                    session,
                    byok,
                    origin,
                    user_id,
                    body.model,
                    page_context=body.page_context,
                    http_request=http_request,
                    declared_client_tools=set(body.client_tools),
                ),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "Connection": "keep-alive",
                    "X-Session-ID": session.session_id,
                },
            )

        awm: AssistantWithMetrics | None = None
        peers = PeerLedger(
            http_request,
            community_id,
            f"/{community_id}/chat",
            stream=False,
            conversation_id=session.conversation_id,
        )
        try:
            await peers.check_budget(byok)
            awm = create_community_assistant(
                community_id,
                byok=byok,
                origin=origin,
                user_id=user_id,
                requested_model=body.model,
                page_context=body.page_context,
                session_id=session.session_id,
                trace=body.share_usage,
                peer_ledger=peers,
            )
            result = await awm.assistant.ainvoke(session.messages, config=awm.langfuse_config)

            ar = _extract_agent_result(result)
            _set_metrics_on_request(http_request, awm, ar, conversation_id=session.conversation_id)
            warnings = _check_unstreamed_reply(
                http_request, community_id, f"/{community_id}/chat", awm, ar
            )

            # Add assistant message with constraint validation. An empty reply is not a
            # turn: the streamed path never stored one. Stored, it would reach the next
            # request as a "." on Bedrock, an empty string through OpenRouter (which an
            # upstream provider may refuse), and nothing on Anthropic.
            if ar.response_content.strip():
                try:
                    session.add_assistant_message(ar.response_content)
                except ValueError as e:
                    logger.error("Session limit exceeded: %s", e)
                    raise HTTPException(
                        status_code=500,
                        detail="Session limit exceeded. Please start a new conversation.",
                    ) from e

            return ChatResponse(
                session_id=session.session_id,
                message=ChatMessage(role="assistant", content=ar.response_content),
                tool_calls=ar.tool_calls_info,
                citations=ar.citations,
                request_id=getattr(http_request.state, "request_id", None),
                model=awm.model,
                warnings=warnings,
                usage=_reply_usage_of(http_request, community_id, awm, ar, peers),
            )

        except UnansweredReply as unanswered:
            return unanswered.response
        except HTTPException:
            # Re-raise HTTP exceptions (including the ones we created above)
            raise
        except Exception as e:
            if isinstance(e, ValueError) and not classify_model_error(e).from_provider:
                # Session limit errors
                raise HTTPException(status_code=400, detail=str(e)) from e
            # A ValueError the model call raised (langchain-aws raises one for a service
            # exception event) is the provider's failure, not a request the caller got
            # wrong: it is logged and answered like any other model error, not echoed.
            if step_limit := _step_limit_error(e, awm, community_id=community_id):
                raise step_limit from e
            logger.error(
                "Error in chat endpoint for session %s (community: %s): %s",
                session.session_id,
                community_id,
                e,
                exc_info=True,
            )
            raise HTTPException(
                status_code=500,
                detail="Internal server error. Please contact support if the issue persists.",
            ) from e
        finally:
            peers.calls.stop()

    @router.post(
        "/chat/resume",
        responses={
            200: {"description": "Run 2 of the turn, streamed"},
            404: {"description": "No such session"},
            409: {"description": "No such outstanding call for this session"},
        },
    )
    async def chat_resume(
        body: ResumeRequest,
        http_request: Request,
        _auth: RequireAuth,
        x_anthropic_key: Annotated[
            str | None, Header(alias=anthropic_key_header.model.name)
        ] = None,
        x_openrouter_key: Annotated[
            str | None, Header(alias=openrouter_key_header.model.name)
        ] = None,
        x_user_id: Annotated[str | None, Header(alias="X-User-ID")] = None,
    ) -> StreamingResponse:
        """Continue a turn with the result of a tool the browser ran.

        This is run 2 of the two-run continuation. Run 1 ended with the assistant
        message carrying the tool call and a `tool_request` event; the browser executed
        with no request open; this call appends the result and continues. Nothing is
        resumed in the LangGraph sense, so there is no checkpointer and no parked
        connection: a continuation is just a new run over a longer message list.

        **Authorization is the `call_id`, not the session id.** A client may choose its
        own `session_id` on the way in, so a session id is a routing key rather than a
        credential. The `call_id` is the provider's own tool-call id, which a caller
        only ever learns from a `tool_request` on its own stream, and it is accepted at
        most once.
        """
        # The reader's usage-data choice, read by every writer of this request's row.
        http_request.state.share_usage = body.share_usage
        origin = http_request.headers.get("origin")
        byok = resolve_byok(x_anthropic_key, x_openrouter_key)

        # Whether run 2 may carry the result's images, decided the same way
        # `create_community_assistant` decides MCP images (`takes_native_blocks`). Not an
        # authorization check: `_stream_chat_response` makes that one, on the same inputs,
        # and its 403 is the one a caller sees. So a refusal here only means no images. It
        # runs before the call is claimed, because anything raised after the claim
        # would leave the session unanswerable (see the note on the re-park below).
        try:
            route_info = registry.get(community_id)
            if route_info is None:
                raise HTTPException(status_code=404, detail="Unknown community.")
            # A probe: the stream routes this request again, and that one logs. It runs
            # on the tier the stream will, which is the session's: a resume always
            # continues on the model its turn began on.
            probed = get_session(community_id, body.session_id)
            allow_images = _route_request(
                route_info,
                community_id,
                byok,
                origin,
                body.model,
                log=False,
                tier=tier_for_turn(
                    route_info.community_config,
                    set(body.client_tools),
                    body.model,
                    session_mode=probed.mode if probed else "quick",
                    message=None,
                    resuming=True,
                ),
            ).choice.takes_native_blocks
        except HTTPException as err:
            logger.debug(
                "No provider for /chat/resume images (%s: %s); sending placeholders",
                err.status_code,
                err.detail,
                extra={"community_id": community_id},
            )
            allow_images = False

        session = get_session(community_id, body.session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Session not found or expired.")

        # The kind of answer must match the kind of call, and is checked BEFORE the claim:
        # a claim clears the parked call, so a refusal after it would strand a plan the
        # reader can still answer. A plan answered with a code result, or a code call
        # answered with a decision, is the caller's mistake, and the call stays parked
        # so the right answer can still arrive. Only the outstanding call's own id is
        # compared; any other id is refused by the claim below like it always was.
        parked = session.pending_call
        if (
            parked is not None
            and parked.call_id == body.result.call_id
            and (parked.tool == PROPOSE_PLAN_TOOL_NAME) != isinstance(body.result, PlanDecision)
        ):
            logger.info(
                "Browser result refused for session %s: the answer is not the kind %s takes",
                session.session_id,
                parked.tool,
                extra={"session_id": session.session_id, "reason": "result_kind_mismatch"},
            )
            raise HTTPException(
                status_code=409,
                detail="That answer is not the kind the outstanding browser call takes.",
            )

        # Synchronous by construction; see ChatSession.claim_pending_call. One refusal
        # for all three cases, because telling a caller WHICH of "no call outstanding",
        # "a different call is outstanding" and "that call expired" applies is only
        # useful to someone guessing.
        pending = session.claim_pending_call(body.result.call_id)
        if pending is None:
            raise HTTPException(
                status_code=409,
                detail="No outstanding browser call with that id for this session.",
            )

        user_id = x_user_id or session.session_id

        # The live message list carries the images; the stored one never does. Both are
        # built from the same result so they cannot describe different runs.
        #
        # Claiming already cleared the parked call, so from here until the history is
        # appended the session holds an assistant message with `tool_calls` and nothing
        # answering it. Anything raising in that window would leave the session
        # permanently unusable and unrepairable, because `abandon_pending_call` would
        # have nothing left to abandon. Nothing in these two builders can raise today;
        # the re-park is here so that stays true when someone adds something that can.
        try:
            if isinstance(body.result, PlanDecision):
                # A decision carries no image, so the live and the stored message are one
                # object, built once.
                decision_message = build_plan_tool_message(body.result, pending.args)
                live_messages = [*session.messages, decision_message]
                session.messages.append(decision_message)
            else:
                live_messages = [
                    *session.messages,
                    build_live_tool_message(body.result, allow_images=allow_images),
                ]
                session.messages.append(build_history_tool_message(body.result))
        except Exception:
            session.set_pending_call(pending)
            logger.exception(
                "Failed to record browser result %s on session %s; the call was "
                "re-parked so the session stays answerable",
                pending.call_id,
                session.session_id,
            )
            raise

        _claim_metrics_row(http_request)
        return StreamingResponse(
            _stream_chat_response(
                community_id,
                session,
                byok,
                origin,
                user_id,
                body.model,
                page_context=body.page_context,
                http_request=http_request,
                declared_client_tools=set(body.client_tools),
                initial_messages=live_messages,
                endpoint=f"/{community_id}/chat/resume",
                carried_citations=pending.carried_citations,
                browser_runs_answered=pending.runs_after_answer,
                code_runs_answered=pending.code_runs_after_answer,
                peer_calls=PeerCalls(
                    made=pending.peer_calls_made, seconds_before=pending.peer_seconds_used
                ),
            ),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Session-ID": session.session_id,
            },
        )

    @router.get("/sessions/{session_id}", response_model=SessionInfo)
    async def get_session_info(session_id: str, _auth: RequireAdminAuth) -> SessionInfo:
        """Get information about a chat session.

        Uses RequireAdminAuth, not RequireAuth: this never spends a
        caller-supplied BYOK credential against an LLM, so RequireAuth's
        BYOK bypass (any syntactically-plausible key in X-Anthropic-API-Key
        or X-OpenRouter-Key) would otherwise expose every session's
        metadata to a request carrying a junk header.
        """
        session = get_session(community_id, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="Session not found")
        return session.to_info()

    @router.delete("/sessions/{session_id}")
    async def delete_session_endpoint(session_id: str, _auth: RequireAdminAuth) -> dict[str, str]:
        """Delete a chat session. See get_session_info for why this requires
        RequireAdminAuth rather than RequireAuth."""
        if not delete_session(community_id, session_id):
            raise HTTPException(status_code=404, detail="Session not found")
        return {"status": "deleted", "session_id": session_id}

    @router.get("/sessions", response_model=list[SessionInfo])
    async def list_sessions_endpoint(_auth: RequireAdminAuth) -> list[SessionInfo]:
        """List all active chat sessions for this community. See
        get_session_info for why this requires RequireAdminAuth rather than
        RequireAuth."""
        return [session.to_info() for session in list_sessions(community_id)]

    @router.get("", response_model=CommunityConfigResponse)
    @router.get("/", response_model=CommunityConfigResponse, include_in_schema=False)
    async def get_community_config() -> CommunityConfigResponse:
        """Get community configuration including default model settings.

        Returns community information and model configuration that the
        frontend widget uses to display settings and defaults.

        No authentication required - this is public configuration info.
        """
        settings = get_settings()

        # Determine default model: community-specific or platform default
        default_model, default_provider = _configured_default(info, settings)

        # Validate required configuration
        if not default_model:
            logger.error(
                "No default model configured for community %s (platform: %s, community: %s)",
                info.id,
                settings.default_model,
                info.community_config.default_model if info.community_config else None,
            )
            raise HTTPException(
                status_code=500,
                detail="Community configuration incomplete: no default model configured",
            )

        # Resolve widget config with defaults applied
        widget_cfg = (
            info.community_config.widget if info.community_config else None
        ) or WidgetConfig()

        # Convention-based logo: if no explicit logo_url, check for logo file
        conv_logo = convention_logo_url(community_id, widget_cfg)

        # Compute lightweight health status for public display
        health_status = "error"
        if info.community_config:
            try:
                health_status = compute_community_health(info.community_config)["status"]
            except (AttributeError, KeyError, TypeError) as e:
                logger.error(
                    "Failed to compute health for community %s: %s",
                    info.id,
                    e,
                    exc_info=True,
                )

        # What a request runs, which is not what the community configures when it names a
        # Bedrock model this deployment cannot serve: the widget would call that model
        # the community default while the server answers with Claude.
        default_model, default_provider = _effective_default(info, settings)
        # A community writes a model class ("haiku") or an old id; the widget compares
        # this with the ids of offered_models, so say the id it runs. Not an offered model
        # (a slug the community runs over OpenRouter): as written.
        with contextlib.suppress(ValueError):
            default_model = normalize_model(default_model)

        return CommunityConfigResponse(
            id=info.id,
            name=info.name,
            description=info.description,
            default_model=default_model,
            default_model_provider=default_provider,
            offered_models=[
                OfferedModelResponse(
                    id=model_id, label=label, platform_only=model_id in BEDROCK_MODELS
                )
                for model_id, label in OFFERED_MODELS.items()
                # A model the server cannot run would fail on first use, so it is
                # not offered. The Bedrock ones need the deployment's Bedrock key, and
                # are routed only from a request that resolves to the Anthropic
                # provider: this community's own Anthropic key, or else the platform's.
                if model_id not in BEDROCK_MODELS
                or _serves_bedrock_models(settings, info.community_config)
            ],
            widget=WidgetConfigResponse(**widget_cfg.resolve(info.name, logo_url=conv_logo)),
            status=health_status,
            **_client_tool_config(info.community_config),
        )

    @router.get("/logo")
    async def get_community_logo() -> FileResponse:
        """Serve the community's logo file.

        Looks for a ``logo.*`` file (SVG, PNG, JPG, WEBP) in the
        community's assistants folder.  Returns 404 if none exists.
        """
        logo_path = find_logo_file(community_id)
        if logo_path is None:
            raise HTTPException(status_code=404, detail="No logo found for this community")

        # Guard against file disappearing between detection and serving
        try:
            logo_path.stat()
        except OSError:
            logger.warning("Logo file disappeared or became unreadable: %s", logo_path)
            raise HTTPException(status_code=404, detail="No logo found for this community")

        media_type = _LOGO_MEDIA_TYPES.get(logo_path.suffix.lower(), "application/octet-stream")
        headers: dict[str, str] = {"Cache-Control": "public, max-age=86400"}
        # Prevent script execution in SVGs opened via direct navigation
        if logo_path.suffix.lower() == ".svg":
            headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'"

        return FileResponse(
            logo_path,
            media_type=media_type,
            filename=f"{community_id}-logo{logo_path.suffix}",
            headers=headers,
        )

    @router.get("/runtime/{file_name}")
    async def get_runtime_wheel(file_name: str) -> Response:
        """Serve one wheel the community's lock overlay lists, for the browser runtime.

        Only names the overlay lists are served, found by lookup rather than by
        joining the request onto the disk, and only while the community offers the
        client tools that runtime is for, which is when /config sends the overlay.
        The bytes are the ones hashed against the overlay's sha256, which Pyodide
        checks again as it loads them. Immutable for a year: a wheel's name is its
        identity.

        A 404 means there is no such wheel. An overlay that does not verify is a 503
        instead, so the edge neither caches it nor reports a broken deployment as a
        missing file.
        """
        config = info.community_config
        not_found = HTTPException(status_code=404, detail="No such runtime file")
        if config is None or not _offered_client_tools(config):
            raise not_found
        lockfile = _runtime_lockfile(config)
        if lockfile is None:
            raise not_found
        try:
            wheel = runtime_wheel(_ASSISTANTS_DIR / config.id, lockfile, file_name)
        except RuntimeLockError as err:
            _log_unusable_lock(config.id, err)
            raise HTTPException(
                status_code=503, detail="This community's browser runtime is unavailable"
            ) from None
        if wheel is None:
            raise not_found
        return Response(
            content=wheel,
            media_type="application/octet-stream",
            headers={"Cache-Control": RUNTIME_WHEEL_CACHE_CONTROL},
        )

    # -----------------------------------------------------------------------
    # Per-community Metrics Endpoints
    # -----------------------------------------------------------------------

    def _require_community_access(auth: AuthScope) -> None:
        """Raise 403 if the scoped key cannot access this community."""
        if not auth.can_access_community(community_id):
            raise HTTPException(
                status_code=403,
                detail=f"Your API key does not have access to {community_id} metrics",
            )

    @router.get("/metrics")
    async def community_metrics(auth: RequireScopedAuth) -> dict[str, Any]:
        """Get metrics summary for this community. Requires admin or community key."""
        _require_community_access(auth)
        try:
            with metrics_connection() as conn:
                return get_community_summary(community_id, conn)
        except sqlite3.Error:
            logger.exception("Failed to query metrics for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

    @router.get("/metrics/usage")
    async def community_usage(
        auth: RequireScopedAuth,
        period: str = Query(
            default="daily",
            description="Time bucket period",
            pattern="^(daily|weekly|monthly)$",
        ),
    ) -> dict[str, Any]:
        """Get time-bucketed usage stats for this community. Requires admin or community key."""
        _require_community_access(auth)
        try:
            with metrics_connection() as conn:
                return get_usage_stats(community_id, period, conn)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        except sqlite3.Error:
            logger.exception("Failed to query usage stats for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

    @router.get("/metrics/quality")
    async def community_quality(
        auth: RequireScopedAuth,
        period: str = Query(
            default="daily",
            description="Time bucket period",
            pattern="^(daily|weekly|monthly)$",
        ),
    ) -> dict[str, Any]:
        """Get quality metrics for this community. Requires admin or community key."""
        _require_community_access(auth)
        try:
            with metrics_connection() as conn:
                return get_quality_metrics(community_id, conn, period)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        except sqlite3.Error:
            logger.exception("Failed to query quality metrics for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

    @router.get("/metrics/quality/summary")
    async def community_quality_summary(auth: RequireScopedAuth) -> dict[str, Any]:
        """Get overall quality summary for this community. Requires admin or community key."""
        _require_community_access(auth)
        try:
            with metrics_connection() as conn:
                return get_quality_summary(community_id, conn)
        except sqlite3.Error:
            logger.exception("Failed to query quality summary for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

    # -----------------------------------------------------------------------
    # Per-community Public Metrics Endpoints (no auth required)
    # -----------------------------------------------------------------------

    @router.get("/metrics/public")
    async def community_metrics_public() -> dict[str, Any]:
        """Get public metrics summary for this community.

        Returns request counts, error rate, top tools, and config health.
        No tokens, costs, or model information exposed.
        """
        try:
            with metrics_connection() as conn:
                result = get_public_community_summary(community_id, conn)
        except sqlite3.Error:
            logger.exception("Failed to query public metrics for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

        # Add config health alongside usage metrics
        fallback_health: dict[str, Any] = {
            "status": "error",
            "api_key": "missing",
            "documents": 0,
            "warnings": ["Community configuration not found"],
        }
        if info.community_config:
            try:
                health = compute_community_health(info.community_config)
                # Sanitize warnings for public endpoint: strip env var names
                public_warnings = [w for w in health["warnings"] if "Environment variable" not in w]
                if health["api_key"] == "missing" and not public_warnings:
                    public_warnings = [
                        "API key not configured; using shared platform key. "
                        "This is for demonstration only and is not sustainable."
                    ]
                result["config_health"] = {
                    "status": health["status"],
                    "api_key": health["api_key"],
                    "documents": health["documents"],
                    "warnings": public_warnings,
                }
            except (AttributeError, KeyError, TypeError) as e:
                logger.error(
                    "Failed to compute health for community %s: %s",
                    community_id,
                    e,
                    exc_info=True,
                )
                result["config_health"] = fallback_health
        else:
            result["config_health"] = fallback_health

        # Derive available tools from community config
        if info.community_config:
            try:
                config = info.community_config
                tools = []
                if config.documentation:
                    tools.append(f"retrieve_{config.id}_docs")
                if config.github and config.github.repos:
                    tools.append(f"search_{config.id}_discussions")
                    tools.append(f"list_{config.id}_recent")
                if config.citations and (config.citations.queries or config.citations.dois):
                    tools.append(f"search_{config.id}_papers")
                if config.docstrings and config.docstrings.repos:
                    tools.append(f"search_{config.id}_code_docs")
                if config.faq_generation and config.mailman:
                    tools.append(f"search_{config.id}_faq")
                if config.discourse:
                    tools.append(f"search_{config.id}_forum")
                if config.procedures:
                    tools.append(GET_PROCEDURE_TOOL_NAME)
                result["available_tools_list"] = tools
            except (AttributeError, TypeError) as e:
                logger.error(
                    "Failed to derive tools for community %s: %s",
                    community_id,
                    e,
                    exc_info=True,
                )
                result["available_tools_list"] = []
        else:
            result["available_tools_list"] = []

        return result

    @router.get("/metrics/public/usage")
    async def community_usage_public(
        period: str = Query(
            default="daily",
            description="Time bucket period",
            pattern="^(daily|weekly|monthly)$",
        ),
    ) -> dict[str, Any]:
        """Get public time-bucketed usage stats for this community.

        Returns request counts and errors per time bucket.
        No tokens or costs exposed.
        """
        try:
            with metrics_connection() as conn:
                return get_public_usage_stats(community_id, period, conn)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        except sqlite3.Error:
            logger.exception("Failed to query public usage stats for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Metrics database is temporarily unavailable.",
            )

    @router.get("/faq", response_model=FAQFeedResponse)
    async def community_faq(
        response: Response,
        q: str | None = Query(
            default=None,
            description="Optional full-text search phrase. If omitted, browses all entries.",
            max_length=200,
        ),
        category: str | None = Query(
            default=None,
            description="Filter by category (how-to, troubleshooting, reference, etc.)",
            max_length=50,
        ),
        min_quality: float = Query(
            default=0.0, ge=0.0, le=1.0, description="Minimum quality score"
        ),
        limit: int = Query(default=50, ge=1, le=200, description="Page size"),
        offset: int = Query(default=0, ge=0, description="Pagination offset"),
    ) -> FAQFeedResponse:
        """Public, read-only FAQ feed for this community.

        Returns synthesized question/answer entries generated from the
        community's mailing-list and forum archives. Disabled by default;
        a community opts in via ``public_feeds.faq: true`` in its config.
        Email addresses are redacted from the output. ``total`` is the full
        match count before pagination, in both browse and search modes.
        """
        config = info.community_config
        if config is None or config.public_feeds is None or not config.public_feeds.faq:
            raise HTTPException(
                status_code=404,
                detail="Public FAQ feed is not enabled for this community.",
            )

        try:
            entries, total = list_faq_entries(
                project=community_id,
                limit=limit,
                offset=offset,
                query=q,
                category=category,
                min_quality=min_quality,
            )
        except sqlite3.Error:
            logger.exception("Failed to query FAQ feed for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Knowledge database is temporarily unavailable.",
            )
        except Exception:
            logger.exception("Unexpected error serving FAQ feed for community %s", community_id)
            raise HTTPException(
                status_code=500,
                detail="An unexpected error occurred while building the FAQ feed.",
            )

        # Public, read-only data; cacheable like the other /…/public endpoints.
        response.headers["Cache-Control"] = "public, max-age=3600"
        return FAQFeedResponse(
            community_id=community_id,
            total=total,
            limit=limit,
            offset=offset,
            entries=[_faq_result_to_response(e) for e in entries],
        )

    @router.get("/citations", response_model=CitationsFeedResponse)
    async def community_citations(response: Response) -> CitationsFeedResponse:
        """Public, read-only citation dashboard for this community.

        Returns per-year counts of papers citing the community's canonical
        works, plus a stacked breakdown keyed by the cited DOI (the shape
        behind a citations-per-year chart). Disabled by default; a community
        opts in via ``public_feeds.citations: true`` in its config.
        """
        config = info.community_config
        if config is None or config.public_feeds is None or not config.public_feeds.citations:
            raise HTTPException(
                status_code=404,
                detail="Public citations feed is not enabled for this community.",
            )

        try:
            stats = get_citation_stats(project=community_id)
        except sqlite3.Error:
            logger.exception("Failed to query citations for community %s", community_id)
            raise HTTPException(
                status_code=503,
                detail="Knowledge database is temporarily unavailable.",
            )
        except Exception:
            logger.exception(
                "Unexpected error serving citations feed for community %s", community_id
            )
            raise HTTPException(
                status_code=500,
                detail="An unexpected error occurred while building the citations feed.",
            )

        canonical_dois = list(config.citations.dois) if config.citations else []
        labels = dict(config.citations.paper_labels) if config.citations else {}

        response.headers["Cache-Control"] = "public, max-age=3600"
        return CitationsFeedResponse(
            community_id=community_id,
            total=stats.total,
            per_year=stats.per_year,
            by_paper=stats.by_paper,
            canonical_dois=canonical_dois,
            labels=labels,
        )

    return router


# ---------------------------------------------------------------------------
# Metrics Helpers
# ---------------------------------------------------------------------------


def _sse_safe_tool_output(tool_output: Any) -> str:
    """Render a tool's `on_tool_end` output for the `tool_end` SSE event.

    `tool_output` is the `ToolMessage` LangGraph's `ToolNode` built, not the tool's
    raw return value, and `str()` on it prints its `content` in full. That was safe
    while `content` was a string. An MCP tool can now return a block list carrying a
    base64 PNG (`src.tools.mcp_client._content_of`), and `str()` would stream it.

    So a block list keeps only what is known to be text: each text block's text, and
    a one-line placeholder naming any other block's type. That fails closed for a
    block spelling nobody has written yet. String content renders exactly as
    `str(tool_output)` always has; nothing reads this field today beyond a log line
    in the widget, so the rendering is for people reading the stream.
    """
    if not tool_output:
        return ""
    content = getattr(tool_output, "content", tool_output)
    if not isinstance(content, list):
        return str(tool_output)
    parts: list[str] = []
    for block in content:
        if isinstance(block, str):
            parts.append(block)
        elif isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text", "")))
        else:
            kind = block.get("type", "unknown") if isinstance(block, dict) else type(block).__name__
            parts.append(f"[{kind} block, not shown in this event]")
    return "\n".join(parts)


def _tool_start_sse_event(community_id: str, tool_name: str, tool_input: Any) -> dict[str, Any]:
    """The `tool_start` event of a tool that `community_id`'s assistant runs.

    That of `ask_community` also names the assistant being asked, in `community_name`, so
    that a client can say so without knowing the registry. An id that the tool will refuse
    has no name to give, and the field is left out.
    """
    args = tool_input if isinstance(tool_input, dict) else {}
    event: dict[str, Any] = {"event": "tool_start", "name": tool_name, "input": args}
    if tool_name == ASK_COMMUNITY_TOOL_NAME:
        # Compared as the tool compares it.
        asked = str(args.get("community_id", "")).strip()
        name = next((p.short_name for p in _peers_of(community_id) if p.id == asked), "")
        if name:
            event["community_name"] = name
    return event


#: The longest tool name a `tool_call` event carries. The name is the model's output,
#: not a value this server chose, so it is bounded before it goes to the client.
_TOOL_CALL_NAME_MAX_CHARS = 128


def _tool_call_sse_events(
    chunk: Any, run_id: Any, announced: set[tuple[Any, ...]]
) -> list[dict[str, str]]:
    """The `tool_call` events a streamed model chunk starts: one per call, named only.

    `on_tool_start` fires once a tool starts executing, which is after the model has
    finished writing the call. For a long code call that is many seconds with no event,
    so the widget could only say it was waiting. The first chunk that names a call is
    the earliest the reader can be told what is coming, so a `tool_call` event carrying
    the tool's name, never its arguments (which can be long or private), is sent then.

    Providers shape `tool_call_chunks` differently. Anthropic and Bedrock put the name
    and id on the first chunk of a content block and only the block's `index` on the
    rest; OpenAI-style streams (OpenRouter through LiteLLM) do the same with the call's
    position as `index`, and some repeat the name on later chunks. So a call is known by
    its `index` when it has one, else by its `id`, else by its name, within its model
    run: `run_id` keeps the runs of one turn apart, since their indices restart at 0.
    `announced` belongs to the caller, one per stream, and remembers what was sent.

    The `start_analysis` call is never announced: it is not a tool the reader's client
    runs or shows, it ends the quick turn and the stream moves on to the analysis run.

    Never raises. This is a courtesy to the reader, and a stream must not fail over it.
    """
    try:
        call_chunks = getattr(chunk, "tool_call_chunks", None)
        if not call_chunks or not isinstance(call_chunks, list):
            return []
        events: list[dict[str, str]] = []
        for call in call_chunks:
            if not isinstance(call, dict):
                continue
            name = call.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            if name.strip() == START_ANALYSIS_TOOL_NAME:
                # Not a tool the reader's client runs or shows: calling it ends the quick
                # turn and the stream moves on to the analysis run. Announcing it would
                # leave a "writing" label with no tool_start or tool_end after it.
                continue
            index = call.get("index")
            call_id = call.get("id")
            if isinstance(index, int):
                slot: tuple[Any, ...] = (run_id, "index", index)
            elif isinstance(call_id, str) and call_id:
                slot = (run_id, "id", call_id)
            else:
                slot = (run_id, "name", name)
            if slot in announced:
                continue
            announced.add(slot)
            events.append({"event": "tool_call", "name": name.strip()[:_TOOL_CALL_NAME_MAX_CHARS]})
        return events
    except Exception:
        logger.warning("Could not read the tool calls in a streamed model chunk", exc_info=True)
        return []


def _extract_token_usage(event_data: dict) -> tuple[int, int, int, int]:
    """Extract token counts from an on_chat_model_end event.

    Returns (input_tokens, output_tokens, cache_read_tokens,
    cache_creation_tokens), defaulting to all zeros when usage metadata is
    absent or malformed. Never raises; metrics collection must not disrupt
    user-facing streams. See ``src.metrics.db.extract_token_usage`` for the
    non-streaming equivalent and why input_tokens already includes the two
    cache fields.
    """
    try:
        ai_msg = event_data.get("output")
        usage = getattr(ai_msg, "usage_metadata", None) if ai_msg else None
        if not usage or not isinstance(usage, dict):
            return 0, 0, 0, 0
        details = usage.get("input_token_details") or {}
        if not isinstance(details, dict):
            details = {}
        return (
            usage.get("input_tokens") or 0,
            usage.get("output_tokens") or 0,
            details.get("cache_read") or 0,
            resolve_cache_creation_tokens(details),
        )
    except Exception:
        # DEBUG is invisible at this repo's default INFO level, so a genuine
        # extraction bug would silently show up as a free request on the
        # dashboard instead of a visible log line.
        logger.warning("Failed to extract token usage from event data", exc_info=True)
        return 0, 0, 0, 0


def _claim_metrics_row(http_request: Request | None) -> None:
    """Tell the metrics middleware that a streamed request logs its own row.

    The middleware decides whether to write its stub row (no model, no tokens) as soon as
    the response starts, which for a stream is before the generator has run, so a route
    that streams calls this before it returns the ``StreamingResponse`` (issue #687). The
    generator then owes the request exactly one row: it writes it where the stream ends,
    and ``_log_unfinished_stream``, in the generator's outermost ``finally``, writes one
    when the stream ended without reaching that call (the reader disconnected, or
    something raised first). ``_log_streaming_metrics`` records that the row was written
    in ``request.state.stream_row_written``, which is separate from ``metrics_logged`` so
    the middleware stays quiet either way.
    """
    if http_request:
        http_request.state.metrics_logged = True


#: Status recorded for a stream whose reader went away before the reply finished (the
#: non-standard 499 "client closed request" that nginx also uses).
CLIENT_DISCONNECTED_STATUS = 499


def _log_unfinished_stream(
    http_request: Request | None,
    community_id: str,
    endpoint: str,
    awm: AssistantWithMetrics | None,
    tools_called: list[str],
    start_time: float,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_creation_tokens: int = 0,
    longest_prompt_tokens: int | None = None,
    tier: Tier | None = None,
    conversation_id: str | None = None,
) -> None:
    """Write the request's row when a stream ended without writing one.

    Called from a streaming generator's outermost ``finally``. Every normal ending logs
    its row just after yielding its last event, so a generator closed at (or before) that
    yield, by the reader disconnecting or by the server cancelling the task, never gets to
    it, and the middleware has been told to stay quiet (``_claim_metrics_row``). Without
    this the request would leave no row at all. The call is synchronous, so it runs to the
    end inside a closing or cancelled generator.

    A closed generator or a cancelled task is recorded as status 499 ("client
    disconnected"); an exception that escaped is recorded as 500 with its type; a
    generator that simply returned without a row is a 500 too, since that is a path that
    should have logged. The tokens are those counted so far, so a reply cut short is still
    priced for what was spent. Does nothing once the request's row exists.
    """
    if http_request is None or getattr(http_request.state, "stream_row_written", False):
        return
    escaped = sys.exc_info()[1]
    if escaped is None:
        status_code = 500
        error_message = "stream ended without logging a row"
    elif isinstance(escaped, GeneratorExit | asyncio.CancelledError):
        status_code = CLIENT_DISCONNECTED_STATUS
        error_message = "client disconnected"
    else:
        status_code = 500
        error_message = type(escaped).__name__
    _log_streaming_metrics(
        http_request=http_request,
        community_id=community_id,
        endpoint=endpoint,
        awm=awm,
        tools_called=tools_called,
        start_time=start_time,
        status_code=status_code,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read_tokens,
        cache_creation_tokens=cache_creation_tokens,
        error_message=error_message,
        longest_prompt_tokens=longest_prompt_tokens,
        tier=tier,
        conversation_id=conversation_id,
    )


def _log_streaming_metrics(
    http_request: Request | None,
    community_id: str,
    endpoint: str,
    awm: AssistantWithMetrics | None,
    tools_called: list[str],
    start_time: float,
    status_code: int,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_creation_tokens: int = 0,
    error_message: str | None = None,
    longest_prompt_tokens: int | None = None,
    request_id_suffix: str = "",
    tier: Tier | None = None,
    conversation_id: str | None = None,
) -> None:
    """Log metrics at the end of a streaming response.

    Called directly from streaming generators since middleware fires
    before streaming completes. Wrapped in try/except to never disrupt
    the SSE stream on failure. ``error_message`` says why a row that is an error
    (status 400 and up) is one.

    ``request_id_suffix`` is for a request that logs a second row: a handover logs the
    quick model's work (its run and the summary) under ``<request id>:quick``, so the
    request id the widget's feedback joins on (``done.request_id``) names one row, the
    analysis run's, and the quick row is found next to it by its prefix.

    ``tier`` is the model tier the row ran on (None for a community that does not route),
    and ``conversation_id`` groups the rows of one conversation across a handover; both
    are what ``osa metrics cost-report`` prices quick against analysis with.
    """
    try:
        duration_ms = (time.monotonic() - start_time) * 1000
        request_id = str(uuid.uuid4())
        if http_request:
            request_id = getattr(http_request.state, "request_id", request_id)
            # Mark as logged so middleware doesn't double-log
            http_request.state.metrics_logged = True
        request_id += request_id_suffix

        total_tokens = input_tokens + output_tokens
        has_tokens = total_tokens > 0
        model = awm.model if awm else None
        cost = (
            estimate_cost(
                model,
                input_tokens,
                output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_creation_tokens=cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
            )
            if has_tokens
            else None
        )

        entry = RequestLogEntry(
            request_id=request_id,
            timestamp=now_iso(),
            endpoint=endpoint,
            method="POST",
            community_id=community_id,
            duration_ms=round(duration_ms, 1),
            status_code=status_code,
            model=model,
            key_source=awm.key_source if awm else None,
            tools_called=tools_called,
            stream=True,
            tool_call_count=len(tools_called),
            langfuse_trace_id=awm.langfuse_trace_id if awm else None,
            input_tokens=input_tokens if has_tokens else None,
            output_tokens=output_tokens if has_tokens else None,
            total_tokens=total_tokens if has_tokens else None,
            estimated_cost=cost,
            error_message=error_message,
            tier=tier,
            conversation_id=conversation_id,
            share_usage=_shares_usage(http_request),
        )
        log_request(entry)
        if not request_id_suffix and http_request:
            http_request.state.stream_row_written = True
    except Exception:
        logger.exception(
            "Failed to log streaming metrics for %s (community=%s, status=%d)",
            endpoint,
            community_id,
            status_code,
        )


# ---------------------------------------------------------------------------
# Streaming Helpers
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _FailureWording:
    """The two messages that differ between ``/ask`` and a chat when a request fails.

    Attributes:
        unrecognized: What the reader is told when the failure was not a model call's (a
            tool of ours failed, say), so nothing is known about retrying. A model call
            that failed in a way a retry might fix is reported with ``_model_unavailable``.
        cannot_retry: When the provider refused the request outright (see
            ``classify_model_error``), which fails the same way every time. Short, since a
            reader takes it in at a glance; the error id that finds the log line is a field
            of the event (and in the log), not part of this text.
    """

    unrecognized: str
    cannot_retry: str


_CANNOT_RETRY_MESSAGE = (
    "The assistant could not process this request, and trying again will not help."
)

#: ``/ask`` has no conversation to start, so it offers nothing; a chat does.
_ASK_WORDING = _FailureWording(
    unrecognized="An error occurred while generating the response. Please try again.",
    cannot_retry=_CANNOT_RETRY_MESSAGE,
)
_CHAT_WORDING = _FailureWording(
    unrecognized="An error occurred while processing your request.",
    cannot_retry=f"{_CANNOT_RETRY_MESSAGE} Start a new conversation.",
)

#: Told to the reader when the provider refused a credential, by whose it was. A caller's
#: own key is theirs to check. The platform's or a community's is the operator's to fix, and
#: a new conversation helps with neither.
_KEY_REFUSED_MESSAGE = (
    "The provider refused your API key. Check that it is valid and can use this model."
)
_SERVER_KEY_MESSAGE = (
    "The assistant is unavailable because of a server problem, and trying again will not "
    "help. Please contact support."
)

#: Told to a caller whose own key hit the provider's rate limit: the model is fine, and
#: another model on the same key may be limited the same way.
_BYOK_RATE_LIMITED_MESSAGE = (
    "The provider is rate limiting your API key. Wait a moment and try again."
)


def _model_unavailable(model: str | None) -> str:
    """The reader's message for a model call that failed with no sign a retry would fail
    the same way.

    There is no automatic switch to another model (it would change what the community
    chose and what a request costs), so the reader is told which one to try (see
    ``suggest_another_model``) and asked to choose.
    """
    name = f" ({model})" if model else ""
    suggestion = suggest_another_model(model)
    advice = (
        f"Try {suggestion[1]}, or choose another model."
        if suggestion
        else ("Please choose another model.")
    )
    return f"The current model{name} is not available right now. {advice}"


def _step_limit_reached(model: str | None) -> str:
    """The reader's message for a run that used all its steps without finishing: the model
    kept calling tools (a check, fix, check loop it does not converge in) until the graph's
    step limit. Nothing was wrong with the service, so it is not called unavailable."""
    name = f" ({model})" if model else ""
    suggestion = suggest_another_model(model)
    advice = (
        f"Try {suggestion[1]}, or ask for a smaller part of the task."
        if suggestion
        else ("Try another model, or ask for a smaller part of the task.")
    )
    return f"The current model{name} used all its steps without finishing. {advice}"


def _step_limit_error(
    error: Exception, awm: AssistantWithMetrics | None, *, community_id: str
) -> HTTPException | None:
    """The response for a run that used all its steps, on an endpoint that is not streamed.

    A model that keeps calling tools until the graph's step limit is the model's behavior,
    not a fault of the service: it is logged as a warning with no traceback, and the caller
    is told what happened and which model to try, as a streamed reply is. None for any other
    error, which keeps the endpoint's generic 500.
    """
    if classify_model_error(error).kind != "step_limit":
        return None
    model = awm.model if awm else None
    logger.warning("A run used all its steps (community=%s, model=%s)", community_id, model)
    return HTTPException(status_code=500, detail=_step_limit_reached(model))


class _StreamFailure(NamedTuple):
    """A failure that ended a stream, as the stream reports it.

    Attributes:
        event: The ``error`` event to send.
        detail: What failed (the exception class and the provider's code or status, none of
            the provider's message), for the request's metrics row to say why it is an error.
    """

    event: dict[str, Any]
    detail: str


def _stream_failure_event(
    error: Exception,
    *,
    community_id: str,
    model: str | None,
    endpoint: str,
    request_id: str | None,
    wording: _FailureWording,
    key_source: Literal["byok", "community", "platform"] | None,
    session_id: str | None = None,
    after_retry: bool,
) -> _StreamFailure:
    """Log a failure that ended a stream and build the ``error`` event the reader gets.

    The log says which failure it was (the exception class, the provider's code or status,
    and whether a retry can succeed). A throttle, and the caller's own key being refused
    (theirs to fix, and nothing the operator did), and a run that used all its steps (the
    model's behavior, not a fault of the service), are WARNING. Everything else is ERROR,
    including a provider outage (the service unavailable, the connection lost, or a read
    that timed out) in whichever phase of the call it came, so that an alert on ERROR sees
    it. The traceback is left off where the line already says all there is: the three
    WARNINGs, and an outage that was not worth a retry (one that came before the response
    began, or a read that timed out). It is kept for a failure that cannot clear, one that was worth a
    retry and reached the reader anyway (the retry failed, or output was already shown, or it
    came too late), a platform or community key the provider refused, and any exception that
    is not a recognized model-provider error (a tool of ours failing is one, and its
    traceback is the only clue).

    The reader is told what is honest: a failure no retry can fix says so, a refused
    credential says whose it is, a throttle on the caller's own key says so, a run that used
    all its steps says so, any other model-call failure is reported as the model being
    unavailable, and the last two name another model to try (``suggested_model`` on the
    event). A failure that is not a model call's keeps the stream's own wording.

    Args:
        error: What the stream raised.
        community_id: For the log.
        model: The model the request ran, for the log and for the message that names it.
        endpoint: The endpoint, for the log.
        request_id: The request's id, for the log.
        wording: What the reader is told, in this stream's words.
        key_source: Whose key paid for the request, or None when it never got as far as
            choosing one.
        session_id: The chat session, for the log.
        after_retry: Whether this failure survived a retry (``RetryState.failed_after_retry``),
            which keeps the traceback (and makes the line an ERROR even for a throttle or a
            refused key) and adds "(after one retry)" to the detail.

    Returns:
        The event to send: ``message``, an ``error_id`` (the key of the log line) and the
        ``request_id`` (the key of the metrics row), which are for a report and not part of
        what the reader is shown, ``retryable`` when known, and ``suggested_model`` when the
        message names a model to try. And the failure's detail, for that row's
        ``error_message``.
    """
    failure = classify_model_error(error)
    detail = f"{failure.detail} (after one retry)" if after_retry else failure.detail
    error_id = str(uuid.uuid4())
    refused_callers_key = failure.kind == "unauthorized" and key_source == "byok"
    if refused_callers_key:
        summary = "Model call failed while streaming, the caller's own API key was refused"
    elif failure.kind == "step_limit":
        summary = "A run used all its steps"
    elif failure.from_provider:
        summary = "Model call failed while streaming"
    else:
        summary = "Unexpected streaming error"
    clears_by_itself = failure.from_provider and bool(failure.retryable)
    # A failure that was worth a retry and still reached the reader (the retry failed, or it
    # was too late to make one) is an outage, not a blip: the cheap remedy is spent or ruled
    # out, so its traceback is kept, like one that cannot clear.
    needs_traceback = (
        after_retry or failure.worth_retrying_now or not (clears_by_itself or refused_callers_key)
    )
    # An outage before the response began, or a read that timed out, is no less an outage
    # than a stream cut short: it reaches ERROR too, without a traceback its line already
    # names (the class and code).
    outage = failure.kind in ("unavailable", "connection", "timeout")
    logger.log(
        logging.ERROR if (needs_traceback or outage) else logging.WARNING,
        "%s (ID: %s) for %s (community=%s, model=%s, request_id=%s, session=%s): "
        "%s [retryable=%s]: %s",
        summary,
        error_id,
        endpoint,
        community_id,
        model,
        request_id,
        session_id,
        detail,
        failure.retryable_label,
        exception_text(error),
        exc_info=needs_traceback,
        extra={
            "error_id": error_id,
            "community_id": community_id,
            "model": model,
            "request_id": request_id,
            "endpoint": endpoint,
            "error_type": type(error).__name__,
            "failure_kind": failure.kind,
            "retryable": failure.retryable,
            "key_source": key_source,
        },
    )
    suggested: tuple[str, str] | None = None
    if failure.kind == "throttled" and key_source == "byok":
        message = _BYOK_RATE_LIMITED_MESSAGE
    elif failure.kind == "step_limit":
        message = _step_limit_reached(model)
        suggested = suggest_another_model(model)
    elif failure.retryable is not False:
        message = _model_unavailable(model) if failure.from_provider else wording.unrecognized
        if failure.from_provider:
            suggested = suggest_another_model(model)
    elif failure.kind == "unauthorized":
        message = _KEY_REFUSED_MESSAGE if refused_callers_key else _SERVER_KEY_MESSAGE
    else:
        message = wording.cannot_retry
    event: dict[str, Any] = {
        "event": "error",
        "message": message,
        "error_id": error_id,
        "request_id": request_id,
    }
    if failure.retryable is not None:
        event["retryable"] = failure.retryable
    if suggested:
        # The model the message names, for a client that can offer to send the question
        # again with it (the widget does).
        event["suggested_model"] = {"id": suggested[0], "label": suggested[1]}
    return _StreamFailure(event, detail)


async def _stream_ask_response(
    community_id: str,
    question: str,
    byok: ByokCredential | None,
    origin: str | None,
    user_id: str | None,
    page_context: PageContext | None = None,
    requested_model: str | None = None,
    http_request: Request | None = None,
) -> AsyncGenerator[str, None]:
    """Stream response for ask endpoint with JSON-encoded SSE events.

    Event format:
        data: {"event": "content", "content": "text chunk"}
        data: {"event": "thinking"}
        data: {"event": "tool_call", "name": "tool_name"}
        data: {"event": "tool_start", "name": "tool_name", "input": {...}}
               (`ask_community` adds `community_name`, see _tool_start_sse_event)
        data: {"event": "tool_end", "name": "tool_name", "output": {...}}
        data: {"event": "citation", "marker": 1, "source": "...", "title": "...", "cited_text": "..."}
        data: {"event": "warning", "message": "...", "code": "cut_off"}  (optional, before done;
               `codes` lists every kind when more than one applies)
        data: {"event": "done", "request_id": "...", "model": "...", "content": "final answer", "citations": [...],
               "usage": {...}}  (`usage`: this request's tokens, cache tokens and estimated cost, those of
               the assistants it asked included, or null;
               see ReplyUsage, whose `input_tokens` includes the cached ones)
        data: {"event": "error", "message": "error text", "error_id": "...", "request_id": "...",
               "retryable": true, "suggested_model": {"id": "claude-haiku-5-5", "label": "..."}}
               (ends the stream, no `done`; `retryable` only when known; `suggested_model` only
               when the message tells the reader to try another model, and names it)

    The `thinking` event is a liveness signal only -- it never carries the
    model's reasoning text (see src/agents/content.py's module docstring);
    clients that do not recognize it are expected to ignore it.

    `tool_call` fires once per call, when the model starts writing it, which for a
    long call is well before `tool_start` (see `_tool_call_sse_events`). It carries
    the tool's name only, and is a liveness signal like `thinking`.

    A `citation` event fires the first time a source is cited, after the text
    block it supports; its marker text (e.g. "[1]") is also appended to the
    `content` stream at that same point so a client that ignores `citation`
    events still sees the marker inline. If an adapter surfaces a
    citation-only delta before that block's text, the assembler buffers it
    until the text arrives. The final `done.content` is authoritative and
    moves generated markers to sentence boundaries before clients render or
    persist the completed answer.
    """
    start_time = time.monotonic()
    tools_called: list[str] = []
    awm: AssistantWithMetrics | None = None
    total_input_tokens = 0
    total_output_tokens = 0
    total_cache_read_tokens = 0
    total_cache_creation_tokens = 0
    longest_prompt_tokens = 0
    citation_assembler = CitationAssembler()
    announced_tool_calls: set[tuple[Any, ...]] = set()
    model_runs = ModelRuns()
    retry = RetryState()

    # Per-request id (set by metrics middleware) so the widget can attach feedback.
    request_id = getattr(http_request.state, "request_id", None) if http_request else None

    peers = PeerLedger(http_request, community_id, f"/{community_id}/ask", stream=True)

    try:
        await peers.check_budget(byok)
        awm = create_community_assistant(
            community_id,
            byok=byok,
            origin=origin,
            user_id=user_id,
            requested_model=requested_model,
            preload_docs=True,
            page_context=page_context,
            trace=_shares_usage(http_request),
            peer_ledger=peers,
        )
        graph = awm.assistant.build_graph()

        state = {
            "messages": [HumanMessage(content=question)],
            "retrieved_docs": [],
            "tool_calls": [],
        }

        stream_config = awm.langfuse_config or {}
        full_response = ""
        # Where the model run in progress began in `full_response`, and the text of the last
        # run that ended: the reader's answer is the last run's (see ModelRuns), the rest
        # is what the model wrote before a tool call. Text that arrived after the last
        # run ended (or with no run end at all) is a run's too, so it comes first.
        run_start = 0
        last_run_text = ""
        async for event in astream_events_with_retry(
            graph,
            state,
            stream_config,
            community_id=community_id,
            model=awm.model,
            endpoint=f"/{community_id}/ask",
            request_id=request_id,
            retry_state=retry,
        ):
            kind = event.get("event")

            if kind == "on_chat_model_stream":
                chunk = event.get("data", {}).get("chunk", {})
                raw_content = getattr(chunk, "content", None)
                if raw_content:
                    for block, block_index in classify_content_blocks_with_indices(raw_content):
                        if block.kind == "text":
                            if block.text:
                                full_response += block.text
                                sse_event = {"event": "content", "content": block.text}
                                yield f"data: {json.dumps(sse_event)}\n\n"
                            for sse_event in _build_citation_sse_events(
                                citation_assembler, block, block_index
                            ):
                                if sse_event["event"] == "content":
                                    full_response += encode_citation_markers(sse_event["content"])
                                yield f"data: {json.dumps(sse_event)}\n\n"
                        elif block.kind == "thinking":
                            yield f"data: {json.dumps({'event': 'thinking'})}\n\n"
                for sse_event in _tool_call_sse_events(
                    chunk, event.get("run_id"), announced_tool_calls
                ):
                    yield f"data: {json.dumps(sse_event)}\n\n"

            elif kind == "on_chat_model_end":
                inp, out, cache_read, cache_creation = _extract_token_usage(event.get("data", {}))
                total_input_tokens += inp
                total_output_tokens += out
                total_cache_read_tokens += cache_read
                total_cache_creation_tokens += cache_creation
                longest_prompt_tokens = max(longest_prompt_tokens, inp)
                model_runs.note(event.get("data", {}).get("output"))
                citation_assembler.finish_model_run()
                last_run_text = full_response[run_start:]
                run_start = len(full_response)

            elif kind == "on_tool_start":
                tool_input = event.get("data", {}).get("input", {})
                tool_name = event.get("name", "")
                if tool_name:
                    tools_called.append(tool_name)
                sse_event = _tool_start_sse_event(community_id, tool_name, tool_input)
                yield f"data: {json.dumps(sse_event)}\n\n"

            elif kind == "on_tool_end":
                tool_output = event.get("data", {}).get("output", {})
                sse_event = {
                    "event": "tool_end",
                    "name": event.get("name", ""),
                    "output": _sse_safe_tool_output(tool_output),
                }
                yield f"data: {json.dumps(sse_event)}\n\n"

        final_response = normalize_citation_markers(full_response, citation_assembler.marks)

        # A reply the model stopped at a limit, or that has no text whatever the stop
        # reason, raised nothing; say so (see turn_outcome). With no text to show it is an
        # error and no `done` follows.
        ask_endpoint = f"/{community_id}/ask"
        model_runs.warn_about_usage(
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=ask_endpoint,
            request_id=request_id,
        )
        problem = reply_problem(
            model_runs,
            reply_text=normalize_citation_markers(
                full_response[run_start:] or last_run_text, citation_assembler.marks
            ),
            code_ran=False,
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=ask_endpoint,
            request_id=request_id,
        )
        if problem is not None and problem.event == "error":
            yield f"data: {json.dumps(error_event(problem, request_id=request_id))}\n\n"
            _log_streaming_metrics(
                http_request=http_request,
                community_id=community_id,
                endpoint=ask_endpoint,
                awm=awm,
                tools_called=tools_called,
                start_time=start_time,
                status_code=502,
                input_tokens=total_input_tokens,
                output_tokens=total_output_tokens,
                cache_read_tokens=total_cache_read_tokens,
                cache_creation_tokens=total_cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
                error_message=problem.summary,
            )
            return
        warning = warning_event(problem, conversation_is_long=False)
        if warning is not None:
            yield f"data: {json.dumps(warning)}\n\n"

        sse_event = {
            "event": "done",
            "request_id": request_id,
            "model": awm.model if awm else None,
            "content": final_response,
            "citations": [
                {
                    "marker": m.marker,
                    "source": m.source,
                    "title": m.title,
                    "cited_text": m.cited_text,
                }
                for m in citation_assembler.marks
            ],
            "usage": _usage_for_event(
                awm,
                input_tokens=total_input_tokens,
                output_tokens=total_output_tokens,
                cache_read_tokens=total_cache_read_tokens,
                cache_creation_tokens=total_cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
                model_runs=model_runs,
                community_id=community_id,
                request_id=request_id,
                peers=peers,
            ),
        }
        yield f"data: {json.dumps(sse_event)}\n\n"

        # Log metrics at end of streaming
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=f"/{community_id}/ask",
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            status_code=200,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
        )

    except HTTPException as e:
        # HTTPException in streaming context (e.g., auth failure, rate limit).
        # Cannot re-raise because response headers are already sent as 200.
        logger.warning(
            "HTTP error in ask streaming for community %s: %d %s",
            community_id,
            e.status_code,
            e.detail,
        )
        sse_event = {"event": "error", "message": str(e.detail)}
        yield f"data: {json.dumps(sse_event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=f"/{community_id}/ask",
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            status_code=e.status_code,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
        )
    except ValueError as e:
        if classify_model_error(e).from_provider:
            # A provider failure that langchain-aws raised as a ValueError (a service
            # exception event it could not make a ClientError, a permissions error about
            # system tools) is the provider's, not the reader's.
            failure = _stream_failure_event(
                e,
                community_id=community_id,
                model=awm.model if awm else None,
                endpoint=f"/{community_id}/ask",
                request_id=request_id,
                wording=_ASK_WORDING,
                after_retry=retry.failed_after_retry,
                key_source=awm.key_source if awm else None,
            )
            sse_event = failure.event
            error_message = failure.detail
            status_code = 500
        else:
            # Input validation errors - user's fault, so not an error of the agent's
            logger.warning(
                "Invalid input in streaming for community %s: %s", community_id, exception_text(e)
            )
            sse_event = {
                "event": "error",
                "message": f"Invalid request: {exception_text(e)}",
                "retryable": False,
            }
            error_message = None
            status_code = 400
        yield f"data: {json.dumps(sse_event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=f"/{community_id}/ask",
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            status_code=status_code,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
            error_message=error_message,
        )
    except Exception as e:
        failure = _stream_failure_event(
            e,
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=f"/{community_id}/ask",
            request_id=request_id,
            wording=_ASK_WORDING,
            after_retry=retry.failed_after_retry,
            key_source=awm.key_source if awm else None,
        )
        yield f"data: {json.dumps(failure.event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=f"/{community_id}/ask",
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            status_code=500,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
            error_message=failure.detail,
        )

    finally:
        peers.calls.stop()
        _log_unfinished_stream(
            http_request=http_request,
            community_id=community_id,
            endpoint=f"/{community_id}/ask",
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
        )


def _finish_with_tool_request(
    session: ChatSession,
    pending_payload: dict[str, Any],
    final_state: dict[str, Any] | None,
    *,
    content: str = "",
    citations: Sequence[CitationMark] = (),
    runs_before: int = 0,
    code_runs_before: int = 0,
    peer_calls_made: int = 0,
    peer_seconds_used: float = 0.0,
    usage: dict[str, Any] | None = None,
) -> Iterator[str]:
    """End run 1 on a browser call: adopt the history, park the call, ask the client to run it.

    No `done` event follows, and that is deliberate. `done` means the assistant finished
    its turn, and this turn is not finished; it is waiting on a browser. A client that
    treated `tool_request` as a turn ending would render a reply that has not been
    written yet.

    The history is adopted whole from the graph's final state rather than reassembled
    from the stream, because the run produced more than text: the assistant message
    carrying `tool_calls`, results for any server tools called in the same batch, and a
    refusal for any second browser call. Rebuilding that from SSE events would be
    re-deriving what the graph already got right.
    """
    # Validate BEFORE mutating. Reversed, a malformed payload would leave the session
    # holding an assistant message with `tool_calls` and no parked call to answer it,
    # which the provider rejects on every later turn: the session would be permanently
    # dead with no way to repair it, because `abandon_pending_call` has nothing to
    # abandon. Build the call first and let it raise while the session is untouched.
    #
    # The citations, the run count, and the peer calls and their time travel with the parked
    # call, so the run that answers it continues the reply's numbering and knows what is left.
    # `content` is this run's text with its markers normalized, which the reader would
    # otherwise only ever have in its raw streamed form.
    pending = PendingClientCall.from_state(
        pending_payload,
        carried_citations=citations,
        runs_before=runs_before,
        code_runs_before=code_runs_before,
        peer_calls_made=peer_calls_made,
        peer_seconds_used=peer_seconds_used,
    )
    session.replace_history(final_state.get("messages", []) if final_state else [])
    session.set_pending_call(pending)
    event = pending.to_request_event(session.session_id, content, usage=usage)
    yield f"data: {json.dumps(event)}\n\n"


async def _stream_chat_response(
    community_id: str,
    session: ChatSession,
    byok: ByokCredential | None,
    origin: str | None,
    user_id: str | None,
    requested_model: str | None = None,
    page_context: PageContext | None = None,
    http_request: Request | None = None,
    declared_client_tools: set[str] | None = None,
    initial_messages: list[BaseMessage] | None = None,
    endpoint: str | None = None,
    carried_citations: Sequence[CitationMark] = (),
    browser_runs_answered: int = 0,
    code_runs_answered: int = 0,
    turn_claimed: bool = False,
    peer_calls: PeerCalls | None = None,
) -> AsyncGenerator[str, None]:
    """Stream assistant response as JSON-encoded Server-Sent Events.

    Event format:
        data: {"event": "content", "content": "text chunk"}
        data: {"event": "thinking"}
        data: {"event": "tool_call", "name": "tool_name"}
        data: {"event": "tool_start", "name": "tool_name", "input": {...}}
               (`ask_community` adds `community_name`, see _tool_start_sse_event)
        data: {"event": "tool_end", "name": "tool_name", "output": {...}}
        data: {"event": "session", "session_id": "..."}  (sent first)
        data: {"event": "handover", "stage": "summarizing"}
        data: {"event": "handover", "stage": "summarized", "messages": 4, "words": 90,
               "summary": "...", "degraded": true}  (`degraded` only when the quick model
               failed and the summary is the reader's own words)
        data: {"event": "handover", "stage": "started", "session_id": "...", "model": "..."}
               (see "Handover" below; only a community that routes between two models)
        data: {"event": "citation", "marker": 1, "source": "...", "title": "...", "cited_text": "..."}
        data: {"event": "warning", "message": "...", "code": "cut_off"}  (optional, before done;
               `codes` lists every kind when more than one applies)
        data: {"event": "done", "session_id": "...", "request_id": "...", "model": "...", "content": "final answer", "citations": [...],
               "usage": {...}, "mode": "quick"}  (`usage`: this run's tokens, cache tokens and
               estimated cost, those of the assistants it asked included, or null; see ReplyUsage, whose `input_tokens` includes the
               cached ones; `mode`: "quick" or "analysis", the tier the turn ran on, present
               only on a request that is routed between the two)
        data: {"event": "error", "message": "error text", "error_id": "...", "request_id": "...",
               "retryable": true, "suggested_model": {"id": "claude-haiku-5-5", "label": "..."}}
               (ends the stream, no `done`; `retryable` only when known; `suggested_model` only
               when the message tells the reader to try another model, and names it)

    **Handover.** A community that sets `quick_model` and `analysis_model` answers most
    turns on the quick model. A turn that asks to run code, plot or analyze, or in which the
    quick model calls `start_analysis`, moves to the analysis model, never by switching
    models inside a session (issue #522) but into a NEW session. When the conversation has
    earlier turns, three `handover` events come first, in this order: `summarizing`; then
    `summarized`, with the summary the analysis model is told (at most 150 words, written
    by the quick model), `messages`, how many earlier messages it stands for, and `words`;
    then `started`, with the new `session_id` and the analysis `model`. The analysis run
    then streams as any turn does, on the new session: its own `session` event and
    `done.session_id` carry the new id, which the client adopts. The old session is left as
    it was, valid and on the quick model. A first message has no earlier turns to
    summarize: its own session is flipped to analysis and no `handover` event is sent.
    A session that is already in analysis stays there. Routing applies only to a request
    that declares `execute_code` and names no `model`, and `/chat/resume` always runs on
    its session's tier. A client that does not know the `handover` events ignores them.

    The `thinking` event is a liveness signal only -- it never carries the
    model's reasoning text (see src/agents/content.py's module docstring);
    clients that do not recognize it are expected to ignore it.

    A reply gets at most one `warning`, because a widget that predates stacked warnings
    (a pinned embed) keeps one warning element and a second event would overwrite the
    first unread. `code` names the kind
    (`cut_off`, `long_conversation`); when a reply was cut off in a long conversation
    the one event says both, with `code` `cut_off` and `codes` listing each. `message`
    is the text to show, and a client that ignores `code` is unaffected.

    An `error` for a failed model call or a reply with nothing in it carries `error_id`
    (the key of its log line) and `request_id` (the key of the request's row in the
    metrics) for a report to quote; `message` is all there is to show.

    `tool_call` fires once per call when the model starts writing it, before any
    `tool_start`, and for a browser call before its `tool_request` (see
    `_tool_call_sse_events`). It carries the tool's name only.

    A `citation` event fires the first time a source is cited after the text
    block it supports; its marker text is also appended to the `content`
    stream at that point (see _stream_ask_response's docstring for the full
    rationale). `done.content` is authoritative and contains the normalized
    answer that is persisted in session history, while `done.citations`
    repeats the full citation list.

    A run that ends on a browser call sends `tool_request` instead of `done`,
    carrying that run's normalized `content`, every citation the reply has so
    far, and that run's `usage`. The next run (`/chat/resume`) passes the citations back as
    `carried_citations` and continues the numbering, so a reply of several runs numbers
    its sources as the one reply the reader sees: the final `done.citations` lists every
    run's sources, and `done.content` carries only the final run's text. `done.usage`
    likewise covers only the final run, so a client adds up the runs' usage.

    `browser_runs_answered` is how many browser results this reply has already sent
    back; the run may request at most `MAX_BROWSER_RUNS_PER_REPLY` in total.
    `code_runs_answered` is how many of those were runs of code the widget keeps on the
    reply (`PendingClientCall.runs_code`): a reply with one is shown even when it ends
    with no text, so it is what decides whether an empty ending is an error.

    `peer_calls` is what the reply's earlier runs have used of its limits on asking other
    assistants (`MAX_PEER_CALLS` and `REPLY_PEER_TIME_S`): a resume gets it from the parked call, and
    the analysis run of a handover from the quick run. None for a reply that starts here.

    `turn_claimed` is True when the caller already holds `session`'s turn (`begin_turn`):
    a handover claims the session it opens, and a first message that calls
    `start_analysis` keeps its own claim, because releasing and re-claiming across this
    function's first `yield` would leave the session open to a second request in between.
    The turn is released in this function's `finally` either way.
    """
    start_time = time.monotonic()
    tools_called: list[str] = []
    awm: AssistantWithMetrics | None = None
    total_input_tokens = 0
    total_output_tokens = 0
    total_cache_read_tokens = 0
    total_cache_creation_tokens = 0
    longest_prompt_tokens = 0
    model_runs = ModelRuns()
    retry = RetryState()
    # The tier of the model whose work this request's metrics row records, set once the
    # turn is routed (see `row_tier` below). None for a community that does not route.
    row_tier: Tier | None = None
    # Set once the turn is routed; read by the `finally` that logs an unfinished stream.
    handing_over = False

    # The metrics middleware assigns a per-request UUID. The widget attaches the one on the
    # final `done` event to a reply for feedback, which joins it back to request_log, so it
    # is only on a reply that completed normally. An `error` event carries it too, as a
    # field to quote in a report (it is the key of the request's row, where a 502 is
    # recorded); the widget reads request ids from `done` alone, so that attaches nothing.
    request_id = getattr(http_request.state, "request_id", None) if http_request else None

    # The label this turn is recorded under. `_stream_chat_response` is shared by run 1
    # (`/chat`) and run 2 (`/chat/resume`), and the metrics middleware skips its own
    # logging once this path has logged, so what is written here is the ONLY record of
    # the request. Hardcoding "/chat" folded every resume, the half that actually spends
    # the credential, into `/chat`'s numbers and made a browser turn's cost unmeasurable.
    metrics_endpoint = endpoint or f"/{community_id}/chat"

    peers = PeerLedger(
        http_request,
        community_id,
        metrics_endpoint,
        stream=True,
        conversation_id=session.conversation_id,
        calls=peer_calls or PeerCalls(),
    )

    # Send session_id immediately so the client captures it even if the
    # stream is truncated by a proxy timeout.
    sse_event = {"event": "session", "session_id": session.session_id}
    yield f"data: {json.dumps(sse_event)}\n\n"

    if not turn_claimed and not session.begin_turn():
        # Refusing is the honest answer. Running anyway means both turns write the
        # whole message list back and the later one silently discards the earlier,
        # including any browser call it had parked.
        logger.info(
            "Refused an overlapping turn on session %s",
            session.session_id,
            extra={"session_id": session.session_id, "reason": "turn_in_flight"},
        )
        yield (
            "data: "
            + json.dumps(
                {
                    "event": "error",
                    "message": (
                        "This conversation is already working on a reply. Wait for it "
                        "to finish before sending another message."
                    ),
                }
            )
            + "\n\n"
        )
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=None,
            tools_called=tools_called,
            start_time=start_time,
            status_code=409,
            error_message="a reply is already in progress on this session",
            conversation_id=session.conversation_id,
        )
        return

    try:
        # Built inside the handlers, not above them: the response headers went out
        # with the `session` event, so anything raised before this `try` would end
        # the stream with no error event and nothing logged.
        try:
            citation_assembler = CitationAssembler(carried_citations)
        except ValueError as e:
            # Not a limit the reader hit, which is what the ValueError handler below
            # reports verbatim: the parked call carried malformed citations, which is
            # a server fault and goes to the generic handler with an error id.
            raise RuntimeError(f"the parked call's citations are malformed: {e}") from e

        # Which model tier this turn runs on, or None when the request is not routed
        # (see src.agents.model_routing). A resume runs on its session's tier.
        routing_info = registry.get(community_id)
        routing_config = routing_info.community_config if routing_info else None
        resuming = initial_messages is not None
        reader_message, earlier_messages = reader_turn(session.messages)
        if session.reseeded_as and reader_message == session.reseeded_as.stored:
            # The first message of a reseeded session holds a transcript as well as the
            # reader's words; only the words can ask for analysis.
            reader_message = session.reseeded_as.reader_message
        tier = tier_for_turn(
            routing_config,
            declared_client_tools,
            requested_model,
            session_mode=session.mode,
            message=reader_message,
            resuming=resuming,
        )
        # A message that asks for analysis in a session still on the quick model: the
        # quick model writes the summary, and a new session runs the analysis.
        handing_over = tier == "analysis" and session.mode == "quick"
        if handing_over and not earlier_messages:
            # Nothing to summarize on a first message: this session simply runs analysis.
            session.mode = "analysis"
            handing_over = False
        # What this request's own row says it ran on: a handover's request row is the
        # analysis run's, but until the analysis session starts the assistant in hand is
        # the quick model, and an error before that is the quick model's.
        row_tier = "quick" if handing_over else tier

        def run_on(target: ChatSession) -> AsyncGenerator[str, None]:
            """The analysis turn on `target`, through this same path."""
            return _stream_chat_response(
                community_id,
                target,
                byok,
                origin,
                user_id,
                None,
                page_context=page_context,
                http_request=http_request,
                declared_client_tools=declared_client_tools,
                endpoint=endpoint,
                turn_claimed=True,
                peer_calls=peers.calls.for_next_run(),
            )

        quick_row_logged = False

        def log_quick_row(summary: Summary | None) -> None:
            """Log what the quick model did for a handover, as its own row, once.

            That is the quick run that called `start_analysis` (none, for a keyword
            handover) and the summary. The analysis run logs the request's own row
            under `request_id`; this one is `request_id:quick`, so a feedback vote
            (`done.request_id`) joins one row, and each row is priced at its own
            model. Nothing is logged when the quick model did no work to account for.
            """
            nonlocal quick_row_logged
            if quick_row_logged:
                return
            quick_row_logged = True
            input_tokens = total_input_tokens
            output_tokens = total_output_tokens
            cache_read = total_cache_read_tokens
            cache_creation = total_cache_creation_tokens
            longest = longest_prompt_tokens
            if summary is not None and summary.response is not None:
                s_in, s_out, s_read, s_creation = _extract_token_usage({"output": summary.response})
                input_tokens += s_in
                output_tokens += s_out
                cache_read += s_read
                cache_creation += s_creation
                longest = max(longest, s_in)
                model_runs.note(summary.response)
            if not (model_runs.runs or tools_called):
                return
            model_runs.warn_about_usage(
                community_id=community_id,
                model=awm.model if awm else None,
                endpoint=metrics_endpoint,
                request_id=request_id,
            )
            _log_streaming_metrics(
                http_request=http_request,
                community_id=community_id,
                endpoint=metrics_endpoint,
                awm=awm,
                tools_called=tools_called,
                tier=row_tier,
                conversation_id=session.conversation_id,
                start_time=start_time,
                status_code=200,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read,
                cache_creation_tokens=cache_creation,
                longest_prompt_tokens=longest,
                request_id_suffix=":quick",
            )

        def open_analysis_session() -> ChatSession:
            """The new session a handover runs the analysis on, in the same conversation."""
            analysis_session = get_or_create_session(community_id, None)
            analysis_session.conversation_id = session.conversation_id
            return analysis_session

        async def hand_over() -> AsyncGenerator[str, None]:
            """Summarize this session on the quick model; run the analysis on a new one."""
            # Handing over needs a routing config, and `awm` is built before this runs.
            assert routing_info is not None
            assert awm is not None
            analysis_route = _route_request(
                routing_info, community_id, byok, origin, None, log=False, tier="analysis"
            )
            try:
                async for line in stream_handover(
                    summarizer=awm.assistant.model,
                    history=session.handover_history(earlier_messages),
                    reader_message=reader_message,
                    open_session=open_analysis_session,
                    analysis_model=analysis_route.model,
                    run_analysis=run_on,
                    summarizer_config=awm.langfuse_config,
                    record_summary=log_quick_row,
                ):
                    yield line
            finally:
                # A no-op once the summary has been logged; the row for a request that
                # ended while the summary was being written.
                log_quick_row(None)

        routing_kwargs: dict[str, Any] = {}
        if tier is not None:
            # Only a routed request passes a tier, so a community that does not route
            # calls this exactly as it always did.
            routing_kwargs["tier"] = "quick" if handing_over else tier
        peers.tier = row_tier
        await peers.check_budget(byok)
        awm = create_community_assistant(
            community_id,
            byok=byok,
            origin=origin,
            user_id=user_id,
            requested_model=requested_model,
            preload_docs=not handing_over,
            page_context=page_context,
            declared_client_tools=declared_client_tools,
            browser_runs_left=MAX_BROWSER_RUNS_PER_REPLY - browser_runs_answered,
            session_id=session.session_id,
            trace=_shares_usage(http_request),
            peer_ledger=peers,
            **routing_kwargs,
        )
        if handing_over:
            async with contextlib.aclosing(hand_over()) as handed_over:
                async for line in handed_over:
                    yield line
            return
        graph = awm.assistant.build_graph()

        # `initial_messages` is how run 2 of a browser-execution turn seeds the graph:
        # the stored history plus the live tool result, whose images are attached here
        # and deliberately never written back to the session.
        state = {
            "messages": (
                list(initial_messages) if initial_messages is not None else session.messages.copy()
            ),
            "retrieved_docs": [],
            "tool_calls": [],
        }

        stream_config = awm.langfuse_config or {}
        full_response = ""
        # Where the model run in progress began in `full_response`, and the text of the last
        # run that ended: the reader's answer is the last run's (see ModelRuns), the rest
        # is what the model wrote before a tool call. Text that arrived after the last
        # run ended (or with no run end at all) is a run's too, so it comes first.
        run_start = 0
        last_run_text = ""
        announced_tool_calls: set[tuple[Any, ...]] = set()
        final_state: dict[str, Any] | None = None
        # Whether the run ENDED on the client_tools node, tracked as the last graph
        # node to finish. A parked call ends the run there; a node that refused
        # every client call hands back to the agent, which then finishes after
        # it. "The node ran" stopped implying "a call was parked" once refused
        # calls started going back to the model.
        ended_on_client_tools_node = False

        async for event in astream_events_with_retry(
            graph,
            state,
            stream_config,
            community_id=community_id,
            model=awm.model,
            endpoint=metrics_endpoint,
            request_id=request_id,
            session_id=session.session_id,
            retry_state=retry,
        ):
            kind = event.get("event")

            if kind == "on_chat_model_stream":
                chunk = event.get("data", {}).get("chunk", {})
                raw_content = getattr(chunk, "content", None)
                if raw_content:
                    for block, block_index in classify_content_blocks_with_indices(raw_content):
                        if block.kind == "text":
                            if block.text:
                                full_response += block.text
                                sse_event = {"event": "content", "content": block.text}
                                yield f"data: {json.dumps(sse_event)}\n\n"
                            for sse_event in _build_citation_sse_events(
                                citation_assembler, block, block_index
                            ):
                                if sse_event["event"] == "content":
                                    full_response += encode_citation_markers(sse_event["content"])
                                yield f"data: {json.dumps(sse_event)}\n\n"
                        elif block.kind == "thinking":
                            yield f"data: {json.dumps({'event': 'thinking'})}\n\n"
                for sse_event in _tool_call_sse_events(
                    chunk, event.get("run_id"), announced_tool_calls
                ):
                    yield f"data: {json.dumps(sse_event)}\n\n"

            elif kind == "on_chat_model_end":
                inp, out, cache_read, cache_creation = _extract_token_usage(event.get("data", {}))
                total_input_tokens += inp
                total_output_tokens += out
                total_cache_read_tokens += cache_read
                total_cache_creation_tokens += cache_creation
                longest_prompt_tokens = max(longest_prompt_tokens, inp)
                model_runs.note(event.get("data", {}).get("output"))
                citation_assembler.finish_model_run()
                last_run_text = full_response[run_start:]
                run_start = len(full_response)

            elif kind == "on_tool_start":
                tool_input = event.get("data", {}).get("input", {})
                tool_name = event.get("name", "")
                if tool_name:
                    tools_called.append(tool_name)
                sse_event = _tool_start_sse_event(community_id, tool_name, tool_input)
                yield f"data: {json.dumps(sse_event)}\n\n"

            elif kind == "on_tool_end":
                tool_output = event.get("data", {}).get("output", {})
                sse_event = {
                    "event": "tool_end",
                    "name": event.get("name", ""),
                    "output": _sse_safe_tool_output(tool_output),
                }
                yield f"data: {json.dumps(sse_event)}\n\n"

            elif kind == "on_chain_end":
                if not event.get("parent_ids"):
                    # The root graph's own end event carries the complete final state:
                    # every message the run produced, plus `pending_client_call` when
                    # it ended on a browser call. Identified by an empty `parent_ids`
                    # rather than by the name "LangGraph", which is an implementation
                    # detail a rename would quietly change.
                    output = event.get("data", {}).get("output")
                    if isinstance(output, dict) and "messages" in output:
                        final_state = output
                elif event.get("name") == CLIENT_TOOLS_NODE:
                    # Independent evidence that a browser call was parked, read from a
                    # different event than the state is. If the run ended on this node
                    # and the state did not come back, the two disagree, and that is
                    # checked below rather than left to fall through.
                    ended_on_client_tools_node = True
                elif event.get("name") in ("agent", "tools"):
                    # A node after client_tools means the run continued past it,
                    # so nothing was parked there.
                    ended_on_client_tools_node = False

        pending_payload = (final_state or {}).get("pending_client_call")

        if ended_on_client_tools_node and not pending_payload:
            # The run ended on the node that parks a browser call, and the state that
            # should carry the parked call did not come back. Almost certainly langgraph changed the
            # shape of its events, which is a dependency bump away at any time.
            #
            # This is raised rather than allowed to fall through, and that is the whole
            # point. Falling through produces a turn that looks completely normal: the
            # model's tool-calling message has no text, so `final_response` is empty,
            # nothing is persisted, and the client receives an ordinary `done`. The
            # model's request to run code is dropped permanently, platform-wide, with
            # every metric green and nothing to alert on.
            error_id = str(uuid.uuid4())
            logger.error(
                "Browser call was parked but the graph state did not carry it "
                "(ID: %s, session: %s, community: %s). The langgraph event shape has "
                "probably changed; see _stream_chat_response's on_chain_end branch.",
                error_id,
                session.session_id,
                community_id,
                extra={"error_id": error_id, "community_id": community_id},
            )
            yield f"data: {json.dumps({'event': 'error', 'message': 'The assistant could not start a browser task.', 'error_id': error_id})}\n\n"
            return

        if (
            pending_payload
            and tier == "quick"
            and pending_payload.get("tool") == START_ANALYSIS_TOOL_NAME
        ):
            # The quick model asked for the analysis model. Not a tool_request, because
            # no browser runs anything: the parked call is dropped with the rest of this
            # run's state, so the session never holds a tool call with no result.
            # Its row is logged by `log_quick_row`, with the summary's tokens, once the
            # summary is written (a first message has none, and logs it just below).
            tools_called.append(START_ANALYSIS_TOOL_NAME)
            if earlier_messages:
                source = hand_over()
            else:
                # A first message: no summary, and the same session runs the analysis.
                # Its claim is passed on, not released, so no request can take the
                # session while the run below sends its first event.
                session.mode = "analysis"
                log_quick_row(None)
                source = run_on(session)
            async with contextlib.aclosing(source) as handed_over:
                async for line in handed_over:
                    yield line
            return

        if pending_payload:
            # Recorded like any other tool use. `on_tool_start` never fires for a
            # client tool, on either run: run 1 parks it instead of invoking it, and
            # run 2 already has the result in the message list. Without this, per-tool
            # usage metrics read zero for browser execution forever, which is exactly
            # the number someone would later build a "which tools get used" dashboard
            # on and believe.
            tools_called.append(str(pending_payload.get("tool", "")))
            for sse_line in _finish_with_tool_request(
                session,
                pending_payload,
                final_state,
                content=normalize_citation_markers(full_response, citation_assembler.marks),
                citations=citation_assembler.marks,
                runs_before=browser_runs_answered,
                code_runs_before=code_runs_answered,
                peer_calls_made=peers.calls.made,
                peer_seconds_used=peers.calls.seconds_used,
                usage=_usage_for_event(
                    awm,
                    input_tokens=total_input_tokens,
                    output_tokens=total_output_tokens,
                    cache_read_tokens=total_cache_read_tokens,
                    cache_creation_tokens=total_cache_creation_tokens,
                    longest_prompt_tokens=longest_prompt_tokens,
                    model_runs=model_runs,
                    community_id=community_id,
                    request_id=request_id,
                    peers=peers,
                ),
            ):
                yield sse_line
            model_runs.warn_about_usage(
                community_id=community_id,
                model=awm.model if awm else None,
                endpoint=metrics_endpoint,
                request_id=request_id,
            )
            _log_streaming_metrics(
                http_request=http_request,
                community_id=community_id,
                endpoint=metrics_endpoint,
                awm=awm,
                tools_called=tools_called,
                tier=row_tier,
                conversation_id=session.conversation_id,
                start_time=start_time,
                status_code=200,
                input_tokens=total_input_tokens,
                output_tokens=total_output_tokens,
                cache_read_tokens=total_cache_read_tokens,
                cache_creation_tokens=total_cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
            )
            return

        final_response = normalize_citation_markers(full_response, citation_assembler.marks)

        # A reply the model stopped at a limit raised nothing, and neither did one that
        # came back empty for any other stop reason; say so (see turn_outcome). With no
        # text to show, and no code the widget keeps run earlier in the reply (it keeps a
        # reply that ran code, not one that only read output back), it is an error and no
        # `done` follows: a `done` with empty content is
        # dropped by the widget, and the reader would see neither an answer nor a reason.
        # Nothing is stored for it. (A parked browser call returned above, so what is left
        # here is a reply that has ended.)
        model_runs.warn_about_usage(
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=metrics_endpoint,
            request_id=request_id,
        )
        problem = reply_problem(
            model_runs,
            reply_text=normalize_citation_markers(
                full_response[run_start:] or last_run_text, citation_assembler.marks
            ),
            code_ran=code_runs_answered > 0,
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=metrics_endpoint,
            request_id=request_id,
        )
        if problem is not None and problem.event == "error":
            yield f"data: {json.dumps(error_event(problem, request_id=request_id))}\n\n"
            _log_streaming_metrics(
                http_request=http_request,
                community_id=community_id,
                endpoint=metrics_endpoint,
                awm=awm,
                tools_called=tools_called,
                tier=row_tier,
                conversation_id=session.conversation_id,
                start_time=start_time,
                status_code=502,
                input_tokens=total_input_tokens,
                output_tokens=total_output_tokens,
                cache_read_tokens=total_cache_read_tokens,
                cache_creation_tokens=total_cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
                error_message=problem.summary,
            )
            return

        # Text that is only whitespace is nothing to keep, however the reply was judged:
        # one that ran code counts as answered with no text at all. Stored, it would be
        # replayed on every later request, and Anthropic rejects a whitespace-only text
        # block, so the session would fail from then on.
        if final_response.strip():
            try:
                session.add_assistant_message(final_response)
            except ValueError as e:
                # Session limit exceeded. The reply was already paid for, so the request
                # still gets its metrics row, as a failure.
                logger.error("Session limit exceeded in streaming: %s", e)
                sse_event = {"event": "error", "message": str(e), "request_id": request_id}
                yield f"data: {json.dumps(sse_event)}\n\n"
                _log_streaming_metrics(
                    http_request=http_request,
                    community_id=community_id,
                    endpoint=metrics_endpoint,
                    awm=awm,
                    tools_called=tools_called,
                    tier=row_tier,
                    conversation_id=session.conversation_id,
                    start_time=start_time,
                    status_code=500,
                    input_tokens=total_input_tokens,
                    output_tokens=total_output_tokens,
                    cache_read_tokens=total_cache_read_tokens,
                    cache_creation_tokens=total_cache_creation_tokens,
                    longest_prompt_tokens=longest_prompt_tokens,
                    error_message=f"session limit: {e}",
                )
                return

        # Warn if conversation is approaching the token budget (87.5% of 80K).
        warning_threshold = int(DEFAULT_MAX_CONVERSATION_TOKENS * 0.875)
        # The same counter the agent budgets with, so the warning fires on the same
        # arithmetic the trimmer acts on. Two counters would mean warning at one
        # threshold and trimming at another.
        approx_tokens = count_conversation_tokens(session.messages)
        # One event for everything there is to say: a widget that predates stacked
        # warnings (a pinned embed) keeps a single warning element, so a second event
        # straight after the cut-off one would overwrite it unread, and a reply is
        # likeliest to be cut off in a long conversation.
        warning = warning_event(problem, conversation_is_long=approx_tokens > warning_threshold)
        if warning is not None:
            yield f"data: {json.dumps(warning)}\n\n"

        sse_event = {
            "event": "done",
            "session_id": session.session_id,
            "request_id": request_id,
            "model": awm.model if awm else None,
            "content": final_response,
            "citations": [
                {
                    "marker": m.marker,
                    "source": m.source,
                    "title": m.title,
                    "cited_text": m.cited_text,
                }
                for m in citation_assembler.marks
            ],
            "usage": _usage_for_event(
                awm,
                input_tokens=total_input_tokens,
                output_tokens=total_output_tokens,
                cache_read_tokens=total_cache_read_tokens,
                cache_creation_tokens=total_cache_creation_tokens,
                longest_prompt_tokens=longest_prompt_tokens,
                model_runs=model_runs,
                community_id=community_id,
                request_id=request_id,
                peers=peers,
            ),
        }
        if tier is not None:
            sse_event["mode"] = tier
        yield f"data: {json.dumps(sse_event)}\n\n"

        # Log metrics at end of streaming
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=awm,
            tools_called=tools_called,
            tier=row_tier,
            conversation_id=session.conversation_id,
            start_time=start_time,
            status_code=200,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
        )

    except HTTPException as e:
        # HTTPException in streaming context (e.g., auth failure, rate limit).
        # Cannot re-raise because response headers are already sent as 200.
        logger.warning(
            "HTTP error in chat streaming for session %s (community: %s): %d %s",
            session.session_id,
            community_id,
            e.status_code,
            e.detail,
        )
        sse_event = {"event": "error", "message": str(e.detail)}
        yield f"data: {json.dumps(sse_event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=awm,
            tools_called=tools_called,
            tier=row_tier,
            conversation_id=session.conversation_id,
            start_time=start_time,
            status_code=e.status_code,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
        )
    except ValueError as e:
        if classify_model_error(e).from_provider:
            # A provider failure that langchain-aws raised as a ValueError (a service
            # exception event it could not make a ClientError, a permissions error about
            # system tools) is the provider's, not a session limit the reader hit.
            failure = _stream_failure_event(
                e,
                community_id=community_id,
                model=awm.model if awm else None,
                endpoint=metrics_endpoint,
                request_id=request_id,
                wording=_CHAT_WORDING,
                after_retry=retry.failed_after_retry,
                key_source=awm.key_source if awm else None,
                session_id=session.session_id,
            )
            sse_event = failure.event
            error_message = failure.detail
            status_code = 500
        else:
            # Session limit errors: the reader's, so not an error of the agent's
            logger.error("Session limit error: %s", exception_text(e))
            sse_event = {"event": "error", "message": exception_text(e)}
            error_message = None
            status_code = 400
        yield f"data: {json.dumps(sse_event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=awm,
            tools_called=tools_called,
            tier=row_tier,
            conversation_id=session.conversation_id,
            start_time=start_time,
            status_code=status_code,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
            error_message=error_message,
        )
    except Exception as e:
        failure = _stream_failure_event(
            e,
            community_id=community_id,
            model=awm.model if awm else None,
            endpoint=metrics_endpoint,
            request_id=request_id,
            wording=_CHAT_WORDING,
            after_retry=retry.failed_after_retry,
            key_source=awm.key_source if awm else None,
            session_id=session.session_id,
        )
        yield f"data: {json.dumps(failure.event)}\n\n"
        _log_streaming_metrics(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=awm,
            tools_called=tools_called,
            tier=row_tier,
            conversation_id=session.conversation_id,
            start_time=start_time,
            status_code=500,
            input_tokens=total_input_tokens,
            output_tokens=total_output_tokens,
            cache_read_tokens=total_cache_read_tokens,
            cache_creation_tokens=total_cache_creation_tokens,
            longest_prompt_tokens=longest_prompt_tokens,
            error_message=failure.detail,
        )
    finally:
        peers.calls.stop()
        # Released however this generator ends: normal return, error, or the client
        # dropping the connection, which closes the generator and runs this.
        #
        # A turn that ends on an error (or on an empty reply, which stores nothing) leaves
        # the reader's message in the session with no reply after it, and that is left
        # alone on purpose: the next message lands right behind it, two human messages in
        # a row, and the model still sees what was asked. What each provider does with the
        # pair is pinned in tests/test_api/test_unanswered_user_message.py. Bedrock merges
        # them into one user message (langchain-aws runs `merge_message_runs`), and so does
        # Anthropic (langchain-anthropic's own `_merge_messages`). The OpenRouter path merges
        # nothing: LiteLLM sends two consecutive user messages, which the OpenAI-style chat
        # format allows.
        # What the request spent is the quick row's when it handed over (the analysis run,
        # on the new session, writes this request's row itself), so none is counted here.
        _log_unfinished_stream(
            http_request=http_request,
            community_id=community_id,
            endpoint=metrics_endpoint,
            awm=awm,
            tools_called=tools_called,
            start_time=start_time,
            input_tokens=0 if handing_over else total_input_tokens,
            output_tokens=0 if handing_over else total_output_tokens,
            cache_read_tokens=0 if handing_over else total_cache_read_tokens,
            cache_creation_tokens=0 if handing_over else total_cache_creation_tokens,
            longest_prompt_tokens=None if handing_over else longest_prompt_tokens,
            tier=row_tier,
            conversation_id=session.conversation_id,
        )
        session.end_turn()
