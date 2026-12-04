"""Cost estimation for LLM requests.

Model pricing table with per-token costs (USD per million tokens).
Pricing is from OpenRouter; models added incrementally so individual
prices may have different verification dates.

Also defines cost protection thresholds for blocking expensive models
on platform/community keys (not BYOK).
"""

import logging
from typing import NamedTuple

from src.core.services.anthropic_models import HAIKU, LUNA, OPENROUTER_MODEL_IDS, SONNET

logger = logging.getLogger(__name__)


class ModelRate(NamedTuple):
    """Per-token pricing for a model (USD per 1M tokens)."""

    input_per_1m: float
    output_per_1m: float


class LongPromptRate(NamedTuple):
    """The rates a model charges for a prompt longer than ``above_tokens``.

    The whole request is billed at ``rate``, not only the tokens past the line.
    """

    above_tokens: int
    rate: ModelRate


# Claude Haiku 5.5: $0.10 / $0.50 for a prompt of up to 100,000 tokens (its entry in
# MODEL_PRICING), $0.50 / $2.50 above (LONG_PROMPT_RATES).
_HAIKU_RATE = ModelRate(0.10, 0.50)
_HAIKU_LONG_PROMPT = LongPromptRate(100_000, ModelRate(0.50, 2.50))


# Source: https://openrouter.ai/api/v1/models
# Last verified: 2026-03
MODEL_PRICING: dict[str, ModelRate] = {
    # First-party Anthropic model ids (Claude on Amazon Bedrock or BYOK, src/core/services/
    # anthropic_llm.py). Kept alongside the OpenRouter-format keys below, which
    # BYOK requests through OpenRouter still need.
    HAIKU: _HAIKU_RATE,
    SONNET: ModelRate(2.00, 10.00),
    # Earlier generations of the offered classes are no longer offered (they resolve
    # to the class's current model), but request logs written before the switch still
    # name them and the dashboard prices them by this table, at the price they had.
    "claude-haiku-4-5": ModelRate(1.00, 5.00),
    "claude-sonnet-5": ModelRate(2.00, 10.00),
    # Amazon Bedrock model ids (BEDROCK_MODELS in src/core/services/anthropic_models.py).
    # Standard-tier rates from the Bedrock model cards and price list, verified
    # 2026-09-28: GPT-6 Luna at US geographic cross-Region inference, 272K input
    # tokens or fewer (the long-context rate, double, is far above what a
    # conversation here reaches); gpt-oss-120b and Qwen3 Next in-Region. All three
    # cost no more than $1 / $5, the cheap tier (Claude Haiku 4.5's old price), which
    # test_cost.py enforces. Luna's cache
    # writes ($0.1375) and reads ($0.011) are 1.25x and 0.1x its input rate, the
    # same multipliers CACHE_WRITE_MULTIPLIER and CACHE_READ_MULTIPLIER apply.
    LUNA: ModelRate(0.11, 0.55),
    "openai.gpt-oss-120b": ModelRate(0.15, 0.60),
    "qwen.qwen3-next-80b-a3b": ModelRate(0.14, 1.20),
    # Anthropic models
    # anthropic/claude-sonnet-5.5: the OpenRouter-slug form of claude-sonnet-5-5
    # above (see OPENROUTER_MODEL_IDS in src/core/services/litellm_llm.py).
    # A community whose default resolves to this slug over OpenRouter would
    # otherwise 403 as "not in the approved pricing list" even though the
    # first-party id is priced. Same rate as the first-party entry.
    OPENROUTER_MODEL_IDS[SONNET]: ModelRate(2.00, 10.00),
    OPENROUTER_MODEL_IDS[HAIKU]: _HAIKU_RATE,
    "anthropic/claude-sonnet-5": ModelRate(2.00, 10.00),
    "anthropic/claude-opus-4.6": ModelRate(5.00, 25.00),
    "anthropic/claude-opus-4.5": ModelRate(5.00, 25.00),
    "anthropic/claude-opus-4.1": ModelRate(15.00, 75.00),
    "anthropic/claude-opus-4": ModelRate(15.00, 75.00),
    "anthropic/claude-sonnet-4.6": ModelRate(3.00, 15.00),
    "anthropic/claude-sonnet-4.5": ModelRate(3.00, 15.00),
    "anthropic/claude-sonnet-4": ModelRate(3.00, 15.00),
    "anthropic/claude-haiku-4.5": ModelRate(1.00, 5.00),
    "anthropic/claude-3.7-sonnet": ModelRate(3.00, 15.00),
    "anthropic/claude-3.5-sonnet": ModelRate(6.00, 30.00),
    "anthropic/claude-3.5-haiku": ModelRate(0.80, 4.00),
    # OpenAI models
    # openai/gpt-6-luna: verified 2026-09 against https://openrouter.ai/api/v1/models
    # (the same rate as Bedrock's global inference profile; the registry id
    # openai.gpt-6-luna above is served through the us. profile instead, at $0.11 / $0.55,
    # a 10% premium: docs/adr/0014-bedrock-models-alongside-claude.md).
    OPENROUTER_MODEL_IDS[LUNA]: ModelRate(0.10, 0.50),
    "openai/gpt-5.2": ModelRate(1.75, 14.00),
    "openai/gpt-5.2-chat": ModelRate(1.75, 14.00),
    "openai/gpt-5.1": ModelRate(1.25, 10.00),
    "openai/gpt-5": ModelRate(1.25, 10.00),
    "openai/gpt-5-chat": ModelRate(1.25, 10.00),
    "openai/gpt-5-mini": ModelRate(0.25, 2.00),
    "openai/gpt-5-nano": ModelRate(0.05, 0.40),
    "openai/gpt-5-pro": ModelRate(15.00, 120.00),
    "openai/gpt-4.1": ModelRate(2.00, 8.00),
    "openai/gpt-4.1-mini": ModelRate(0.40, 1.60),
    "openai/gpt-4.1-nano": ModelRate(0.10, 0.40),
    "openai/gpt-4o": ModelRate(2.50, 10.00),
    "openai/gpt-4o-mini": ModelRate(0.15, 0.60),
    "openai/o4-mini": ModelRate(1.10, 4.40),
    "openai/o3": ModelRate(2.00, 8.00),
    "openai/o3-mini": ModelRate(1.10, 4.40),
    "openai/o3-pro": ModelRate(20.00, 80.00),
    "openai/o1": ModelRate(15.00, 60.00),
    "openai/gpt-oss-120b": ModelRate(0.04, 0.19),
    # Google models
    "google/gemini-3.1-pro-preview": ModelRate(2.00, 12.00),
    "google/gemini-3-pro-preview": ModelRate(2.00, 12.00),
    "google/gemini-3-flash-preview": ModelRate(0.50, 3.00),
    "google/gemini-2.5-pro": ModelRate(1.25, 10.00),
    "google/gemini-2.5-pro-preview": ModelRate(1.25, 10.00),
    "google/gemini-2.5-flash": ModelRate(0.30, 2.50),
    "google/gemini-2.5-flash-lite": ModelRate(0.10, 0.40),
    # DeepSeek models
    "deepseek/deepseek-v3.2": ModelRate(0.25, 0.40),
    "deepseek/deepseek-chat-v3.1": ModelRate(0.15, 0.75),
    "deepseek/deepseek-chat": ModelRate(0.32, 0.89),
    "deepseek/deepseek-r1": ModelRate(0.70, 2.50),
    "deepseek/deepseek-r1-0528": ModelRate(0.45, 2.15),
    # Qwen models
    "qwen/qwen3.5-397b-a17b": ModelRate(0.39, 2.34),
    "qwen/qwen3-next-80b-a3b-instruct": ModelRate(0.10, 1.10),
    "qwen/qwen3-235b-a22b-2507": ModelRate(0.07, 0.10),
    "qwen/qwen3-235b-a22b": ModelRate(0.45, 1.82),
    "qwen/qwen3-30b-a3b-2507": ModelRate(0.09, 0.30),
    "qwen/qwen3-coder": ModelRate(0.22, 1.00),
    "qwen/qwen3-max": ModelRate(1.20, 6.00),
    # Meta models
    "meta-llama/llama-4-maverick": ModelRate(0.15, 0.60),
    "meta-llama/llama-4-scout": ModelRate(0.08, 0.30),
    "meta-llama/llama-3.3-70b-instruct": ModelRate(0.10, 0.32),
}

# Models priced by prompt length. Keyed like MODEL_PRICING, so a model's slug on OpenRouter,
# which charges the same, is listed too.
LONG_PROMPT_RATES: dict[str, LongPromptRate] = {
    HAIKU: _HAIKU_LONG_PROMPT,
    OPENROUTER_MODEL_IDS[HAIKU]: _HAIKU_LONG_PROMPT,
}

# Validate all pricing entries at import time to catch typos
for _model_name, _rate in MODEL_PRICING.items():
    if _rate.input_per_1m < 0 or _rate.output_per_1m < 0:
        raise ValueError(
            f"Negative rate for model {_model_name}: "
            f"input={_rate.input_per_1m}, output={_rate.output_per_1m}"
        )

# Fallback rate for models not in the pricing table
_FALLBACK_RATE = ModelRate(input_per_1m=1.00, output_per_1m=3.00)

# Cost protection thresholds (USD per 1M input tokens)
# Applied only when using platform/community keys (not BYOK)
COST_WARN_THRESHOLD = 5.0  # Log warning for models above this
COST_BLOCK_THRESHOLD = 15.0  # Block requests for models above this

# Prompt-cache pricing multipliers, applied to a model's input rate.
# Matches Anthropic's own cache economics (see src/core/services/anthropic_llm.py's
# CACHE_TTLS comment): writing a cache entry costs more than a fresh input token,
# reading one back costs much less. This is a flat multiplier regardless of TTL
# ("5m" vs "1h" cache entries are both priced at the 5m write rate), which slightly
# undercounts the rarer, more expensive 1h writes -- a deliberate simplification
# since the platform defaults to (and mostly uses) the 5m TTL.
#
# These multipliers are derived from Anthropic's own pricing and applied to
# cache_read_tokens/cache_creation_tokens regardless of which provider the
# request went through. langchain_openai does populate
# input_token_details["cache_read"] when an upstream provider reports cached
# tokens, so an OpenRouter-routed request can carry cache detail too -- but
# OpenRouter's own cache economics are not published the way Anthropic's are,
# so applying this Anthropic-derived multiplier to an OpenRouter cache read is
# only an approximation, not a verified rate.
CACHE_WRITE_MULTIPLIER = 1.25
CACHE_READ_MULTIPLIER = 0.1


def estimate_cost(
    model: str | None,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int = 0,
    cache_creation_tokens: int = 0,
    *,
    longest_prompt_tokens: int | None = None,
) -> float:
    """Estimate the USD cost for a request.

    A request can be several model calls (a tool loop), and each call sends the whole
    conversation again, so the token arguments are sums over its calls. A price that
    depends on the length of a prompt (``LONG_PROMPT_RATES``) belongs to one call's
    prompt, never to that sum: five calls of 25,000 tokens are not a prompt of 125,000.

    Args:
        model: Model name (e.g., "qwen/qwen3-235b-a22b-2507" or a first-party
            Anthropic id like "claude-haiku-5-5").
        input_tokens: Total input tokens, INCLUDING any cache_read_tokens and
            cache_creation_tokens (matches langchain's usage_metadata shape,
            where input_tokens is already the true total -- see
            ``src.metrics.db.extract_token_usage``).
        output_tokens: Number of output tokens.
        cache_read_tokens: Of ``input_tokens``, how many were served from a
            prompt-cache read (priced at ``CACHE_READ_MULTIPLIER``). Defaults
            to 0 for callers with no cache detail (e.g. OpenRouter), which
            reproduces the pre-cache-aware pricing exactly.
        cache_creation_tokens: Of ``input_tokens``, how many wrote a new
            prompt-cache entry (priced at ``CACHE_WRITE_MULTIPLIER``).
            Defaults to 0.
        longest_prompt_tokens: The input tokens of the largest single model call in the
            request. The long-prompt rate applies when this is over the line. A request
            of several calls must pass it. Left out, the request is taken as one call
            and ``input_tokens`` is its prompt. When one call of several is over the line,
            the whole request is priced at the long rate, which can overstate the cost of
            the calls that were not.

    Returns:
        Estimated cost in USD, rounded to 6 decimal places.
    """
    if model and model in MODEL_PRICING:
        rate = MODEL_PRICING[model]
    else:
        if model:
            logger.warning("No pricing data for model %s, using fallback rates", model)
        rate = _FALLBACK_RATE

    prompt_tokens = input_tokens if longest_prompt_tokens is None else longest_prompt_tokens
    long_prompt = LONG_PROMPT_RATES.get(model or "")
    if long_prompt is not None and prompt_tokens > long_prompt.above_tokens:
        # Priced by prompt length: this whole request is in the higher tier.
        rate = long_prompt.rate

    # input_tokens already includes the cache read/creation tokens, so the
    # "ordinary" (fresh, uncached) portion is what's left over.
    ordinary_input_tokens = max(input_tokens - cache_read_tokens - cache_creation_tokens, 0)

    cost = (
        ordinary_input_tokens * rate.input_per_1m
        + cache_creation_tokens * rate.input_per_1m * CACHE_WRITE_MULTIPLIER
        + cache_read_tokens * rate.input_per_1m * CACHE_READ_MULTIPLIER
        + output_tokens * rate.output_per_1m
    ) / 1_000_000
    return round(cost, 6)
