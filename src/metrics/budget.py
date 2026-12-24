"""Budget checking for community cost management.

Queries the metrics database for current spend and compares against
configured budget limits: ``check_budget`` for the scheduled alerts, and
``DailySpendGate`` for a request that asks whether today's budget is spent.
"""

import asyncio
import logging
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from src.core.config.community import BudgetConfig
from src.metrics.db import metrics_connection

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class BudgetStatus:
    """Result of a budget check for a community."""

    community_id: str
    daily_spend_usd: float
    monthly_spend_usd: float
    daily_limit_usd: float
    monthly_limit_usd: float
    alert_threshold_pct: float

    def __post_init__(self) -> None:
        if self.daily_spend_usd < 0:
            raise ValueError(f"daily_spend_usd must be non-negative, got {self.daily_spend_usd}")
        if self.monthly_spend_usd < 0:
            raise ValueError(
                f"monthly_spend_usd must be non-negative, got {self.monthly_spend_usd}"
            )

    @property
    def daily_pct(self) -> float:
        """Daily spend as percentage of limit."""
        if self.daily_limit_usd <= 0:
            return 0.0
        return (self.daily_spend_usd / self.daily_limit_usd) * 100

    @property
    def monthly_pct(self) -> float:
        """Monthly spend as percentage of limit."""
        if self.monthly_limit_usd <= 0:
            return 0.0
        return (self.monthly_spend_usd / self.monthly_limit_usd) * 100

    @property
    def daily_exceeded(self) -> bool:
        """Whether daily spend has reached or exceeded the daily limit."""
        return self.daily_spend_usd >= self.daily_limit_usd

    @property
    def monthly_exceeded(self) -> bool:
        """Whether monthly spend has reached or exceeded the monthly limit."""
        return self.monthly_spend_usd >= self.monthly_limit_usd

    @property
    def daily_alert(self) -> bool:
        """Whether daily spend crossed the alert threshold."""
        return self.daily_pct >= self.alert_threshold_pct

    @property
    def monthly_alert(self) -> bool:
        """Whether monthly spend crossed the alert threshold."""
        return self.monthly_pct >= self.alert_threshold_pct

    @property
    def needs_alert(self) -> bool:
        """Whether any alert threshold has been crossed."""
        return self.daily_alert or self.monthly_alert


def daily_spend_usd(community_id: str, conn: sqlite3.Connection) -> float:
    """What a community has spent today (UTC): the one definition of it."""
    row = conn.execute(
        """
        SELECT COALESCE(SUM(estimated_cost), 0) as spend
        FROM request_log
        WHERE community_id = ?
          AND date(timestamp) = date('now')
        """,
        (community_id,),
    ).fetchone()
    return round(row["spend"], 6)


def check_budget(
    community_id: str,
    config: BudgetConfig,
    conn: sqlite3.Connection,
) -> BudgetStatus:
    """Check current spend against budget limits.

    Queries estimated_cost from request_log for today and current month.

    Args:
        community_id: The community identifier.
        config: Budget configuration with limits and alert threshold.
        conn: SQLite connection.

    Returns:
        BudgetStatus with current spend and limit info.
    """
    # Monthly spend (current month UTC)
    monthly_row = conn.execute(
        """
        SELECT COALESCE(SUM(estimated_cost), 0) as spend
        FROM request_log
        WHERE community_id = ?
          AND strftime('%Y-%m', timestamp) = strftime('%Y-%m', 'now')
        """,
        (community_id,),
    ).fetchone()

    return BudgetStatus(
        community_id=community_id,
        daily_spend_usd=daily_spend_usd(community_id, conn),
        monthly_spend_usd=round(monthly_row["spend"], 6),
        daily_limit_usd=config.daily_limit_usd,
        monthly_limit_usd=config.monthly_limit_usd,
        alert_threshold_pct=config.alert_threshold_pct,
    )


#: How long a community's spend is reused before it is summed again.
SPEND_CACHE_SECONDS = 60.0


@dataclass(frozen=True)
class _CachedSpend:
    usd: float | None
    """Today's spend, or None when it could not be read."""
    read_at: float


class DailySpendGate:
    """Whether a community has spent its daily budget, from a spend cached in this process.

    The spend is summed at most once per community in ``SPEND_CACHE_SECONDS``, on a worker
    thread. A failed sum is cached too and counts as not spent: the gate protects money and
    must not take a feature down. Each sum logs at most one line, so a budget that is spent
    or a database that cannot be read is logged once per cache period.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._spends: dict[str, _CachedSpend] = {}
        # Requests that arrive together wait for one sum instead of each making its own.
        self._lock = threading.Lock()

    async def is_spent(self, community_id: str, budget: BudgetConfig) -> bool:
        """Whether today's spend has reached ``budget.daily_limit_usd``."""
        spend = self._cached(community_id) or await asyncio.to_thread(
            self._read, community_id, budget
        )
        return spend.usd is not None and spend.usd >= budget.daily_limit_usd

    def _cached(self, community_id: str) -> _CachedSpend | None:
        spend = self._spends.get(community_id)
        if spend is None or self._clock() - spend.read_at >= SPEND_CACHE_SECONDS:
            return None
        return spend

    def _read(self, community_id: str, budget: BudgetConfig) -> _CachedSpend:
        with self._lock:
            if cached := self._cached(community_id):
                return cached
            usd: float | None = None
            try:
                with metrics_connection() as conn:
                    usd = daily_spend_usd(community_id, conn)
            except Exception:
                logger.warning(
                    "Could not read today's spend of community %s; "
                    "asking other assistants stays available",
                    community_id,
                    exc_info=True,
                    extra={"community_id": community_id},
                )
            if usd is not None and usd >= budget.daily_limit_usd:
                logger.warning(
                    "Community %s has spent $%.4f of its daily budget of $%.2f; "
                    "its assistant cannot ask other assistants",
                    community_id,
                    usd,
                    budget.daily_limit_usd,
                    extra={
                        "community_id": community_id,
                        "daily_spend_usd": usd,
                        "daily_limit_usd": budget.daily_limit_usd,
                    },
                )
            spend = self._spends[community_id] = _CachedSpend(usd, self._clock())
            return spend
