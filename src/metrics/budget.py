"""Budget checking for community cost management.

Queries the metrics database for current spend and compares against
configured budget limits: ``check_budget`` for the scheduled alerts, and
``SpendGate`` for a request that asks whether the day's or the month's budget is spent.
"""

import asyncio
import logging
import sqlite3
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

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


def _spend_usd(community_id: str, conn: sqlite3.Connection, first: date, end: date) -> float:
    """What a community has spent from the UTC day ``first`` until the day ``end`` begins.

    The one definition of a community's spend. A request on the reader's own key (``byok``)
    costs the community nothing, so its rows are left out, and those of the assistants it
    asked, which run on the same key. A row that does not say whose key paid counts.

    Timestamps are stored as UTC ISO text (``now_iso``), which sorts by time, so days are a
    range of text and the index on community and timestamp serves it.
    """
    row = conn.execute(
        """
        SELECT COALESCE(SUM(estimated_cost), 0) as spend
        FROM request_log
        WHERE community_id = ?
          AND timestamp >= ?
          AND timestamp < ?
          AND key_source IS NOT 'byok'
        """,
        (community_id, first.isoformat(), end.isoformat()),
    ).fetchone()
    return round(row["spend"], 6)


def daily_spend_usd(community_id: str, conn: sqlite3.Connection, day: date | None = None) -> float:
    """What a community has spent on a UTC day, today by default (see ``_spend_usd``)."""
    day = day or datetime.now(UTC).date()
    return _spend_usd(community_id, conn, day, day + timedelta(days=1))


def monthly_spend_usd(
    community_id: str, conn: sqlite3.Connection, day: date | None = None
) -> float:
    """What a community has spent in the UTC month of ``day``, today by default (see
    ``_spend_usd``)."""
    first = (day or datetime.now(UTC).date()).replace(day=1)
    # The 32nd day from the first is always in the next month.
    return _spend_usd(community_id, conn, first, (first + timedelta(days=31)).replace(day=1))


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
    today = datetime.now(UTC).date()
    return BudgetStatus(
        community_id=community_id,
        daily_spend_usd=daily_spend_usd(community_id, conn, today),
        monthly_spend_usd=monthly_spend_usd(community_id, conn, today),
        daily_limit_usd=config.daily_limit_usd,
        monthly_limit_usd=config.monthly_limit_usd,
        alert_threshold_pct=config.alert_threshold_pct,
    )


#: How long a community's spend is reused before it is summed again.
SPEND_CACHE_SECONDS = 60.0

#: How long a request waits for the sum. Past it the spend counts as unreadable.
SPEND_WAIT_SECONDS = 1.5

#: Threads that read the spend, apart from the event loop's default pool, where every
#: community's model calls run, so a database that hangs holds up none of those.
SPEND_READERS = 4


@dataclass(frozen=True)
class _Spend:
    today_usd: float
    month_usd: float

    def limits_reached(self, budget: BudgetConfig) -> list[str]:
        """Each limit the spend has reached, with the amounts, for the log."""
        return [
            f"{name} (${usd:.4f} of ${limit:.2f})"
            for name, usd, limit in (
                ("daily", self.today_usd, budget.daily_limit_usd),
                ("monthly", self.month_usd, budget.monthly_limit_usd),
            )
            if usd >= limit
        ]


@dataclass(frozen=True)
class _Read:
    spend: _Spend | None
    """What the read found, or None when the spend could not be read."""
    at: datetime
    """When the read began, or was given up. The day and the month are this one's."""


def _utc_now() -> datetime:
    return datetime.now(UTC)


class SpendGate:
    """Whether a community has spent its budget for the day or for the month, from a spend
    cached in this process.

    Both sums are made together, at most once per community in ``SPEND_CACHE_SECONDS``, and again when
    the UTC day changes. Requests that arrive together share one read, whichever event loop
    they are on, and communities do not wait for each other.

    A read that fails or takes longer than ``SPEND_WAIT_SECONDS`` counts as not spent, for a
    cache period: the gate protects money and must not take a feature down. A read that
    succeeds late replaces that failure.

    A spent budget and an unreadable spend are each logged once per cache period.
    """

    def __init__(self, clock: Callable[[], datetime] = _utc_now) -> None:
        """``clock`` gives the time in UTC, for the age of a spend and for its day and month."""
        self._clock = clock
        self._found: dict[str, _Read] = {}
        self._reads: dict[str, Future[_Read]] = {}
        # Guards the two dicts, and is never held during a read.
        self._lock = threading.Lock()
        self._readers = ThreadPoolExecutor(SPEND_READERS, thread_name_prefix="budget-spend")

    async def is_spent(self, community_id: str, budget: BudgetConfig) -> bool:
        """Whether the spend has reached ``daily_limit_usd`` or ``monthly_limit_usd``."""
        found = self._cached(community_id)
        if found is None:
            read = self._start_read(community_id, budget)
            # Unlike wait_for, this cancels nothing, at the time limit or when this request is
            # cancelled: the read is shared.
            await asyncio.wait([asyncio.wrap_future(read)], timeout=SPEND_WAIT_SECONDS)
            if read.done():
                found = read.result()
            else:
                found = self._keep_failure(community_id, f"no answer in {SPEND_WAIT_SECONDS} s")
        return found.spend is not None and bool(found.spend.limits_reached(budget))

    def _cached(self, community_id: str) -> _Read | None:
        found = self._found.get(community_id)
        if found is None:
            return None
        now = self._clock()
        age = (now - found.at).total_seconds()
        # A negative age is a system clock that was set back.
        fresh = 0 <= age < SPEND_CACHE_SECONDS and now.date() == found.at.date()
        return found if fresh else None

    def _start_read(self, community_id: str, budget: BudgetConfig) -> Future[_Read]:
        """The read in progress for this community, or a new one."""
        with self._lock:
            read = self._reads.get(community_id)
            # A read that ended since the caller looked is as good as a new one.
            if read is None or (read.done() and self._cached(community_id) is None):
                read = self._readers.submit(self._read, community_id, budget)
                self._reads[community_id] = read
            return read

    def _read(self, community_id: str, budget: BudgetConfig) -> _Read:
        """Sum the spend and keep it. Never raises."""
        at = self._clock()
        try:
            with metrics_connection() as conn:
                spend = _Spend(
                    today_usd=daily_spend_usd(community_id, conn, at.date()),
                    month_usd=monthly_spend_usd(community_id, conn, at.date()),
                )
        except Exception as error:
            return self._keep_failure(community_id, "the read failed", error)
        found = _Read(spend, at)
        with self._lock:
            self._found[community_id] = found
        if reached := spend.limits_reached(budget):
            logger.warning(
                "Community %s has reached its budget limit: %s; "
                "its assistant cannot ask other assistants",
                community_id,
                " and ".join(reached),
                extra={
                    "community_id": community_id,
                    "daily_spend_usd": spend.today_usd,
                    "daily_limit_usd": budget.daily_limit_usd,
                    "monthly_spend_usd": spend.month_usd,
                    "monthly_limit_usd": budget.monthly_limit_usd,
                },
            )
        return found

    def _keep_failure(
        self, community_id: str, reason: str, error: Exception | None = None
    ) -> _Read:
        """Keep a failure for a cache period, unless a spend or a failure is already kept: a
        read that times out and then fails is one failure, logged once."""
        with self._lock:
            if kept := self._cached(community_id):
                return kept
            failure = self._found[community_id] = _Read(None, self._clock())
        logger.warning(
            "Could not read the spend of community %s (%s); "
            "asking other assistants stays available",
            community_id,
            reason,
            exc_info=error,
            extra={"community_id": community_id},
        )
        return failure
