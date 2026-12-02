"""
AI / analytics layer: online anomaly detection.

Two complementary techniques:
1. Model-based residuals (the digital-twin way): the twin predicts how much power a
   room *should* draw given its observed state (lights, AC, people, lab equipment).
   The residual = measured - predicted is tracked with an exponentially-weighted
   mean/variance; a residual far outside its learned band is a `power_spike`
   (e.g. faulty or forgotten equipment).
2. Rules for operational conditions: energy waste (AC/lights on in an empty room),
   low water, overheating, grid down, parking full, device offline.
"""
from __future__ import annotations

import math
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime

SEVERITY_ORDER = {"info": 0, "warning": 1, "critical": 2}


@dataclass
class Alert:
    asset_id: str
    kind: str
    severity: str
    message: str
    value: float | None
    started_at: datetime
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    resolved_at: datetime | None = None
    action_taken: str | None = None

    def to_dict(self) -> dict:
        d = asdict(self)
        d["started_at"] = self.started_at.isoformat()
        d["resolved_at"] = self.resolved_at.isoformat() if self.resolved_at else None
        return d


class Ewma:
    """Exponentially-weighted running mean/variance (constant memory, streaming friendly)."""

    def __init__(self, alpha: float = 0.05) -> None:
        self.alpha, self.mean, self.var, self.n = alpha, 0.0, 0.0, 0

    def update(self, x: float) -> None:
        self.n += 1
        if self.n == 1:
            self.mean = x
            return
        d = x - self.mean
        self.mean += self.alpha * d
        self.var = (1 - self.alpha) * (self.var + self.alpha * d * d)

    @property
    def std(self) -> float:
        return math.sqrt(self.var)


def expected_power(spec: dict, m: dict) -> float | None:
    pm = spec.get("power_model")
    if not pm or spec["type"] not in ("classroom", "lab"):
        return None
    kw = pm["base_kw"]
    if m.get("lights_on"):
        kw += pm["lights_kw"]
    if m.get("hvac_on"):
        kw += pm["hvac_kw"] * (0.6 + 0.4 * min(1.0, m.get("people", 0) / max(1, spec.get("capacity", 1))))
    kw += pm.get("per_equipment_kw", 0) * m.get("equipment_in_use", 0)
    return kw


class AnomalyDetector:
    WARMUP = 20            # samples before the statistical detector may fire
    Z = 4.0                # band width in standard deviations
    MIN_EXCESS_KW = 1.0    # ignore tiny deviations
    WASTE_READINGS = 3     # consecutive empty+on readings before raising energy waste

    def __init__(self) -> None:
        self.active: dict[tuple[str, str], Alert] = {}
        self.residuals: dict[str, Ewma] = {}
        self.waste_count: dict[str, int] = {}

    # --------------------------------------------------------------- helpers
    def _raise(self, events: list, now: datetime, aid: str, kind: str, sev: str, msg: str, value: float | None) -> None:
        key = (aid, kind)
        cur = self.active.get(key)
        if cur is None:
            alert = Alert(aid, kind, sev, msg, value, now)
            self.active[key] = alert
            events.append(("opened", alert))
        else:
            cur.value, cur.message = value, msg
            if cur.severity != sev:
                cur.severity = sev
                events.append(("updated", cur))

    def _clear(self, events: list, now: datetime, aid: str, kind: str) -> None:
        alert = self.active.pop((aid, kind), None)
        if alert:
            alert.resolved_at = now
            events.append(("resolved", alert))

    def _cond(self, events, now, aid, kind, active: bool, sev="warning", msg="", value=None) -> None:
        if active:
            self._raise(events, now, aid, kind, sev, msg, value)
        else:
            self._clear(events, now, aid, kind)

    def condition(self, now: datetime, aid: str, kind: str, active: bool, sev: str = "warning",
                  msg: str = "", value: float | None = None) -> list[tuple[str, Alert]]:
        """Open/update or resolve an alert raised by another detector (e.g. the ML model)."""
        events: list[tuple[str, Alert]] = []
        self._cond(events, now, aid, kind, active, sev, msg, value)
        return events

    # ------------------------------------------------------------------ main
    def evaluate(self, spec: dict, m: dict, now: datetime) -> list[tuple[str, Alert]]:
        events: list[tuple[str, Alert]] = []
        aid, typ, name = spec["id"], spec["type"], spec["name"]
        self._clear(events, now, aid, "device_offline")

        if typ in ("classroom", "lab"):
            # 1. energy waste: nobody inside but lights/AC running
            empty_on = not m.get("occupied") and (m.get("lights_on") or m.get("hvac_on"))
            self.waste_count[aid] = self.waste_count.get(aid, 0) + 1 if empty_on else 0
            if self.waste_count[aid] >= self.WASTE_READINGS:
                self._raise(events, now, aid, "energy_waste", "warning",
                            f"{name} is empty but lights/AC are on ({m.get('power_kw', 0):.1f} kW)", m.get("power_kw"))
            elif not empty_on:
                self._clear(events, now, aid, "energy_waste")

            # 2. model-based power anomaly
            exp = expected_power(spec, m)
            if exp is not None and "power_kw" in m:
                resid = float(m["power_kw"]) - exp
                stat = self.residuals.setdefault(aid, Ewma())
                key = (aid, "power_spike")
                band = max(self.MIN_EXCESS_KW, stat.mean + self.Z * stat.std)
                if stat.n >= self.WARMUP and resid > band:
                    self._raise(events, now, aid, "power_spike", "critical",
                                f"{name} draws {m['power_kw']:.1f} kW, expected ~{exp:.1f} kW (possible faulty equipment)",
                                round(resid, 3))
                elif key in self.active and resid < self.MIN_EXCESS_KW / 2:
                    self._clear(events, now, aid, "power_spike")
                if key not in self.active:  # freeze the baseline while anomalous
                    stat.update(resid)

            temp = m.get("temperature")
            self._cond(events, now, aid, "overheat", bool(m.get("occupied")) and temp is not None and temp > 29,
                       "warning", f"{name} is too hot ({temp}°C) while occupied", temp)

        elif typ == "water_tank":
            lvl = float(m.get("level_pct", 100))
            sev = "critical" if lvl < 10 else "warning"
            self._cond(events, now, aid, "water_low", lvl < 25, sev, f"{name} level at {lvl:.0f}%", lvl)

        elif typ == "energy_meter":
            self._cond(events, now, aid, "grid_down", m.get("grid") == "down", "critical",
                       f"Power outage detected in building {spec['building']}", 0.0)

        elif typ == "parking":
            self._cond(events, now, aid, "parking_full", m.get("free_slots", 1) <= 0, "info", f"{name} is full", 0.0)

        return events

    def offline(self, spec: dict, now: datetime) -> list[tuple[str, Alert]]:
        events: list[tuple[str, Alert]] = []
        self._raise(events, now, spec["id"], "device_offline", "warning", f"Sensor node for {spec['name']} stopped reporting", None)
        return events

    def active_alerts(self) -> list[Alert]:
        return sorted(self.active.values(), key=lambda a: (-SEVERITY_ORDER[a.severity], a.started_at))
