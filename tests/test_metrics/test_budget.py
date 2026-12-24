"""Tests for budget checking."""

import asyncio
import logging
import threading
from datetime import UTC, datetime, timedelta

import pytest

from src.core.config.community import BudgetConfig
from src.metrics import budget as budget_module
from src.metrics.budget import (
    SPEND_CACHE_SECONDS,
    BudgetStatus,
    DailySpendGate,
    check_budget,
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


class Clock:
    """A clock that moves when it is told to."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _spend(cost: float, *, request_id: str = "r", timestamp: str | None = None) -> None:
    log_request(
        RequestLogEntry(
            request_id=request_id,
            timestamp=timestamp or now_iso(),
            endpoint="/hed/ask",
            method="POST",
            community_id="hed",
            status_code=200,
            estimated_cost=cost,
        )
    )


class TestDailySpendGate:
    """The gate on the real metrics database, in a temporary data directory."""

    @pytest.fixture(autouse=True)
    def _database(self, monkeypatch, tmp_path):
        monkeypatch.setenv("DATA_DIR", str(tmp_path))
        init_metrics_db()

    @pytest.fixture
    def clock(self) -> Clock:
        return Clock()

    @pytest.fixture
    def gate(self, clock) -> DailySpendGate:
        return DailySpendGate(clock)

    @pytest.fixture
    def opened_on(self, monkeypatch) -> list[threading.Thread]:
        """The thread of each connection the gate opens; the connections are the real ones."""
        threads: list[threading.Thread] = []

        def noted():
            threads.append(threading.current_thread())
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

    async def test_the_day_starts_where_check_budgets_does(self, clock):
        midnight = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
        config = _make_config(daily=5.0)

        async def spent() -> bool:
            with metrics_connection() as conn:
                alerted = check_budget("hed", config, conn).daily_exceeded
            gated = await DailySpendGate(clock).is_spent("hed", config)
            assert gated is alerted
            return gated

        _spend(9.0, timestamp=(midnight - timedelta(microseconds=1)).isoformat())
        assert await spent() is False
        _spend(5.0, timestamp=midnight.isoformat())
        assert await spent() is True

    async def test_the_spend_is_summed_once_per_cache_period(self, gate, clock, opened_on):
        config = _make_config(daily=5.0)
        assert await gate.is_spent("hed", config) is False
        _spend(6.0)
        clock.now += SPEND_CACHE_SECONDS - 1
        assert await gate.is_spent("hed", config) is False
        assert len(opened_on) == 1

        clock.now += 1
        assert await gate.is_spent("hed", config) is True
        assert len(opened_on) == 2

    async def test_requests_together_share_one_sum_off_the_event_loop(self, gate, opened_on):
        config = _make_config(daily=5.0)
        await asyncio.gather(*(gate.is_spent("hed", config) for _ in range(5)))
        (thread,) = opened_on
        assert thread is not threading.current_thread()

    async def test_a_spent_budget_is_logged_once_per_cache_period(self, gate, clock, caplog):
        _spend(6.0)
        config = _make_config(daily=5.0)
        with caplog.at_level(logging.INFO, logger=budget_module.__name__):
            for _ in range(3):
                await gate.is_spent("hed", config)
            (record,) = caplog.records
            assert "hed" in record.getMessage()
            assert "$6.0000" in record.getMessage() and "$5.00" in record.getMessage()

            clock.now += SPEND_CACHE_SECONDS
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
            assert "Could not read today's spend of community hed" in record.getMessage()

            clock.now += SPEND_CACHE_SECONDS
            assert await gate.is_spent("hed", config) is False
            assert len(caplog.records) == 2
