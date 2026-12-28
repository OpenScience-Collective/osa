"""Global metrics API endpoints.

Provides cross-community metrics overview and token breakdowns.
Supports both global admin keys (see all) and per-community keys (filtered view).
"""

import logging
import sqlite3
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from src.api.security import RequireScopedAuth
from src.assistants import registry
from src.metrics.db import metrics_connection
from src.metrics.queries import (
    get_community_summary,
    get_feedback_entries,
    get_feedback_summary,
    get_overview,
    get_quality_summary,
    get_token_breakdown,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/metrics", tags=["Metrics"])


def _registered_ids() -> list[str]:
    """IDs of all registered communities."""
    return [info.id for info in registry.list_all()]


@router.get("/overview")
async def metrics_overview(auth: RequireScopedAuth) -> dict[str, Any]:
    """Get cross-community metrics overview.

    Global admin keys see all communities. Per-community keys see only
    their community's data wrapped in the same response format.
    """
    try:
        with metrics_connection() as conn:
            if auth.role == "admin":
                return get_overview(conn, registered_communities=_registered_ids())
            # Community-scoped: return summary for just their community
            return get_community_summary(auth.community_id, conn)
    except sqlite3.Error:
        logger.exception("Failed to query metrics database for overview")
        raise HTTPException(
            status_code=503,
            detail="Metrics database is temporarily unavailable.",
        )


@router.get("/tokens")
async def token_breakdown(
    auth: RequireScopedAuth,
    community_id: str | None = Query(default=None, description="Filter by community"),
) -> dict[str, Any]:
    """Get token usage breakdown by model and key source.

    Global admin keys can filter by any community. Per-community keys
    are automatically scoped to their community (community_id parameter ignored).
    """
    # Community-scoped keys always filter to their own community
    effective_community = community_id
    if auth.role == "community":
        effective_community = auth.community_id

    try:
        with metrics_connection() as conn:
            return get_token_breakdown(conn, community_id=effective_community)
    except sqlite3.Error:
        logger.exception("Failed to query metrics database for token breakdown")
        raise HTTPException(
            status_code=503,
            detail="Metrics database is temporarily unavailable.",
        )


@router.get("/feedback")
async def feedback(
    auth: RequireScopedAuth,
    community_id: str | None = Query(default=None, description="Filter by community"),
    limit: int = Query(default=100, ge=1, le=500, description="Max comment rows to return"),
    offset: int = Query(default=0, ge=0, description="Rows to skip (pagination)"),
    comments_only: bool = Query(
        default=False, description="Return only entries that carry a free-text comment"
    ),
) -> dict[str, Any]:
    """Get user feedback (thumbs up/down counts and free-text comments).

    Global admin keys can filter by any community (or see all). Per-community
    keys are automatically scoped to their own community.
    """
    # Community-scoped keys always filter to their own community
    effective_community = community_id
    if auth.role == "community":
        effective_community = auth.community_id

    try:
        with metrics_connection() as conn:
            return {
                "community_id": effective_community,
                "summary": get_feedback_summary(conn, community_id=effective_community),
                "entries": get_feedback_entries(
                    conn,
                    community_id=effective_community,
                    limit=limit,
                    offset=offset,
                    with_comment_only=comments_only,
                ),
            }
    except sqlite3.Error:
        logger.exception("Failed to query metrics database for feedback")
        raise HTTPException(
            status_code=503,
            detail="Metrics database is temporarily unavailable.",
        )


@router.get("/quality")
async def quality_overview(auth: RequireScopedAuth) -> dict[str, Any]:
    """Get quality metrics overview.

    Global admin keys see quality for all communities.
    Per-community keys see quality summary for their community only.
    """
    try:
        with metrics_connection() as conn:
            if auth.role == "community":
                return get_quality_summary(auth.community_id, conn)
            # Admin: aggregate quality across all communities
            overview = get_overview(conn, registered_communities=_registered_ids())
            communities_data = overview.get("communities", [])
            summaries = []
            for c in communities_data:
                cid = c["community_id"]
                summaries.append(get_quality_summary(cid, conn))
            return {"communities": summaries}
    except sqlite3.Error:
        logger.exception("Failed to query quality metrics")
        raise HTTPException(
            status_code=503,
            detail="Metrics database is temporarily unavailable.",
        )
