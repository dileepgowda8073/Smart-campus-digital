"""Persistence: time-series telemetry, alert history and command audit log (PostgreSQL / SQLite)."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import JSON, BigInteger, DateTime, Float, Index, Integer, String, delete, func, insert, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from .anomaly import Alert

log = logging.getLogger("twin.db")

JSONType = JSON().with_variant(JSONB(), "postgresql")
PK = BigInteger().with_variant(Integer(), "sqlite")


class Base(DeclarativeBase):
    pass


class Telemetry(Base):
    __tablename__ = "telemetry"
    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    asset_id: Mapped[str] = mapped_column(String(32))
    building: Mapped[str] = mapped_column(String(16))
    type: Mapped[str] = mapped_column(String(24))
    sim_time: Mapped[str | None] = mapped_column(String(20), nullable=True)
    metrics: Mapped[dict] = mapped_column(JSONType)
    __table_args__ = (Index("ix_telemetry_asset_ts", "asset_id", "ts"),)


class AlertRow(Base):
    __tablename__ = "alerts"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    asset_id: Mapped[str] = mapped_column(String(32), index=True)
    kind: Mapped[str] = mapped_column(String(32))
    severity: Mapped[str] = mapped_column(String(16))
    message: Mapped[str] = mapped_column(String(300))
    value: Mapped[float | None] = mapped_column(Float, nullable=True)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    action_taken: Mapped[str | None] = mapped_column(String(120), nullable=True)


class CommandRow(Base):
    __tablename__ = "commands"
    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    asset_id: Mapped[str] = mapped_column(String(32))
    action: Mapped[str] = mapped_column(String(32))
    params: Mapped[dict] = mapped_column(JSONType)
    source: Mapped[str] = mapped_column(String(16))


def _utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class Database:
    def __init__(self, url: str) -> None:
        self.engine: AsyncEngine = create_async_engine(url, pool_pre_ping=True)
        self.session = async_sessionmaker(self.engine, expire_on_commit=False)
        self._buffer: list[dict] = []
        self._last_saved: dict[str, datetime] = {}
        self.ok = False

    async def init(self, attempts: int = 30) -> None:
        for i in range(attempts):
            try:
                async with self.engine.begin() as conn:
                    await conn.run_sync(Base.metadata.create_all)
                self.ok = True
                log.info("database ready (%s)", self.engine.url.render_as_string(hide_password=True))
                return
            except Exception as e:  # noqa: BLE001 - database may still be starting
                log.warning("database not ready (%s), retry %d/%d", e.__class__.__name__, i + 1, attempts)
                await asyncio.sleep(2)
        raise RuntimeError("could not connect to database")

    # -------------------------------------------------------------- telemetry
    def buffer_telemetry(self, msg: dict, ts: datetime, sample_s: float) -> bool:
        """Queue a row for storage (downsampled per asset). Returns True if it was kept."""
        aid = msg["asset_id"]
        last = self._last_saved.get(aid)
        if last and (ts - last).total_seconds() < sample_s:
            return False
        self._last_saved[aid] = ts
        self._buffer.append({"ts": ts, "asset_id": aid, "building": msg.get("building", ""), "type": msg.get("type", ""),
                             "sim_time": msg.get("sim_time"), "metrics": msg["metrics"]})
        return True

    async def flush(self) -> int:
        if not self._buffer:
            return 0
        rows, self._buffer = self._buffer, []
        async with self.session() as s, s.begin():
            await s.execute(insert(Telemetry), rows)
        return len(rows)

    async def history(self, asset_id: str, since: datetime, limit: int = 5000, bucket_s: int | None = None) -> list[dict]:
        """Readings of one asset. With bucket_s, numeric metrics are averaged per time bucket
        (yes/no metrics become the share of readings that were yes), for long time ranges."""
        q = (select(Telemetry.ts, Telemetry.sim_time, Telemetry.metrics)
             .where(Telemetry.asset_id == asset_id, Telemetry.ts >= since).order_by(Telemetry.ts)
             .limit(200_000 if bucket_s else limit))
        async with self.session() as s:
            rows = (await s.execute(q)).all()
        if not bucket_s:
            return [{"ts": _utc(r.ts).isoformat(), "sim_time": r.sim_time, "metrics": r.metrics} for r in rows]
        buckets: dict[int, dict] = {}
        for r in rows:
            k = int(_utc(r.ts).timestamp() // bucket_s * bucket_s)
            b = buckets.setdefault(k, {"sim_time": r.sim_time, "sums": {}, "n": {}})
            for key, v in (r.metrics or {}).items():
                if isinstance(v, (bool, int, float)):
                    b["sums"][key] = b["sums"].get(key, 0.0) + float(v)
                    b["n"][key] = b["n"].get(key, 0) + 1
        return [{"ts": datetime.fromtimestamp(k, timezone.utc).isoformat(), "sim_time": b["sim_time"],
                 "metrics": {key: round(b["sums"][key] / b["n"][key], 3) for key in b["sums"]}}
                for k, b in sorted(buckets.items())]

    async def energy_history(self, meters: dict[str, str], since: datetime, bucket_s: int) -> list[dict]:
        """Average power per building per time bucket, from the energy-meter series."""
        q = (select(Telemetry.ts, Telemetry.sim_time, Telemetry.asset_id, Telemetry.metrics)
             .where(Telemetry.asset_id.in_(list(meters)), Telemetry.ts >= since).order_by(Telemetry.ts))
        async with self.session() as s:
            rows = (await s.execute(q)).all()
        buckets: dict[int, dict] = {}
        for r in rows:
            k = int(_utc(r.ts).timestamp() // bucket_s * bucket_s)
            bk = buckets.setdefault(k, {"sim_time": r.sim_time, "sums": {}, "counts": {}})
            b = meters[r.asset_id]
            bk["sums"][b] = bk["sums"].get(b, 0.0) + float(r.metrics.get("power_kw", 0))
            bk["counts"][b] = bk["counts"].get(b, 0) + 1
        out = []
        for k in sorted(buckets):
            bk = buckets[k]
            row = {"ts": datetime.fromtimestamp(k, timezone.utc).isoformat(), "sim_time": bk["sim_time"]}
            row.update({b: round(bk["sums"][b] / bk["counts"][b], 3) for b in bk["sums"]})
            out.append(row)
        return out

    async def asset_rows(self, asset_ids: list[str], since: datetime):
        """Raw telemetry rows of some assets in time order (backfilled history first), for model training."""
        q = (select(Telemetry.ts, Telemetry.asset_id, Telemetry.sim_time, Telemetry.metrics)
             .where(Telemetry.asset_id.in_(asset_ids), Telemetry.ts >= since).order_by(Telemetry.ts, Telemetry.id))
        async with self.session() as s:
            return (await s.execute(q)).all()

    async def telemetry_since_id(self, after_id: int, limit: int = 50000) -> list[Telemetry]:
        q = select(Telemetry).where(Telemetry.id > after_id).order_by(Telemetry.id).limit(limit)
        async with self.session() as s:
            return list((await s.execute(q)).scalars())

    async def max_telemetry_id(self) -> int:
        async with self.session() as s:
            return int((await s.execute(select(func.max(Telemetry.id)))).scalar() or 0)

    async def purge(self, older_than_days: float) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(days=older_than_days)
        async with self.session() as s, s.begin():
            res = await s.execute(delete(Telemetry).where(Telemetry.ts < cutoff))
        return res.rowcount or 0

    # ----------------------------------------------------------------- alerts
    async def save_alert(self, a: Alert, event: str) -> None:
        async with self.session() as s, s.begin():
            if event == "opened":
                await s.execute(insert(AlertRow).values(
                    id=a.id, asset_id=a.asset_id, kind=a.kind, severity=a.severity, message=a.message[:300],
                    value=a.value, started_at=a.started_at, resolved_at=None, action_taken=a.action_taken))
            else:
                await s.execute(update(AlertRow).where(AlertRow.id == a.id).values(
                    severity=a.severity, resolved_at=a.resolved_at, action_taken=a.action_taken, value=a.value))

    async def recent_alerts(self, limit: int = 100) -> list[dict]:
        q = select(AlertRow).order_by(AlertRow.started_at.desc()).limit(limit)
        async with self.session() as s:
            rows = (await s.execute(q)).scalars().all()
        return [{"id": r.id, "asset_id": r.asset_id, "kind": r.kind, "severity": r.severity, "message": r.message,
                 "value": r.value, "started_at": _utc(r.started_at).isoformat(),
                 "resolved_at": _utc(r.resolved_at).isoformat() if r.resolved_at else None,
                 "action_taken": r.action_taken} for r in rows]

    # --------------------------------------------------------------- commands
    async def save_command(self, asset_id: str, action: str, params: dict, source: str) -> None:
        async with self.session() as s, s.begin():
            await s.execute(insert(CommandRow).values(ts=datetime.now(timezone.utc), asset_id=asset_id,
                                                      action=action, params=params, source=source))

    async def recent_commands(self, limit: int = 50) -> list[dict]:
        q = select(CommandRow).order_by(CommandRow.id.desc()).limit(limit)
        async with self.session() as s:
            rows = (await s.execute(q)).scalars().all()
        return [{"id": r.id, "ts": _utc(r.ts).isoformat(), "asset_id": r.asset_id, "action": r.action,
                 "params": r.params, "source": r.source} for r in rows]
