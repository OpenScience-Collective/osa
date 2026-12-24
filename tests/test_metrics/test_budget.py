"""Tests for budget checking."""

import asyncio
import logging
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta

import pytest

from src.core.config.community import BudgetConfig
from src.metrics import budget as budget_module
from src.metrics.budget import (
    SPEND_CACHE_SECONDS,
    SPEND_WAIT_SECONDS,
    BudgetStatus,
    SpendGate,
    check_budget,
    daily_spend_usd,
    monthly_spend_usd,
)
from src.metrics.db import (
    PEER_ROW_MARK,
    RequestLogEntry,
    get_metrics_connection,
    init_metrics_db,
    log_request,
    metrics_connection,
    now_iso,
    resolve_metrics_db_path,
)


def _make_config(
    daily: float = 5.0,
    monthly: float = 50.0,
    alert_pct: float = 80.0,
) -> BudgetConfig:
    return BudgetConfig(
        daily_limit_usd=daily,
        monthly_limit_usd=monthly,
        alert_threshold_pct=alert_pct,
    )


@pytest.fixture
def budget_db(tmp_path):
    """Create a metrics DB with cost data for budget testing."""
    db_path = tmp_path / "metrics.db"
    init_metrics_db(db_path)

    entries = [
        RequestLogEntry(
            request_id="b1",
            timestamp="2025-01-15T10:00:00+00:00",
            endpoint="/hed/ask",
            method="POST",
            community_id="hed",
            duration_ms=200.0,
            status_code=200,
            estimated_cost=0.50,
        ),
        RequestLogEntry(
            request_id="b2",
            timestamp="2025-01-15T11:00:00+00:00",
            endpoint="/hed/ask",
            method="POST",
            community_id="hed",
            duration_ms=300.0,
            status_code=200,
            estimated_cost=0.30,
        ),
        RequestLogEntry(
            request_id="b3",
            timestamp="2025-01-14T10:00:00+00:00",
            endpoint="/hed/ask",
            method="POST",
            community_id="hed",
            duration_ms=250.0,
            status_code=200,
            estimated_cost=2.00,
        ),
        RequestLogEntry(
            request_id="b4",
            timestamp="2025-01-15T10:00:00+00:00",
            endpoint="/eeglab/ask",
            method="POST",
            community_id="eeglab",
            duration_ms=150.0,
            status_code=200,
            estimated_cost=0.10,
        ),
    ]
    for e in entries:
        log_request(e, db_path=db_path)

    return db_path


class TestBudgetStatus:
    """Tests for BudgetStatus dataclass."""

    def test_daily_pct(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=4.0,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_pct == 80.0

    def test_monthly_pct(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=0.0,
            monthly_spend_usd=40.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.monthly_pct == 80.0

    def test_zero_limit_returns_zero_pct(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=1.0,
            monthly_spend_usd=1.0,
            daily_limit_usd=0.0,
            monthly_limit_usd=0.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_pct == 0.0
        assert status.monthly_pct == 0.0

    def test_daily_exceeded(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=5.0,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_exceeded is True

    def test_daily_not_exceeded(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=4.99,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_exceeded is False

    def test_monthly_exceeded(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=0.0,
            monthly_spend_usd=50.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.monthly_exceeded is True

    def test_daily_alert_at_threshold(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=4.0,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_alert is True

    def test_daily_alert_below_threshold(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=3.99,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.daily_alert is False

    def test_needs_alert_daily(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=4.0,
            monthly_spend_usd=0.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.needs_alert is True

    def test_needs_alert_monthly(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=0.0,
            monthly_spend_usd=40.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.needs_alert is True

    def test_no_alert_needed(self):
        status = BudgetStatus(
            community_id="test",
            daily_spend_usd=1.0,
            monthly_spend_usd=10.0,
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert status.needs_alert is False

    def test_rejects_negative_daily_spend(self):
        with pytest.raises(ValueError, match="daily_spend_usd must be non-negative"):
            BudgetStatus(
                community_id="test",
                daily_spend_usd=-1.0,
                monthly_spend_usd=0.0,
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
                alert_threshold_pct=80.0,
            )

    def test_rejects_negative_monthly_spend(self):
        with pytest.raises(ValueError, match="monthly_spend_usd must be non-negative"):
            BudgetStatus(
                community_id="test",
                daily_spend_usd=0.0,
                monthly_spend_usd=-1.0,
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
                alert_threshold_pct=80.0,
            )


class TestCheckBudget:
    """Tests for check_budget() function."""

    def test_returns_budget_status(self, budget_db):
        config = _make_config()
        conn = get_metrics_connection(budget_db)
        try:
            status = check_budget(community_id="hed", config=config, conn=conn)
            assert isinstance(status, BudgetStatus)
            assert status.community_id == "hed"
            assert status.daily_limit_usd == 5.0
            assert status.monthly_limit_usd == 50.0
            assert status.alert_threshold_pct == 80.0
        finally:
            conn.close()

    def test_empty_community_zero_spend(self, budget_db):
        config = _make_config()
        conn = get_metrics_connection(budget_db)
        try:
            status = check_budget(community_id="nonexistent", config=config, conn=conn)
            assert status.daily_spend_usd == 0.0
            assert status.monthly_spend_usd == 0.0
        finally:
            conn.close()

    def test_spend_values_are_non_negative(self, budget_db):
        config = _make_config()
        conn = get_metrics_connection(budget_db)
        try:
            status = check_budget(community_id="hed", config=config, conn=conn)
            assert status.daily_spend_usd >= 0.0
            assert status.monthly_spend_usd >= 0.0
        finally:
            conn.close()

    def test_today_spend_with_current_timestamps(self, tmp_path):
        """Verify check_budget sums costs for entries with today's timestamp."""
        db_path = tmp_path / "today.db"
        init_metrics_db(db_path)

        # Insert entries with current timestamps
        for i, cost in enumerate([0.25, 0.35, 0.40]):
            log_request(
                RequestLogEntry(
                    request_id=f"today-{i}",
                    timestamp=now_iso(),
                    endpoint="/hed/ask",
                    method="POST",
                    community_id="hed",
                    status_code=200,
                    estimated_cost=cost,
                ),
                db_path=db_path,
            )

        config = _make_config()
        conn = get_metrics_connection(db_path)
        try:
            status = check_budget(community_id="hed", config=config, conn=conn)
            assert status.daily_spend_usd == pytest.approx(1.0, abs=1e-6)
            assert status.monthly_spend_usd == pytest.approx(1.0, abs=1e-6)
        finally:
            conn.close()

    def test_today_spend_triggers_alert(self, tmp_path):
        """Verify budget alert triggers when today's spend crosses threshold."""
        db_path = tmp_path / "alert.db"
        init_metrics_db(db_path)

        log_request(
            RequestLogEntry(
                request_id="expensive",
                timestamp=now_iso(),
                endpoint="/hed/ask",
                method="POST",
                community_id="hed",
                status_code=200,
                estimated_cost=4.5,
            ),
            db_path=db_path,
        )

        config = _make_config(daily=5.0, monthly=50.0, alert_pct=80.0)
        conn = get_metrics_connection(db_path)
        try:
            status = check_budget(community_id="hed", config=config, conn=conn)
            assert status.daily_pct == 90.0
            assert status.daily_alert is True
            assert status.needs_alert is True
        finally:
            conn.close()


NOON = datetime(2026, 3, 10, 12, tzinfo=UTC)
CACHE_PERIOD = timedelta(seconds=SPEND_CACHE_SECONDS)


class Clock:
    """A clock that moves when it is told to."""

    def __init__(self) -> None:
        self.now = NOON

    def __call__(self) -> datetime:
        return self.now


def _spend(
    cost: float,
    *,
    community_id: str = "hed",
    request_id: str = "r",
    at: datetime = NOON,
    key_source: str | None = "platform",
) -> None:
    log_request(
        RequestLogEntry(
            request_id=request_id,
            timestamp=at.isoformat(),
            endpoint=f"/{community_id}/ask",
            method="POST",
            community_id=community_id,
            status_code=200,
            estimated_cost=cost,
            key_source=key_source,
        )
    )


@contextmanager
def _locked_database() -> Iterator[None]:
    """Nothing can be read from the metrics database: another connection holds it."""
    conn = sqlite3.connect(resolve_metrics_db_path(), isolation_level=None)
    try:
        # In write-ahead logging, readers do not wait for a writer.
        conn.execute("PRAGMA journal_mode=DELETE")
        conn.execute("BEGIN EXCLUSIVE")
        yield
    finally:
        conn.close()


@pytest.fixture
def data_dir(monkeypatch, tmp_path) -> None:
    """The real metrics database, in a temporary data directory."""
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    init_metrics_db()


@pytest.mark.usefixtures("data_dir")
class TestSpend:
    """The one definition of a community's spend, by the day and by the month."""

    DAY = NOON.date()
    MIDNIGHT = NOON.replace(hour=0)

    @pytest.mark.parametrize(
        ("at", "counts"),
        [
            (MIDNIGHT - timedelta(microseconds=1), False),
            (MIDNIGHT, True),
            (MIDNIGHT + timedelta(microseconds=1), True),
            (NOON, True),
            (MIDNIGHT + timedelta(days=1, microseconds=-1), True),
            (MIDNIGHT + timedelta(days=1, seconds=-1), True),
            (MIDNIGHT + timedelta(days=1), False),
        ],
        ids=lambda value: value.isoformat() if isinstance(value, datetime) else None,
    )
    def test_the_day_is_the_utc_day_of_the_stored_timestamp(self, at, counts):
        """And the same rows as SQLite's own reading of the timestamp gives."""
        _spend(2.0, at=at)
        with metrics_connection() as conn:
            assert daily_spend_usd("hed", conn, self.DAY) == (2.0 if counts else 0.0)
            (by_date,) = conn.execute(
                "SELECT COUNT(*) FROM request_log WHERE date(timestamp) = ?",
                (self.DAY.isoformat(),),
            ).fetchone()
        assert bool(by_date) is counts

    @pytest.mark.parametrize(
        ("at", "counts"),
        [
            (datetime(2026, 2, 28, 23, 59, 59, 999999, tzinfo=UTC), False),
            (datetime(2026, 3, 1, tzinfo=UTC), True),
            (NOON, True),
            (datetime(2026, 3, 31, 23, 59, 59, 999000, tzinfo=UTC), True),
            (datetime(2026, 3, 31, 23, 59, 59, 999999, tzinfo=UTC), True),
            (datetime(2026, 4, 1, tzinfo=UTC), False),
        ],
    )
    def test_the_month_is_the_utc_month_of_the_stored_timestamp(self, at, counts):
        """And the same rows as SQLite's own reading of the timestamp gives."""
        _spend(2.0, at=at)
        with metrics_connection() as conn:
            assert monthly_spend_usd("hed", conn, self.DAY) == (2.0 if counts else 0.0)
            if at.microsecond % 1000:
                return  # SQLite 3.45 rounds this into the next month on some dates.
            (by_month,) = conn.execute(
                "SELECT COUNT(*) FROM request_log WHERE strftime('%Y-%m', timestamp) = '2026-03'"
            ).fetchone()
        assert bool(by_month) is counts

    @pytest.mark.parametrize("day", [date(2026, 12, 31), date(2028, 2, 29), date(2027, 1, 31)])
    def test_a_month_ends_where_the_next_begins(self, day):
        noon = datetime(day.year, day.month, day.day, 12, tzinfo=UTC)
        _spend(2.0, at=noon)
        _spend(4.0, at=noon + timedelta(days=1))
        with metrics_connection() as conn:
            assert monthly_spend_usd("hed", conn, day) == 2.0

    @pytest.mark.parametrize(
        ("key_source", "counts"),
        [("byok", False), ("community", True), ("platform", True), (None, True)],
    )
    def test_what_the_readers_own_key_paid_for_does_not_count(self, key_source, counts):
        now = datetime.now(UTC)
        # On both sides of midnight, so that the test may run across it.
        for at in (now, now + timedelta(days=1)):
            _spend(4.0, at=at, key_source=key_source)
            _spend(4.0, at=at, key_source=key_source, request_id=f"r{PEER_ROW_MARK}bids")

        with metrics_connection() as conn:
            assert (daily_spend_usd("hed", conn) > 0) is counts
            assert (monthly_spend_usd("hed", conn) > 0) is counts
            assert check_budget("hed", _make_config(), conn).needs_alert is counts

    def test_check_budget_uses_it_for_today(self):
        now = datetime.now(UTC)
        # A different sum for each day, so that the test may run across midnight.
        for days, cost in ((-1, 1.0), (0, 2.0), (1, 4.0)):
            _spend(cost, at=now + timedelta(days=days))

        with metrics_connection() as conn:
            before = daily_spend_usd("hed", conn, datetime.now(UTC).date())
            sums = (
                daily_spend_usd("hed", conn),
                check_budget("hed", _make_config(), conn).daily_spend_usd,
            )
            after = daily_spend_usd("hed", conn, datetime.now(UTC).date())
        assert before in (2.0, 4.0)
        assert set(sums) <= {before, after}

    @pytest.mark.parametrize("spend_usd", [daily_spend_usd, monthly_spend_usd])
    def test_the_index_serves_it(self, spend_usd):
        statements: list[str] = []
        with metrics_connection() as conn:
            conn.set_trace_callback(statements.append)
            spend_usd("hed", conn, self.DAY)
            conn.set_trace_callback(None)
            (statement,) = statements
            plan = " ".join(
                row["detail"] for row in conn.execute(f"EXPLAIN QUERY PLAN {statement}")
            )
        assert "idx_request_log_community_timestamp" in plan
        assert "timestamp>? AND timestamp<?" in plan


@pytest.mark.usefixtures("data_dir")
class TestSpendGate:
    @pytest.fixture
    def clock(self) -> Clock:
        return Clock()

    @pytest.fixture
    def gate(self, clock) -> SpendGate:
        return SpendGate(clock)

    @pytest.fixture
    def opened_on(self, monkeypatch) -> list[str]:
        """The thread of each connection the gate opens; the connections are the real ones."""
        threads: list[str] = []

        def noted():
            threads.append(threading.current_thread().name)
            return metrics_connection()

        monkeypatch.setattr(budget_module, "metrics_connection", noted)
        return threads

    @pytest.mark.parametrize(("cost", "spent"), [(4.99, False), (5.0, True), (5.01, True)])
    async def test_under_at_and_over_the_limit(self, gate, cost, spent):
        _spend(cost)
        assert await gate.is_spent("hed", _make_config(daily=5.0)) is spent
        assert await gate.is_spent("bids", _make_config(daily=5.0)) is False

    async def test_the_cost_of_a_peer_row_counts(self, gate):
        _spend(3.0)
        _spend(2.0, request_id=f"r{PEER_ROW_MARK}bids")
        assert await gate.is_spent("hed", _make_config(daily=5.0)) is True

    async def test_yesterdays_spend_does_not_count(self, gate):
        _spend(9.0, at=NOON - timedelta(days=1))
        assert await gate.is_spent("hed", _make_config(daily=5.0)) is False

    @pytest.mark.parametrize(("earlier", "spent"), [(47.99, False), (48.0, True)])
    async def test_the_months_limit_withholds_too(self, gate, earlier, spent):
        """With little spent today, and what was spent last month left out."""
        _spend(earlier, at=NOON - timedelta(days=5))
        _spend(90.0, at=NOON - timedelta(days=NOON.day))
        _spend(2.0)
        assert await gate.is_spent("hed", _make_config(daily=5.0, monthly=50.0)) is spent

    async def test_a_new_month_starts_from_nothing(self, gate, clock):
        clock.now = datetime(2026, 3, 31, 23, 59, 59, tzinfo=UTC)
        _spend(60.0, at=datetime(2026, 3, 20, tzinfo=UTC))
        config = _make_config(daily=5.0, monthly=50.0)
        assert await gate.is_spent("hed", config) is True
        clock.now += timedelta(seconds=1)
        assert await gate.is_spent("hed", config) is False

    async def test_a_readers_own_key_reaches_neither_limit(self, gate):
        _spend(90.0, key_source="byok")
        assert await gate.is_spent("hed", _make_config(daily=5.0, monthly=50.0)) is False

    @pytest.mark.parametrize(
        ("today", "earlier", "said"),
        [
            (1.0, 49.0, "limit: monthly ($50.0000 of $50.00);"),
            (6.0, 45.0, "limit: daily ($6.0000 of $5.00) and monthly ($51.0000 of $50.00);"),
        ],
    )
    async def test_the_log_says_which_limit(self, gate, caplog, today, earlier, said):
        _spend(today)
        _spend(earlier, at=NOON - timedelta(days=5))
        with caplog.at_level(logging.INFO, logger=budget_module.__name__):
            await gate.is_spent("hed", _make_config(daily=5.0, monthly=50.0))
        (record,) = caplog.records
        assert said in record.getMessage()

    async def test_the_spend_is_summed_once_per_cache_period(self, gate, clock, opened_on):
        config = _make_config(daily=5.0)
        assert await gate.is_spent("hed", config) is False
        _spend(6.0)
        clock.now += CACHE_PERIOD - timedelta(seconds=1)
        assert await gate.is_spent("hed", config) is False
        assert len(opened_on) == 1

        clock.now += timedelta(seconds=1)
        assert await gate.is_spent("hed", config) is True
        assert len(opened_on) == 2

    async def test_a_spend_is_not_kept_into_the_next_day(self, gate, clock):
        clock.now = NOON.replace(hour=23, minute=59, second=59)
        _spend(6.0)
        config = _make_config(daily=5.0)
        assert await gate.is_spent("hed", config) is True
        clock.now += timedelta(seconds=1)
        assert clock.now.date() == NOON.date() + timedelta(days=1)
        assert await gate.is_spent("hed", config) is False

    async def test_requests_together_share_one_read_on_a_thread_of_the_gates(self, gate, opened_on):
        config = _make_config(daily=5.0)
        await asyncio.gather(*(gate.is_spent("hed", config) for _ in range(5)))
        (thread,) = opened_on
        assert thread.startswith("budget-spend")

    async def test_a_spent_budget_is_logged_once_per_cache_period(self, gate, clock, caplog):
        _spend(6.0)
        config = _make_config(daily=5.0)
        with caplog.at_level(logging.INFO, logger=budget_module.__name__):
            for _ in range(3):
                await gate.is_spent("hed", config)
            (record,) = caplog.records
            assert "hed" in record.getMessage()
            assert "budget limit: daily ($6.0000 of $5.00);" in record.getMessage()

            clock.now += CACHE_PERIOD
            await gate.is_spent("hed", config)
            assert len(caplog.records) == 2

    async def test_an_unreadable_database_is_not_a_spent_budget(
        self, gate, clock, caplog, opened_on
    ):
        resolve_metrics_db_path().write_bytes(b"this is not a database" * 100)
        config = _make_config(daily=5.0)
        with caplog.at_level(logging.INFO, logger=budget_module.__name__):
            for _ in range(3):
                assert await gate.is_spent("hed", config) is False
            assert len(opened_on) == 1
            (record,) = caplog.records
            assert "Could not read the spend of community hed" in record.getMessage()

            clock.now += CACHE_PERIOD
            assert await gate.is_spent("hed", config) is False
            assert len(caplog.records) == 2

    async def test_communities_do_not_wait_for_each_other_on_a_locked_database(self, gate, caplog):
        """More of them than the gate has threads, and each is logged once."""
        communities = [f"community-{i}" for i in range(budget_module.SPEND_READERS + 2)]
        for community_id in communities:
            _spend(6.0, community_id=community_id)
        config = _make_config(daily=5.0)

        with _locked_database(), caplog.at_level(logging.INFO, logger=budget_module.__name__):
            started = time.monotonic()
            spent = await asyncio.gather(*(gate.is_spent(c, config) for c in communities))
            waited = time.monotonic() - started
            # The failure is cached: nobody waits again.
            started = time.monotonic()
            spent += await asyncio.gather(*(gate.is_spent(c, config) for c in communities))
            waited_again = time.monotonic() - started
            messages = [record.getMessage() for record in caplog.records]

        assert spent == [False] * 2 * len(communities)
        assert waited < 2 * SPEND_WAIT_SECONDS
        assert waited_again < SPEND_WAIT_SECONDS / 2
        assert len(messages) == len(communities)
        assert all("Could not read" in message for message in messages)

    async def test_a_read_that_succeeds_late_replaces_the_failure(self, gate, monkeypatch):
        monkeypatch.setattr(budget_module, "SPEND_WAIT_SECONDS", 0.1)
        _spend(6.0)
        config = _make_config(daily=5.0)
        with _locked_database():
            assert await gate.is_spent("hed", config) is False
        await asyncio.wait([asyncio.wrap_future(gate._reads["hed"])])
        assert await gate.is_spent("hed", config) is True

    async def test_a_late_spend_of_yesterday_is_not_used_today(self, gate, clock, monkeypatch):
        monkeypatch.setattr(budget_module, "SPEND_WAIT_SECONDS", 0.1)
        clock.now = NOON.replace(hour=23, minute=59, second=59)
        _spend(6.0)
        config = _make_config(daily=5.0)
        with _locked_database():
            assert await gate.is_spent("hed", config) is False
            clock.now += timedelta(seconds=2)
        await asyncio.wait([asyncio.wrap_future(gate._reads["hed"])])
        assert await gate.is_spent("hed", config) is False

    async def test_a_reader_who_leaves_does_not_stop_the_read_for_others(
        self, gate, opened_on, monkeypatch
    ):
        """Their read is still waiting for a thread, which is when it could be cancelled."""
        monkeypatch.setattr(budget_module, "SPEND_WAIT_SECONDS", 30)
        _spend(6.0)
        config = _make_config(daily=5.0)
        with _locked_database():
            others = [
                asyncio.create_task(gate.is_spent(f"community-{i}", config))
                for i in range(budget_module.SPEND_READERS)
            ]
            while len(opened_on) < len(others):
                await asyncio.sleep(0.01)
            leaves, stays = (asyncio.create_task(gate.is_spent("hed", config)) for _ in range(2))
            await asyncio.sleep(0.05)
            leaves.cancel()
            with pytest.raises(asyncio.CancelledError):
                await leaves
            assert not stays.done()
        assert await stays is True
        assert await asyncio.gather(*others) == [False] * len(others)
        assert len(opened_on) == len(others) + 1
