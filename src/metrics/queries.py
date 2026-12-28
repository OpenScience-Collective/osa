"""Aggregation queries for the metrics database.

Provides summary statistics, usage breakdowns, and overview queries
for both per-community and cross-community metrics.
"""

import json
import logging
import sqlite3
from datetime import UTC, datetime
from typing import Any

from src.metrics.db import PEER_ROW_MARK

logger = logging.getLogger(__name__)

# A row for an assistant that another one asked (``ask_community``) is part of answering a
# request that has a row of its own. Its tokens and cost count; it is no request, turn or
# error of its own, and its duration is inside the request's.
_IS_REQUEST = f"instr(request_id, '{PEER_ROW_MARK}') = 0"

# Limits rows to the communities in the JSON array bound to ``:communities``; NULL keeps all.
# Rows logged before the middleware checked the registry can hold any first path segment.
_IS_LISTED = "(:communities IS NULL OR community_id IN (SELECT value FROM json_each(:communities)))"

# SQLite strftime patterns for time-bucketed queries
_PERIOD_FORMAT_MAP = {
    "daily": "%Y-%m-%d",
    "weekly": "%Y-W%W",
    "monthly": "%Y-%m",
}


def _as_json(communities: list[str] | None) -> str | None:
    """The value to bind to ``:communities`` in ``_IS_LISTED``."""
    return None if communities is None else json.dumps(communities)


def _validate_period(period: str) -> str:
    """Validate and return the strftime format for a period.

    Raises ValueError if period is not one of: daily, weekly, monthly.
    """
    if period not in _PERIOD_FORMAT_MAP:
        raise ValueError(f"Invalid period: {period}. Must be one of: daily, weekly, monthly")
    return _PERIOD_FORMAT_MAP[period]


def _count_tools(
    community_id: str, conn: sqlite3.Connection, limit: int = 5
) -> list[dict[str, Any]]:
    """Count tool usage from JSON arrays in the tools_called column.

    Returns top tools sorted by count descending.
    """
    tool_rows = conn.execute(
        """
        SELECT tools_called
        FROM request_log
        WHERE community_id = ? AND tools_called IS NOT NULL
        """,
        (community_id,),
    ).fetchall()
    tool_counts: dict[str, int] = {}
    for tr in tool_rows:
        try:
            tools = json.loads(tr["tools_called"])
            for tool in tools:
                tool_counts[tool] = tool_counts.get(tool, 0) + 1
        except (json.JSONDecodeError, TypeError):
            logger.warning(
                "Malformed tools_called data in request_log for community %s: %r",
                community_id,
                tr["tools_called"],
            )
    top = sorted(tool_counts.items(), key=lambda x: x[1], reverse=True)[:limit]
    return [{"tool": name, "count": count} for name, count in top]


def get_community_summary(community_id: str, conn: sqlite3.Connection) -> dict[str, Any]:
    """Get summary statistics for a single community.

    Args:
        community_id: The community identifier.
        conn: SQLite connection (with row_factory=sqlite3.Row).

    Returns:
        Dict with total_requests, total_input_tokens, total_output_tokens,
        total_tokens, avg_duration_ms, total_estimated_cost, error_rate,
        top_models, top_tools.
    """
    row = conn.execute(
        f"""
        SELECT
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as total_requests,
            COALESCE(SUM(input_tokens), 0) as total_input_tokens,
            COALESCE(SUM(output_tokens), 0) as total_output_tokens,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(AVG(CASE WHEN {_IS_REQUEST} THEN duration_ms END), 0) as avg_duration_ms,
            COALESCE(SUM(estimated_cost), 0) as total_estimated_cost,
            COUNT(CASE WHEN {_IS_REQUEST} AND status_code >= 400 THEN 1 END) as error_count
        FROM request_log
        WHERE community_id = ?
        """,
        (community_id,),
    ).fetchone()

    total = row["total_requests"]
    error_rate = row["error_count"] / total if total > 0 else 0.0

    # Top models
    model_rows = conn.execute(
        f"""
        SELECT model, COUNT(*) as count
        FROM request_log
        WHERE community_id = ? AND model IS NOT NULL AND {_IS_REQUEST}
        GROUP BY model
        ORDER BY count DESC
        LIMIT 5
        """,
        (community_id,),
    ).fetchall()

    return {
        "community_id": community_id,
        "total_requests": total,
        "total_input_tokens": row["total_input_tokens"],
        "total_output_tokens": row["total_output_tokens"],
        "total_tokens": row["total_tokens"],
        "avg_duration_ms": round(row["avg_duration_ms"], 1),
        "total_estimated_cost": round(row["total_estimated_cost"], 4),
        "error_rate": round(error_rate, 4),
        "top_models": [{"model": r["model"], "count": r["count"]} for r in model_rows],
        "top_tools": _count_tools(community_id, conn),
    }


def get_usage_stats(
    community_id: str,
    period: str,
    conn: sqlite3.Connection,
) -> dict[str, Any]:
    """Get time-bucketed usage statistics for a community.

    Args:
        community_id: The community identifier.
        period: One of "daily", "weekly", "monthly".
        conn: SQLite connection.

    Returns:
        Dict with period, community_id, and buckets list.
    """
    fmt = _validate_period(period)

    # Safe to use f-string: fmt is from _PERIOD_FORMAT_MAP whitelist, not user input
    rows = conn.execute(
        f"""
        SELECT
            strftime('{fmt}', timestamp) as bucket,
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as requests,
            COALESCE(SUM(total_tokens), 0) as tokens,
            COALESCE(AVG(CASE WHEN {_IS_REQUEST} THEN duration_ms END), 0) as avg_duration_ms,
            COALESCE(SUM(estimated_cost), 0) as estimated_cost,
            COUNT(CASE WHEN {_IS_REQUEST} AND status_code >= 400 THEN 1 END) as errors
        FROM request_log
        WHERE community_id = ?
        GROUP BY bucket
        ORDER BY bucket
        """,
        (community_id,),
    ).fetchall()

    return {
        "community_id": community_id,
        "period": period,
        "buckets": [
            {
                "bucket": r["bucket"],
                "requests": r["requests"],
                "tokens": r["tokens"],
                "avg_duration_ms": round(r["avg_duration_ms"], 1),
                "estimated_cost": round(r["estimated_cost"], 4),
                "errors": r["errors"],
            }
            for r in rows
        ],
    }


def get_overview(
    conn: sqlite3.Connection,
    registered_communities: list[str] | None = None,
) -> dict[str, Any]:
    """Get cross-community metrics overview.

    Args:
        conn: SQLite connection.
        registered_communities: If provided, the breakdown lists only these communities.
            The totals still cover every request.

    Returns:
        Dict with total stats and per-community breakdown.
    """
    # Global totals
    totals = conn.execute(
        f"""
        SELECT
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as total_requests,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(AVG(CASE WHEN {_IS_REQUEST} THEN duration_ms END), 0) as avg_duration_ms,
            COALESCE(SUM(estimated_cost), 0) as total_estimated_cost,
            COUNT(CASE WHEN {_IS_REQUEST} AND status_code >= 400 THEN 1 END) as total_errors
        FROM request_log
        """
    ).fetchone()

    total_req = totals["total_requests"]

    # Per-community breakdown
    community_rows = conn.execute(
        f"""
        SELECT
            community_id,
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as requests,
            COALESCE(SUM(total_tokens), 0) as tokens,
            COALESCE(AVG(CASE WHEN {_IS_REQUEST} THEN duration_ms END), 0) as avg_duration_ms,
            COALESCE(SUM(estimated_cost), 0) as estimated_cost
        FROM request_log
        WHERE community_id IS NOT NULL AND {_IS_LISTED}
        GROUP BY community_id
        ORDER BY requests DESC
        """,
        {"communities": _as_json(registered_communities)},
    ).fetchall()

    return {
        "total_requests": total_req,
        "total_tokens": totals["total_tokens"],
        "avg_duration_ms": round(totals["avg_duration_ms"], 1),
        "total_estimated_cost": round(totals["total_estimated_cost"], 4),
        "error_rate": round(totals["total_errors"] / total_req, 4) if total_req > 0 else 0.0,
        "communities": [
            {
                "community_id": r["community_id"],
                "requests": r["requests"],
                "tokens": r["tokens"],
                "avg_duration_ms": round(r["avg_duration_ms"], 1),
                "estimated_cost": round(r["estimated_cost"], 4),
            }
            for r in community_rows
        ],
    }


def get_token_breakdown(
    conn: sqlite3.Connection,
    community_id: str | None = None,
) -> dict[str, Any]:
    """Get token usage breakdown by model and key_source.

    Args:
        conn: SQLite connection.
        community_id: Optional filter by community.

    Returns:
        Dict with by_model and by_key_source breakdowns.
    """
    where = ""
    params: tuple = ()
    if community_id:
        where = "WHERE community_id = ?"
        params = (community_id,)

    by_model = conn.execute(
        f"""
        SELECT
            model,
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as requests,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(output_tokens), 0) as output_tokens,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(estimated_cost), 0) as estimated_cost
        FROM request_log
        {where}
        {"AND" if where else "WHERE"} model IS NOT NULL
        GROUP BY model
        ORDER BY total_tokens DESC
        """,
        params,
    ).fetchall()

    by_key_source = conn.execute(
        f"""
        SELECT
            key_source,
            COUNT(CASE WHEN {_IS_REQUEST} THEN 1 END) as requests,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(estimated_cost), 0) as estimated_cost
        FROM request_log
        {where}
        {"AND" if where else "WHERE"} key_source IS NOT NULL
        GROUP BY key_source
        ORDER BY requests DESC
        """,
        params,
    ).fetchall()

    return {
        "community_id": community_id,
        "by_model": [
            {
                "model": r["model"],
                "requests": r["requests"],
                "input_tokens": r["input_tokens"],
                "output_tokens": r["output_tokens"],
                "total_tokens": r["total_tokens"],
                "estimated_cost": round(r["estimated_cost"], 4),
            }
            for r in by_model
        ],
        "by_key_source": [
            {
                "key_source": r["key_source"],
                "requests": r["requests"],
                "total_tokens": r["total_tokens"],
                "estimated_cost": round(r["estimated_cost"], 4),
            }
            for r in by_key_source
        ],
    }


# ---------------------------------------------------------------------------
# Public query functions (no tokens, costs, or model info)
# ---------------------------------------------------------------------------


def get_public_overview(
    conn: sqlite3.Connection,
    registered_communities: list[str] | None = None,
) -> dict[str, Any]:
    """Get public metrics overview with only non-sensitive data.

    Returns request counts and error rates; no tokens, costs, or model info.
    Only counts community-scoped requests (not health checks, sync, etc.).

    Args:
        conn: SQLite connection.
        registered_communities: If provided, exactly these communities are counted
            and listed, including those with zero logged requests.

    Returns:
        Dict with total_requests, error_rate, communities_active,
        and per-community request counts.
    """
    listed = {"communities": _as_json(registered_communities)}

    # Only count community-scoped requests, not infrastructure endpoints
    totals = conn.execute(
        f"""
        SELECT
            COUNT(*) as total_requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as total_errors
        FROM request_log
        WHERE community_id IS NOT NULL AND {_IS_REQUEST} AND {_IS_LISTED}
        """,
        listed,
    ).fetchone()

    total_req = totals["total_requests"]

    community_rows = conn.execute(
        f"""
        SELECT
            community_id,
            COUNT(*) as requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as errors
        FROM request_log
        WHERE community_id IS NOT NULL AND {_IS_REQUEST} AND {_IS_LISTED}
        GROUP BY community_id
        ORDER BY requests DESC
        """,
        listed,
    ).fetchall()

    # Build community data from DB results
    community_data: dict[str, dict[str, Any]] = {}
    for r in community_rows:
        cid = r["community_id"]
        community_data[cid] = {
            "community_id": cid,
            "requests": r["requests"],
            "error_rate": round(r["errors"] / r["requests"], 4) if r["requests"] > 0 else 0.0,
        }

    # Include registered communities with zero requests
    if registered_communities:
        for cid in registered_communities:
            if cid not in community_data:
                community_data[cid] = {
                    "community_id": cid,
                    "requests": 0,
                    "error_rate": 0.0,
                }

    # Sort by requests descending, then alphabetically
    communities_list = sorted(
        community_data.values(),
        key=lambda c: (-c["requests"], c["community_id"]),
    )

    return {
        "total_requests": total_req,
        "error_rate": round(totals["total_errors"] / total_req, 4) if total_req > 0 else 0.0,
        "communities_active": sum(1 for c in communities_list if c["requests"] > 0),
        "communities": communities_list,
    }


def get_public_community_summary(community_id: str, conn: sqlite3.Connection) -> dict[str, Any]:
    """Get public summary for a single community.

    Returns request counts and top tools; no tokens, costs, or model info.

    Args:
        community_id: The community identifier.
        conn: SQLite connection.

    Returns:
        Dict with community_id, total_requests, error_rate, top_tools.
    """
    row = conn.execute(
        f"""
        SELECT
            COUNT(*) as total_requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as error_count
        FROM request_log
        WHERE community_id = ? AND {_IS_REQUEST}
        """,
        (community_id,),
    ).fetchone()

    total = row["total_requests"]
    error_rate = row["error_count"] / total if total > 0 else 0.0

    return {
        "community_id": community_id,
        "total_requests": total,
        "error_rate": round(error_rate, 4),
        "top_tools": _count_tools(community_id, conn),
    }


def get_public_usage_stats(
    community_id: str,
    period: str,
    conn: sqlite3.Connection,
) -> dict[str, Any]:
    """Get public time-bucketed usage statistics.

    Returns request counts and errors per bucket; no tokens or costs.

    Args:
        community_id: The community identifier.
        period: One of "daily", "weekly", "monthly".
        conn: SQLite connection.

    Returns:
        Dict with period, community_id, and buckets list.
    """
    fmt = _validate_period(period)

    # Safe to use f-string: fmt is from _PERIOD_FORMAT_MAP whitelist, not user input
    rows = conn.execute(
        f"""
        SELECT
            strftime('{fmt}', timestamp) as bucket,
            COUNT(*) as requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as errors
        FROM request_log
        WHERE community_id = ? AND {_IS_REQUEST}
        GROUP BY bucket
        ORDER BY bucket
        """,
        (community_id,),
    ).fetchall()

    return {
        "community_id": community_id,
        "period": period,
        "buckets": [
            {
                "bucket": r["bucket"],
                "requests": r["requests"],
                "errors": r["errors"],
            }
            for r in rows
        ],
    }


# ---------------------------------------------------------------------------
# Quality metrics queries
# ---------------------------------------------------------------------------


def get_quality_metrics(
    community_id: str,
    conn: sqlite3.Connection,
    period: str = "daily",
) -> dict[str, Any]:
    """Get quality metrics for a community, bucketed by time period.

    Returns error rates, average tool call counts, and latency percentiles
    (p50, p95) per time bucket.

    Args:
        community_id: The community identifier.
        conn: SQLite connection.
        period: One of "daily", "weekly", "monthly".

    Returns:
        Dict with period, community_id, and buckets with quality data.
    """
    fmt = _validate_period(period)

    rows = conn.execute(
        f"""
        SELECT
            strftime('{fmt}', timestamp) as bucket,
            COUNT(*) as requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as errors,
            COALESCE(AVG(tool_call_count), 0) as avg_tool_calls,
            COUNT(CASE WHEN error_message IS NOT NULL THEN 1 END) as agent_errors,
            COUNT(CASE WHEN langfuse_trace_id IS NOT NULL THEN 1 END) as traced_requests
        FROM request_log
        WHERE community_id = ? AND {_IS_REQUEST}
        GROUP BY bucket
        ORDER BY bucket
        """,
        (community_id,),
    ).fetchall()

    # Compute latency percentiles per bucket
    buckets = []
    for r in rows:
        bucket_name = r["bucket"]
        total = r["requests"]
        error_rate = r["errors"] / total if total > 0 else 0.0

        # Latency percentiles for this bucket
        p50, p95 = _fetch_latency_percentiles(
            conn,
            community_id,
            extra_where=f"AND strftime('{fmt}', timestamp) = ?",
            extra_params=(bucket_name,),
        )

        buckets.append(
            {
                "bucket": bucket_name,
                "requests": total,
                "error_rate": round(error_rate, 4),
                "avg_tool_calls": round(r["avg_tool_calls"], 2),
                "agent_errors": r["agent_errors"],
                "traced_requests": r["traced_requests"],
                "p50_duration_ms": round(p50, 1) if p50 is not None else None,
                "p95_duration_ms": round(p95, 1) if p95 is not None else None,
            }
        )

    return {
        "community_id": community_id,
        "period": period,
        "buckets": buckets,
    }


def get_quality_summary(community_id: str, conn: sqlite3.Connection) -> dict[str, Any]:
    """Get overall quality overview for a community.

    Args:
        community_id: The community identifier.
        conn: SQLite connection.

    Returns:
        Dict with overall quality stats: error_rate, avg_tool_calls,
        agent_errors, p50/p95 latency, traced percentage.
    """
    row = conn.execute(
        f"""
        SELECT
            COUNT(*) as total_requests,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) as error_count,
            COALESCE(AVG(tool_call_count), 0) as avg_tool_calls,
            COUNT(CASE WHEN error_message IS NOT NULL THEN 1 END) as agent_errors,
            COUNT(CASE WHEN langfuse_trace_id IS NOT NULL THEN 1 END) as traced
        FROM request_log
        WHERE community_id = ? AND {_IS_REQUEST}
        """,
        (community_id,),
    ).fetchone()

    total = row["total_requests"]
    error_rate = row["error_count"] / total if total > 0 else 0.0
    traced_pct = row["traced"] / total if total > 0 else 0.0

    # Latency percentiles
    p50, p95 = _fetch_latency_percentiles(conn, community_id)

    return {
        "community_id": community_id,
        "total_requests": total,
        "error_rate": round(error_rate, 4),
        "avg_tool_calls": round(row["avg_tool_calls"], 2),
        "agent_errors": row["agent_errors"],
        "traced_pct": round(traced_pct, 4),
        "p50_duration_ms": round(p50, 1) if p50 is not None else None,
        "p95_duration_ms": round(p95, 1) if p95 is not None else None,
    }


# ---------------------------------------------------------------------------
# Feedback queries
# ---------------------------------------------------------------------------


def get_feedback_summary(
    conn: sqlite3.Connection,
    community_id: str | None = None,
) -> dict[str, Any]:
    """Get aggregate feedback counts.

    Args:
        conn: SQLite connection (with row_factory=sqlite3.Row).
        community_id: Filter to a single community, or None for all communities.

    Returns:
        Dict with thumbs_up, thumbs_down, response_total, general_total,
        comment_total, and a satisfaction_rate (up / (up + down)).
    """
    where = ""
    params: tuple = ()
    if community_id:
        where = "WHERE community_id = ?"
        params = (community_id,)

    row = conn.execute(
        f"""
        SELECT
            COUNT(CASE WHEN sentiment = 'up' THEN 1 END) as thumbs_up,
            COUNT(CASE WHEN sentiment = 'down' THEN 1 END) as thumbs_down,
            COUNT(CASE WHEN feedback_type = 'response' THEN 1 END) as response_total,
            COUNT(CASE WHEN feedback_type = 'general' THEN 1 END) as general_total,
            COUNT(CASE WHEN comment IS NOT NULL AND TRIM(comment) != '' THEN 1 END)
                as comment_total
        FROM feedback_log
        {where}
        """,
        params,
    ).fetchone()

    up = row["thumbs_up"]
    down = row["thumbs_down"]
    rated = up + down

    return {
        "community_id": community_id,
        "thumbs_up": up,
        "thumbs_down": down,
        "response_total": row["response_total"],
        "general_total": row["general_total"],
        "comment_total": row["comment_total"],
        "satisfaction_rate": round(up / rated, 4) if rated > 0 else None,
    }


def get_feedback_entries(
    conn: sqlite3.Connection,
    community_id: str | None = None,
    limit: int = 100,
    offset: int = 0,
    with_comment_only: bool = False,
) -> list[dict[str, Any]]:
    """Get individual feedback rows, most recent first.

    Args:
        conn: SQLite connection.
        community_id: Filter to a single community, or None for all communities.
        limit: Maximum number of rows to return (clamped 1..500).
        offset: Number of rows to skip (for pagination).
        with_comment_only: If True, return only rows that carry a free-text comment.

    Returns:
        List of dicts with timestamp, community_id, feedback_type, sentiment,
        comment, request_id, session_id, message_index, page_url.
    """
    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))

    clauses: list[str] = []
    params: list[Any] = []
    if community_id:
        clauses.append("community_id = ?")
        params.append(community_id)
    if with_comment_only:
        clauses.append("comment IS NOT NULL AND TRIM(comment) != ''")
    where = ("WHERE " + " AND ".join(clauses)) if clauses else ""

    rows = conn.execute(
        f"""
        SELECT
            timestamp, community_id, feedback_type, sentiment,
            comment, request_id, session_id, message_index, page_url
        FROM feedback_log
        {where}
        ORDER BY timestamp DESC, id DESC
        LIMIT ? OFFSET ?
        """,
        (*params, limit, offset),
    ).fetchall()

    return [
        {
            "timestamp": r["timestamp"],
            "community_id": r["community_id"],
            "feedback_type": r["feedback_type"],
            "sentiment": r["sentiment"],
            "comment": r["comment"],
            "request_id": r["request_id"],
            "session_id": r["session_id"],
            "message_index": r["message_index"],
            "page_url": r["page_url"],
        }
        for r in rows
    ]


def _percentile(sorted_values: list[float], pct: float) -> float | None:
    """Compute percentile from a sorted list of values.

    Uses floor-rank method: index = floor(pct * len), clamped to valid range.

    Args:
        sorted_values: Pre-sorted list of numeric values.
        pct: Percentile as fraction (e.g., 0.5 for p50, 0.95 for p95).

    Returns:
        The percentile value, or None if list is empty.
    """
    if not sorted_values:
        return None
    idx = int(pct * len(sorted_values))
    idx = min(idx, len(sorted_values) - 1)
    return sorted_values[idx]


def _fetch_latency_percentiles(
    conn: sqlite3.Connection,
    community_id: str,
    extra_where: str = "",
    extra_params: tuple[str, ...] = (),
) -> tuple[float | None, float | None]:
    """Fetch p50 and p95 latency for a community with optional filters.

    Args:
        conn: SQLite connection with row_factory set.
        community_id: The community identifier.
        extra_where: Additional SQL WHERE clause (e.g., "AND strftime(...) = ?").
        extra_params: Parameters for the extra WHERE clause.

    Returns:
        Tuple of (p50, p95) duration in ms, or None if no data.
    """
    durations = conn.execute(
        f"""
        SELECT duration_ms
        FROM request_log
        WHERE community_id = ? AND duration_ms IS NOT NULL AND {_IS_REQUEST} {extra_where}
        ORDER BY duration_ms
        """,
        (community_id, *extra_params),
    ).fetchall()
    values = [d["duration_ms"] for d in durations]
    return _percentile(values, 0.5), _percentile(values, 0.95)


# ---------------------------------------------------------------------------
# Cost per conversation, quick against analysis (E8.4)
# ---------------------------------------------------------------------------

_TIERS = ("quick", "analysis")
_SIDES = (*_TIERS, "other")


def _empty_bucket() -> dict[str, Any]:
    return {"turns": 0, "errors": 0, "input_tokens": 0, "output_tokens": 0, "cost": 0.0}


def _failed(row: sqlite3.Row) -> bool:
    """Whether a logged request ended in an error: an error status or an error message."""
    return (row["status_code"] or 0) >= 400 or bool(row["error_message"])


def _add_to_bucket(bucket: dict[str, Any], row: sqlite3.Row) -> None:
    if PEER_ROW_MARK not in row["request_id"]:
        bucket["errors" if _failed(row) else "turns"] += 1
    bucket["input_tokens"] += row["input_tokens"] or 0
    bucket["output_tokens"] += row["output_tokens"] or 0
    bucket["cost"] += row["estimated_cost"] or 0.0


def get_conversation_costs(
    conn: sqlite3.Connection,
    community_id: str,
    since: str | datetime,
) -> dict[str, Any]:
    """Price each conversation of a community, the quick model against the analysis model.

    Rows are grouped by ``conversation_id``, which a handover keeps across the change of
    server session, and each row's stored ``estimated_cost`` is added to the side its
    ``tier`` names. A request that hands over writes two rows, the quick model's (the
    summary and any quick run) and the analysis run's, so it counts as one turn on each
    side: a turn here is one model's work on one request. A request that failed (a status
    of 400 or more, or an error message) is not a turn: it is counted under ``errors``
    instead, so retries after a failure do not inflate the turns or the quick/analysis
    ratio. Any tokens and cost it did log are still added, since they were spent.

    An assistant that another one asked has a row of its own (``PEER_ROW_MARK``). It is part of
    a turn, so it adds its tokens and cost to the side it ran on, and no turn or error.

    The metrics middleware's stub rows (no model, no tokens) are ignored. Rows written
    before ``conversation_id`` existed, and ``/ask`` rows, which belong to no conversation,
    are listed apart, by model. A database written before the two columns exist is read as
    one with none of them set, so the report runs on an old copy without migrating it.

    Args:
        conn: SQLite connection with ``row_factory = sqlite3.Row``; only read from.
        community_id: The community to report on.
        since: Only rows logged at or after this time (an ISO 8601 string or a datetime;
            a naive datetime is taken as UTC, and an aware one is converted to UTC, since
            the stored timestamps are UTC and compared as text).

    Returns:
        A dict with ``conversations`` (oldest first; each has ``conversation_id``,
        ``started``, the ``quick``, ``analysis`` and ``other`` buckets of ``turns``,
        ``errors``, ``input_tokens``, ``output_tokens`` and ``cost``, and ``total_cost``),
        ``totals`` (the same buckets over every conversation, and ``total_cost``) and
        ``unassigned`` (per model: ``model``, ``turns``, ``errors``, ``input_tokens``,
        ``output_tokens``, ``cost``).
        ``other`` holds the rows of a conversation that carry no tier (a request that was
        not routed).
    """
    if isinstance(since, datetime):
        since = (since if since.tzinfo else since.replace(tzinfo=UTC)).astimezone(UTC).isoformat()
    present = {r["name"] for r in conn.execute("PRAGMA table_info(request_log)")}
    tier_column = "tier" if "tier" in present else "NULL AS tier"
    conversation_column = (
        "conversation_id" if "conversation_id" in present else "NULL AS conversation_id"
    )
    status_column = "status_code" if "status_code" in present else "NULL AS status_code"
    error_column = "error_message" if "error_message" in present else "NULL AS error_message"
    rows = conn.execute(
        f"""
        SELECT request_id, timestamp, model, {tier_column}, {conversation_column},
               {status_column}, {error_column},
               input_tokens, output_tokens, estimated_cost
        FROM request_log
        WHERE community_id = ? AND timestamp >= ? AND model IS NOT NULL
        ORDER BY timestamp, id
        """,
        (community_id, since),
    ).fetchall()

    conversations: dict[str, dict[str, Any]] = {}
    unassigned: dict[str, dict[str, Any]] = {}
    totals: dict[str, Any] = {side: _empty_bucket() for side in _SIDES}
    for row in rows:
        conversation_id = row["conversation_id"]
        if conversation_id is None:
            bucket = unassigned.setdefault(row["model"], {"model": row["model"], **_empty_bucket()})
            _add_to_bucket(bucket, row)
            continue
        conversation = conversations.setdefault(
            conversation_id,
            {
                "conversation_id": conversation_id,
                "started": row["timestamp"],
                **{side: _empty_bucket() for side in _SIDES},
            },
        )
        side = row["tier"] if row["tier"] in _TIERS else "other"
        _add_to_bucket(conversation[side], row)
        _add_to_bucket(totals[side], row)

    for conversation in conversations.values():
        conversation["total_cost"] = sum(conversation[side]["cost"] for side in _SIDES)
    totals["total_cost"] = sum(totals[side]["cost"] for side in _SIDES)
    return {
        "community_id": community_id,
        "since": since,
        "conversations": list(conversations.values()),
        "totals": totals,
        "unassigned": sorted(unassigned.values(), key=lambda b: b["cost"], reverse=True),
    }
