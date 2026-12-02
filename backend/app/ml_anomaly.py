"""
AI layer: unsupervised multivariate anomaly detection for classrooms and labs.

Why a second detector
  The rule/residual detector in anomaly.py only finds what it was written for (power far
  *above* the room model, empty rooms left on, > 29 °C while occupied). An IsolationForest
  learns what normal operation looks like across all readings together and flags any
  combination that is rare, e.g. an AC that reports "on" but has stopped cooling: the room
  warms up and draws *less* power than expected. No rule names that fault.

Features (physics-informed: the twin's power model turns raw readings into deviations)
  campus time of day (sin/cos), occupied, people / capacity, AC on, minutes since the AC was
  switched on, (measured - expected power) / full-load power, temperature - 23 °C setpoint.
  "Minutes since the AC was switched on" needs each room's history, so readings go through a
  stateful per-room featurizer, the same code for training and live scoring.
  Chosen in a comparison on simulated AC failures: adding lights (always switched with the AC
  here), rest day and lab machines in use only diluted the random splits, and detection fell
  from 25/25 to 15/25 failure episodes.

Sampling
  Live scoring uses exactly the readings that are stored (DB_SAMPLE_SECONDS, 5 campus-minutes
  at SIM_SPEED=30), so the model sees the same resolution it was trained on.

Training data
  Room telemetry from the database (normally a week). Readings the power-spike rule already
  explains (> 1 kW above the room model: equipment faults) are left out so the forest learns
  normal operation. A room whose AC was already on when its history starts is skipped until
  its AC state changes (we can't know how long it had been running).

Alerting
  A reading is anomalous when its score is below the q-quantile of the training scores
  (default 0.5 %). An `ml_anomaly` alert opens after N consecutive anomalous readings
  (default 3) and resolves after N normal ones. It is not raised while a rule already explains
  the room's readings (power spike, energy waste, device offline, building outage). An
  overheat alert is a symptom, not an explanation, so the ML alert can add "AC may have failed".
  Each alert names the aspect (power, temperature or usage pattern) whose return to a typical
  value raises the score most.

Evaluation
  Live (time-ordered): first 80 % of readings -> fit | last 20 % -> held out. Reported: flag rate
  (share of held-out readings scored anomalous) and alert episodes per room-day. Both are upper
  bounds on false alarms, since real faults in the held-out period count too.
  Detection needs ground truth, which live telemetry doesn't have: tests/test_ml_anomaly.py
  trains on simulated clean days and replays a day of simulator-injected AC failures.

  Why no power-only check: an IsolationForest scores a value beyond the training range like
  the most extreme normal value on that feature, so a power drop alone looks only "edge of
  normal". A failed AC shows two things together, low power and a warm room, and that
  combination never occurs in normal operation.
"""
from __future__ import annotations

import io
import logging
import math
import time
from datetime import datetime, timedelta, timezone

import numpy as np
from sklearn.ensemble import IsolationForest

from .anomaly import expected_power
from .forecast import parse_clock

log = logging.getLogger("twin.ml_anomaly")

ROOM_TYPES = ("classroom", "lab")
SETPOINT_C = 23.0
SPIKE_KW = 1.0  # same threshold as the rule-based power_spike detector
FEATURES = ["tod_sin", "tod_cos", "occupied", "people_frac", "hvac_on", "hvac_on_min", "power_resid_frac",
            "temp_vs_setpoint"]
COL = {name: i for i, name in enumerate(FEATURES)}
ASPECTS = {"power": ["power_resid_frac"], "temperature": ["temp_vs_setpoint"], "ac": ["hvac_on", "hvac_on_min"],
           "occupancy": ["occupied", "people_frac"]}
EXPLAINING_RULES = {"power_spike", "energy_waste", "device_offline"}  # plus grid_down on the building meter


def full_load_kw(spec: dict) -> float:
    pm = spec["power_model"]
    return pm["base_kw"] + pm["lights_kw"] + pm["hvac_kw"] + pm.get("per_equipment_kw", 0) * spec.get("equipment_total", 0)


class RoomFeaturizer:
    """Turns one room's readings, in time order, into feature vectors."""

    def __init__(self, spec: dict) -> None:
        self.spec = spec
        self.full_kw = full_load_kw(spec)
        self.last_clock: datetime | None = None
        self.hvac: bool | None = None
        self.hvac_since: datetime | None = None
        self.known = False  # False while we don't know when the AC was switched on

    def update(self, m: dict, clock: datetime) -> list[float] | None:
        """Feature vector for this reading, or None while the room's AC history is unknown."""
        if self.last_clock is not None and clock < self.last_clock - timedelta(minutes=10):
            self.hvac, self.known = None, False  # campus clock went backwards: a new run
        self.last_clock = clock
        hvac = bool(m.get("hvac_on"))
        if self.hvac is None:
            self.known = not hvac  # AC already on when we first see the room: unknown since when
        elif hvac != self.hvac:
            self.known = True
            if hvac:
                self.hvac_since = clock
        self.hvac = hvac
        if not self.known:
            return None
        spec = self.spec
        tod = clock.hour + clock.minute / 60
        exp = expected_power(spec, m) or 0.0
        on_min = min(120.0, (clock - self.hvac_since).total_seconds() / 60) if hvac and self.hvac_since else 0.0
        return [
            math.sin(2 * math.pi * tod / 24), math.cos(2 * math.pi * tod / 24),
            float(bool(m.get("occupied"))), min(1.5, float(m.get("people", 0)) / max(1, spec.get("capacity", 1))),
            float(hvac), on_min,
            (float(m.get("power_kw", exp)) - exp) / self.full_kw,
            float(m.get("temperature", SETPOINT_C)) - SETPOINT_C,
        ]


def build_dataset(specs: dict[str, dict], rows) -> tuple[np.ndarray, list[str], np.ndarray, np.ndarray]:
    """Rows (asset_id, ts, sim_time, metrics) in time order -> X, asset ids, power residual (kW), campus clock (s)."""
    feats: dict[str, RoomFeaturizer] = {}
    X, ids, resid, clocks = [], [], [], []
    for r in rows:
        spec = specs.get(r.asset_id)
        clock = parse_clock(r.sim_time, r.ts)
        if spec is None or clock is None or not isinstance(r.metrics, dict):
            continue
        f = feats.setdefault(r.asset_id, RoomFeaturizer(spec)).update(r.metrics, clock)
        if f is None:
            continue
        X.append(f)
        ids.append(r.asset_id)
        resid.append(f[COL["power_resid_frac"]] * full_load_kw(spec))
        clocks.append(clock.timestamp())
    return np.asarray(X, float).reshape(-1, len(FEATURES)), ids, np.asarray(resid, float), np.asarray(clocks, float)


def episodes(flags: np.ndarray, ids: list[str], n: int) -> int:
    """Number of runs of >= n consecutive flagged readings, per room."""
    count, run = 0, {}
    for flag, aid in zip(flags, ids):
        run[aid] = run.get(aid, 0) + 1 if flag else 0
        count += run[aid] == n
    return count


class RoomAnomalyModel:
    def __init__(self, campus: dict, quantile: float = 0.005, consecutive: int = 3) -> None:
        self.specs = {a["id"]: a for a in campus["assets"] if a["type"] in ROOM_TYPES and a.get("power_model")}
        self.meter_of = {b["id"]: b.get("meter") for b in campus["buildings"]}
        self.quantile, self.consecutive = quantile, consecutive
        self.forest: IsolationForest | None = None
        self.threshold: float | None = None
        self.typical: dict[str, float] = {}
        self.metrics: dict = {}
        self.trained_at: datetime | None = None
        self.train_seconds: float | None = None
        self.training = False
        self.live: dict[str, RoomFeaturizer] = {aid: RoomFeaturizer(s) for aid, s in self.specs.items()}
        self.pending: dict[str, tuple[list[float], dict]] = {}
        self.streak: dict[str, int] = {}
        self.scores: dict[str, float] = {}

    # ------------------------------------------------------------------ live
    def observe(self, asset_id: str, m: dict, sim_time: str | None, ts) -> None:
        fz = self.live.get(asset_id)
        clock = parse_clock(sim_time, ts)
        if fz is None or clock is None:
            return
        f = fz.update(m, clock)
        if f is not None:
            self.pending[asset_id] = (f, m)  # scored in a batch by score_pending()

    def score_pending(self, detector, now: datetime) -> list:
        """Score the newest reading of every room that reported since the last call."""
        if not self.pending or self.forest is None:
            self.pending.clear()
            return []
        batch, self.pending = self.pending, {}
        aids = list(batch)
        X = np.asarray([batch[a][0] for a in aids], float)
        scores = self.forest.score_samples(X)
        events = []
        for i, aid in enumerate(aids):
            s = float(scores[i])
            self.scores[aid] = round(s, 4)
            bad = s < self.threshold
            # positive streak = consecutive anomalous readings, negative = consecutive normal ones
            prev = self.streak.get(aid, 0)
            self.streak[aid] = (max(prev, 0) + 1) if bad else (min(prev, 0) - 1)
            key = (aid, "ml_anomaly")
            if key in detector.active:
                if self.streak[aid] <= -self.consecutive:
                    events += detector.condition(now, aid, "ml_anomaly", False)
                elif bad:
                    detector.active[key].value = round(s, 3)
            elif self.streak[aid] >= self.consecutive and not self._explained(detector, aid):
                msg = self.explain(self.specs[aid], X[i], batch[aid][1])
                events += detector.condition(now, aid, "ml_anomaly", True, "warning", msg, round(s, 3))
        return events

    def _explained(self, detector, aid: str) -> bool:
        """True if a rule already explains this room's readings (or its building's grid is down)."""
        meter = self.meter_of.get(self.specs[aid]["building"])
        return any((aid, k) in detector.active for k in EXPLAINING_RULES) or (meter, "grid_down") in detector.active

    def explain(self, spec: dict, x: np.ndarray, m: dict) -> str:
        """Name the aspect whose return to a typical value makes the reading look most normal."""
        trials = []
        for cols in ASPECTS.values():
            xt = x.copy()
            for c in cols:
                xt[COL[c]] = self.typical.get(c, 0.0)
            trials.append(xt)
        gains = self.forest.score_samples(np.asarray(trials)) - self.forest.score_samples(x[None, :])[0]
        aspect = list(ASPECTS)[int(np.argmax(gains))]
        name, kw = spec["name"], float(m.get("power_kw", 0))
        exp = expected_power(spec, m) or 0.0
        temp, on_min, ac_on = m.get("temperature"), int(x[COL["hvac_on_min"]]), bool(x[COL["hvac_on"]])
        # "would look normal if the AC were off / drew its expected power / were cool": the AC isn't working
        if ac_on and aspect != "occupancy" and (x[COL["power_resid_frac"]] < -0.15 or x[COL["temp_vs_setpoint"]] > 3):
            return (f"{name}: AC may have failed. It reports on for {on_min} min but the room is {temp}°C "
                    f"and draws {kw:.1f} kW (expected ~{exp:.1f} kW)")
        if aspect == "power":
            return f"{name} draws {kw:.1f} kW, expected ~{exp:.1f} kW for its current use"
        if aspect == "temperature":
            return f"{name} is at {temp}°C, unusual while " + (f"the AC has been on for {on_min} min" if ac_on else "the AC is off")
        if aspect == "ac":
            return f"{name}: unusual AC behaviour (AC {'on for ' + str(on_min) + ' min' if ac_on else 'off'}, {temp}°C)"
        return f"{name}: unusual occupancy for this time of day ({m.get('people', 0)} people)"

    # -------------------------------------------------------------- training
    def train(self, rows) -> dict | None:
        """CPU-bound: run in a worker thread. Returns model info, or None if there is too little data."""
        self.training = True
        t0 = time.perf_counter()
        try:
            X, ids, resid, clocks = build_dataset(self.specs, rows)
            normal = resid <= SPIKE_KW  # equipment faults are already the rule detector's job
            X, clocks, ids = X[normal], clocks[normal], [a for a, ok in zip(ids, normal) if ok]
            if len(X) < 2000:
                log.info("ml anomaly: not enough room readings yet (%d)", len(X))
                return None
            cut = int(len(X) * 0.8)
            forest = self._forest().fit(X[:cut])
            thr = float(np.quantile(forest.score_samples(X[:cut]), self.quantile))
            test, test_ids = X[cut:], ids[cut:]
            flags = forest.score_samples(test) < thr
            room_days = self._room_days(test_ids, clocks[cut:])
            metrics = {
                "train_rows": cut, "test_rows": len(test), "rooms": len(set(ids)),
                "flag_rate": round(float(flags.mean()), 4),
                "test_room_days": round(float(room_days), 1),
                "alerts_per_room_day": round(float(episodes(flags, test_ids, self.consecutive) / room_days), 3)
                if room_days > 0 else None,
            }
            # serving model: refit on everything, same quantile
            final = self._forest().fit(X)
            thr = float(np.quantile(final.score_samples(X), self.quantile))
            # swap everything at once: live scoring runs concurrently on the event loop
            self.forest, self.threshold, self.typical, self.metrics = final, thr, self._typical(X), metrics
            self.trained_at = datetime.now(timezone.utc)
            self.train_seconds = round(time.perf_counter() - t0, 2)
            log.info("ml anomaly model trained on %d readings in %.1fs: %s", len(X), self.train_seconds, metrics)
            return self.model_info()
        finally:
            self.training = False

    @staticmethod
    def _forest() -> IsolationForest:
        return IsolationForest(n_estimators=200, max_samples=256, random_state=0)

    @staticmethod
    def _room_days(ids: list[str], clocks: np.ndarray) -> float:
        """Campus days covered by each room's readings, summed over rooms (gaps over 1 h don't count)."""
        last: dict[str, float] = {}
        total = 0.0
        for aid, c in zip(ids, clocks):
            prev = last.get(aid)
            if prev is not None and 0 < c - prev <= 3600:
                total += c - prev
            last[aid] = c
        return total / 86400

    @staticmethod
    def _typical(X: np.ndarray) -> dict[str, float]:
        """Typical values used to explain alerts: medians, with expected power as the power baseline."""
        med = {name: float(np.median(X[:, i])) for i, name in enumerate(FEATURES)}
        med["power_resid_frac"] = 0.0
        cooled = X[(X[:, COL["hvac_on"]] == 1) & (X[:, COL["hvac_on_min"]] >= 15)]
        if len(cooled):
            med["temp_vs_setpoint"] = float(np.median(cooled[:, COL["temp_vs_setpoint"]]))
        return med

    def export(self) -> bytes:
        import joblib

        buf = io.BytesIO()
        joblib.dump({"forest": self.forest, "threshold": self.threshold, "features": FEATURES,
                     "typical": self.typical, "metrics": self.metrics}, buf)
        return buf.getvalue()

    def model_info(self) -> dict:
        return {
            "algorithm": "IsolationForest (200 trees) on physics-informed room features",
            "status": "ready" if self.forest is not None else ("training" if self.training else "collecting"),
            "features": FEATURES,
            "threshold_quantile": self.quantile,
            "consecutive_readings": self.consecutive,
            "trained_at": self.trained_at.isoformat() if self.trained_at else None,
            "train_seconds": self.train_seconds,
            "metrics": self.metrics,
        }
