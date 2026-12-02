"""
AI layer: short-term electrical load forecasting per building.

Model
  Direct multi-horizon gradient boosting (scikit-learn HistGradientBoostingRegressor,
  absolute-error loss = median forecast), one model per building. The forecast horizon
  is an input feature, so a single model covers every step from 5 to 120 campus-minutes.

Uncertainty
  Split-conformal 80 % prediction intervals: the 10th/90th percentiles of the model's
  out-of-sample errors, calibrated separately per horizon and for teaching hours vs.
  off-hours (errors are larger when classes start and end).

Features (all known at forecast time)
  target time of day (sin/cos + raw hour), minute of the hour (class periods run :00-:50),
  weekday, horizon, current load, load 15 / 60 min ago, 30-min mean, same time yesterday,
  same time last week, yesterday at the forecast origin, and "now + yesterday's change".
  The last three were chosen in an offline comparison on recorded campus data: they cut
  the test MAE for the academic blocks by ~20-30 %.

Data
  Energy-meter telemetry resampled onto a 5-minute grid of *campus* time (the simulator's
  clock, or wall-clock for real devices). Outage periods (grid down) are excluded so the
  model learns normal demand. A simulator restart resets its clock, so each continuous
  stretch of time is kept as a separate "run" and lags never cross runs.

Evaluation (time-ordered, no shuffling)
  >= 4 days of history: all but the last 2 days -> fit | day -2 -> calibrate | last day -> test
  shorter histories:    first 80 % -> fit | next 10 % -> calibrate | last 10 % -> test.
  Test MAE is reported against two naive baselines - persistence (load stays as it is)
  and seasonal-naive (same time yesterday) - plus the empirical interval coverage.
  For serving, the model is refit on all data and intervals recalibrated on calibration + test.
"""
from __future__ import annotations

import io
import logging
import math
import time
from datetime import datetime, timedelta, timezone

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor
from threadpoolctl import threadpool_limits

log = logging.getLogger("twin.forecast")

FEATURES = ["tod_sin", "tod_cos", "tod_hour", "minute_of_hour", "weekday", "horizon_min", "y_now", "y_lag15",
            "y_lag60", "y_mean30", "y_yesterday", "y_last_week", "y_yesterday_at_origin", "y_seasonal_adjusted"]
COL = {name: i for i, name in enumerate(FEATURES)}
TRAIN_STEPS_MIN = (5, 10, 15, 20, 30, 40, 50, 60, 75, 90, 105, 120)  # horizons sampled for training rows
NAN = float("nan")


def parse_clock(sim_time: str | None, ts: datetime | str | None) -> datetime | None:
    """Campus clock as a naive datetime: simulator time if present, else UTC wall clock."""
    if sim_time:
        try:
            return datetime.strptime(sim_time, "%Y-%m-%d %H:%M")
        except ValueError:
            pass
    if ts is None:
        return None
    if isinstance(ts, str):
        ts = datetime.fromisoformat(ts)
    if ts.tzinfo:
        ts = ts.astimezone(timezone.utc).replace(tzinfo=None)
    return ts


class BuildingSeries:
    """Load history on a fixed campus-time grid, split into continuous runs."""

    def __init__(self, bucket_min: int) -> None:
        self.bucket_min = bucket_min
        self.step = timedelta(minutes=bucket_min)
        self.runs: list[dict[datetime, list[float]]] = [{}]
        self.last_clock: datetime | None = None

    def floor(self, t: datetime) -> datetime:
        return t.replace(second=0, microsecond=0) - timedelta(minutes=t.minute % self.bucket_min)

    def add(self, clock: datetime, value: float) -> None:
        if self.last_clock is not None and clock < self.last_clock - self.step:
            self.runs.append({})  # clock went backwards (simulator restart): new run
        self.last_clock = clock
        cell = self.runs[-1].setdefault(self.floor(clock), [0.0, 0])
        cell[0] += value
        cell[1] += 1

    def run_means(self, run: dict) -> dict[datetime, float]:
        return {k: s / c for k, (s, c) in run.items()}

    def current(self) -> dict[datetime, float]:
        return self.run_means(self.runs[-1])

    def snapshot(self) -> list[dict[datetime, float]]:
        return [self.run_means(r) for r in self.runs if r]

    def n_buckets(self) -> int:
        return sum(len(r) for r in self.runs)


def features(y: dict[datetime, float], origin: datetime, horizon_min: int, bucket_min: int) -> list[float] | None:
    y0 = y.get(origin)
    if y0 is None:
        return None
    target = origin + timedelta(minutes=horizon_min)
    tod = target.hour + target.minute / 60
    lag = lambda minutes: y.get(origin - timedelta(minutes=minutes), NAN)  # noqa: E731
    recent = [v for i in range(max(1, 30 // bucket_min)) if not math.isnan(v := lag(i * bucket_min))]
    y_yday = y.get(target - timedelta(days=1), NAN)
    y_yday_origin = y.get(origin - timedelta(days=1), NAN)
    return [
        math.sin(2 * math.pi * tod / 24), math.cos(2 * math.pi * tod / 24), tod, target.minute, target.weekday(),
        horizon_min, y0, lag(15), lag(60), sum(recent) / len(recent),
        y_yday, y.get(target - timedelta(days=7), NAN), y_yday_origin,
        y0 + (y_yday - y_yday_origin),  # "now + the change seen yesterday over the same interval" (NaN if unknown)
    ]


def build_dataset(runs: list[dict[datetime, float]], bucket_min: int, max_rows: int, seed: int = 0):
    X, Y, T = [], [], []
    for y in runs:
        for origin in y:
            for h in TRAIN_STEPS_MIN:
                target = origin + timedelta(minutes=h)
                if target not in y:
                    continue
                X.append(features(y, origin, h, bucket_min))
                Y.append(y[target])
                T.append(origin.timestamp())
    X, Y, T = np.asarray(X, float), np.asarray(Y, float), np.asarray(T, float)
    if len(Y) > max_rows:  # uniform subsample keeps training time bounded as history grows
        idx = np.sort(np.random.default_rng(seed).choice(len(Y), max_rows, replace=False))
        X, Y, T = X[idx], Y[idx], T[idx]
    return X, Y, T


def _model() -> HistGradientBoostingRegressor:
    return HistGradientBoostingRegressor(loss="absolute_error", max_iter=200, learning_rate=0.08,
                                         max_leaf_nodes=31, min_samples_leaf=20, l2_regularization=0.1,
                                         random_state=0)


def _groups(X: np.ndarray) -> np.ndarray:
    """Calibration group per row: (horizon, teaching-hours flag) packed into one int."""
    tod = X[:, COL["tod_hour"]]
    day = ((tod >= 8) & (tod < 18) & (X[:, COL["weekday"]] != 6)).astype(int)
    return X[:, COL["horizon_min"]].astype(int) * 2 + day


def calibrate(X: np.ndarray, resid: np.ndarray, min_n: int = 25) -> dict:
    """Residual 10/90 % quantiles per group, with per-horizon and global fallbacks."""
    g, h = _groups(X), X[:, COL["horizon_min"]].astype(int)

    def q(r):
        return float(np.quantile(r, 0.1)), float(np.quantile(r, 0.9))

    table = {"global": q(resid)}
    for key in np.unique(h):
        mask = h == key
        if mask.sum() >= min_n:
            table[f"h{key}"] = q(resid[mask])
    for key in np.unique(g):
        mask = g == key
        if mask.sum() >= min_n:
            table[f"g{key}"] = q(resid[mask])
    return table


def intervals(table: dict, X: np.ndarray) -> np.ndarray:
    """(n, 2) residual offsets per row, using the most specific calibration available."""
    out = np.empty((len(X), 2))
    g, h = _groups(X), X[:, COL["horizon_min"]].astype(int)
    # horizons between calibrated steps use the nearest calibrated horizon
    cal_h = np.array(sorted({int(k[1:]) for k in table if k.startswith("h")}) or [0])
    for i in range(len(X)):
        hn = int(cal_h[np.abs(cal_h - h[i]).argmin()])
        gn = hn * 2 + (g[i] % 2)
        out[i] = table.get(f"g{gn}") or table.get(f"h{hn}") or table["global"]
    return out


def evaluate_and_fit(X: np.ndarray, Y: np.ndarray, T: np.ndarray) -> tuple[dict, dict]:
    """Backtest (fit / calibrate / test in time order), then refit on everything for serving."""
    day = 86400.0
    if T.max() - T.min() >= 4 * day:
        # whole days, so both calibration and test cover every time of day (night alone flatters naive models)
        c90 = T.max() - day
        c80 = c90 - day
    else:
        c80, c90 = np.quantile(T, 0.8), np.quantile(T, 0.9)
    fit, cal, test = T <= c80, (T > c80) & (T <= c90), T > c90
    metrics: dict = {"train_rows": int(fit.sum()), "test_rows": int(test.sum())}
    table = None
    with threadpool_limits(limits=4):  # leave CPU for the live pipeline
        if test.sum() >= 50 and cal.sum() >= 50 and fit.sum() >= 200:
            m = _model().fit(X[fit], Y[fit])
            mid = m.predict(X[test])
            off = intervals(calibrate(X[cal], Y[cal] - m.predict(X[cal])), X[test])
            y = Y[test]
            persist = X[test, COL["y_now"]]
            yday = X[test, COL["y_yesterday"]]
            seasonal = np.where(np.isnan(yday), persist, yday)
            mae, mae_p = float(np.mean(np.abs(y - mid))), float(np.mean(np.abs(y - persist)))
            h60 = X[test, COL["horizon_min"]] == 60
            metrics.update(
                mae_kw=round(mae, 3),
                mae_persistence_kw=round(mae_p, 3),
                mae_seasonal_kw=round(float(np.mean(np.abs(y - seasonal))), 3),
                mae_60min_kw=round(float(np.mean(np.abs(y[h60] - mid[h60]))), 3) if h60.any() else None,
                skill_vs_persistence=round(1 - mae / mae_p, 3) if mae_p > 0 else None,
                interval_coverage=round(float(np.mean((y >= mid + off[:, 0]) & (y <= mid + off[:, 1]))), 3),
            )
            # serving intervals: recalibrate on calibration + test residuals of the out-of-sample model
            recent = T > c80
            table = calibrate(X[recent], Y[recent] - m.predict(X[recent]))
        final = _model().fit(X, Y)
    if table is None:  # tiny history: in-sample residuals (intervals will be optimistic)
        table = calibrate(X, Y - final.predict(X))
    return {"model": final, "intervals": table}, metrics


class ForecastService:
    def __init__(self, campus: dict, bucket_min: int = 5, horizon_min: int = 120, max_rows: int = 40_000) -> None:
        if 15 % bucket_min:
            raise ValueError("bucket_min must divide 15")
        self.bucket_min, self.horizon_min, self.max_rows = bucket_min, horizon_min, max_rows
        self.meter_to_building = {b["meter"]: b["id"] for b in campus["buildings"] if b.get("meter")}
        self.series = {bid: BuildingSeries(bucket_min) for bid in self.meter_to_building.values()}
        self.demand_limit_kw = campus.get("demand_limit_kw")
        self.models: dict[str, dict] = {}
        self.metrics: dict[str, dict] = {}
        self.trained_at: datetime | None = None
        self.train_seconds: float | None = None
        self.samples = 0
        self.training = False
        self._cache: dict[str, tuple[float, dict]] = {}

    # ------------------------------------------------------------------ data
    def reset_history(self) -> None:
        self.series = {bid: BuildingSeries(self.bucket_min) for bid in self.series}
        self._cache.clear()

    def observe(self, meter_id: str, sim_time: str | None, ts, m: dict) -> None:
        bid = self.meter_to_building.get(meter_id)
        if bid is None or m.get("grid") == "down" or "power_kw" not in m:
            return  # outages are not normal demand: keep them out of the training data
        clock = parse_clock(sim_time, ts)
        if clock is not None:
            self.series[bid].add(clock, float(m["power_kw"]))

    @property
    def min_buckets(self) -> int:
        return 24 * 60 // self.bucket_min  # one full campus day before the first training

    def progress(self) -> float:
        return min(1.0, min((s.n_buckets() for s in self.series.values()), default=0) / self.min_buckets)

    def snapshot(self) -> dict[str, list[dict]]:
        return {bid: s.snapshot() for bid, s in self.series.items()}

    # -------------------------------------------------------------- training
    def train(self, snapshot: dict[str, list[dict]]) -> dict | None:
        """CPU-bound: run in a worker thread. Swaps in the new models atomically."""
        if self.progress() < 1:
            return None
        self.training = True
        t0 = time.perf_counter()
        try:
            models, metrics, rows = {}, {}, 0
            for bid, runs in snapshot.items():
                X, Y, T = build_dataset(runs, self.bucket_min, self.max_rows)
                if len(Y) < 300:
                    log.info("forecast: not enough rows for %s (%d)", bid, len(Y))
                    continue
                models[bid], metrics[bid] = evaluate_and_fit(X, Y, T)
                rows += len(Y)
            if not models:
                return None
            self.models, self.metrics, self.samples = models, metrics, rows
            self.trained_at = datetime.now(timezone.utc)
            self.train_seconds = round(time.perf_counter() - t0, 2)
            self._cache.clear()
            log.info("forecast models trained on %d rows in %.1fs: %s", rows, self.train_seconds,
                     {b: m.get("mae_kw") for b, m in metrics.items()})
            return self.model_info()
        finally:
            self.training = False

    def export(self) -> bytes:
        import joblib  # ships with scikit-learn

        buf = io.BytesIO()
        joblib.dump({"models": self.models, "features": FEATURES, "interval_quantiles": [0.1, 0.9],
                     "bucket_min": self.bucket_min, "metrics": self.metrics}, buf)
        return buf.getvalue()

    def model_info(self) -> dict:
        return {
            "algorithm": "HistGradientBoostingRegressor (direct multi-horizon) + split-conformal 80% intervals",
            "features": FEATURES,
            "bucket_min": self.bucket_min,
            "horizon_min": self.horizon_min,
            "trained_at": self.trained_at.isoformat() if self.trained_at else None,
            "train_seconds": self.train_seconds,
            "samples": self.samples,
            "metrics": self.metrics,
        }

    # ------------------------------------------------------------- inference
    def _building(self, bid: str) -> dict:
        s = self.series[bid]
        y = s.current()
        if not y or s.last_clock is None:
            return {"history": [], "forecast": [], "origin": None}
        origin = s.floor(s.last_clock)
        start = origin - timedelta(hours=3)
        history = [(t, v) for t, v in sorted(y.items()) if start <= t <= origin]
        out = {"history": history, "forecast": [], "origin": origin}
        bundle = self.models.get(bid)
        if not bundle or origin not in y:
            return out
        steps = range(self.bucket_min, self.horizon_min + 1, self.bucket_min)
        X = np.asarray([features(y, origin, h, self.bucket_min) for h in steps], float)
        mid = bundle["model"].predict(X)
        off = intervals(bundle["intervals"], X)
        lo, hi = np.minimum(mid + off[:, 0], mid), np.maximum(mid + off[:, 1], mid)
        out["forecast"] = [(origin + timedelta(minutes=h), float(max(0.0, lo[i])), float(max(0.0, mid[i])),
                            float(max(0.0, hi[i]))) for i, h in enumerate(steps)]
        return out

    def forecast(self, building: str = "ALL") -> dict:
        if building != "ALL" and building not in self.series:
            raise KeyError(building)
        hit = self._cache.get(building)
        if hit and time.monotonic() - hit[0] < 10:
            return hit[1]
        ids = list(self.series) if building == "ALL" else [building]
        parts = [self._building(b) for b in ids]

        hist: dict[datetime, list[float]] = {}
        for part in parts:
            for t, v in part["history"]:
                hist.setdefault(t, []).append(v)
        history = [{"t": t.isoformat(), "y": round(sum(v), 3)} for t, v in sorted(hist.items()) if len(v) == len(parts)]

        forecast = []
        if parts and all(p["forecast"] for p in parts):
            n = min(len(p["forecast"]) for p in parts)
            for i in range(n):
                t = parts[0]["forecast"][i][0]
                # summing building quantiles gives a conservative (wider) campus interval
                lo, mid, hi = (sum(p["forecast"][i][k] for p in parts) for k in (1, 2, 3))
                forecast.append({"t": t.isoformat(), "p10": round(lo, 3), "p50": round(mid, 3), "p90": round(hi, 3)})

        status = "ready" if forecast else ("training" if self.training else "collecting" if self.progress() < 1 else "warming_up")
        peak = max(forecast, key=lambda f: f["p50"]) if forecast else None
        result = {
            "building": building,
            "status": status,
            "progress": round(self.progress(), 3),
            "origin": parts[0]["origin"].isoformat() if parts and parts[0]["origin"] else None,
            "history": history,
            "forecast": forecast,
            "peak": peak,
            "energy_kwh_next": round(sum(f["p50"] for f in forecast) * self.bucket_min / 60, 2) if forecast else None,
            "demand_limit_kw": self.demand_limit_kw if building == "ALL" else None,
            "model": self.model_info(),
        }
        self._cache[building] = (time.monotonic(), result)
        return result
