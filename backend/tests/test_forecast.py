import math
import random
from datetime import datetime, timedelta
from pathlib import Path

from app.forecast import BuildingSeries, ForecastService, parse_clock
from app.twin import load_campus

CAMPUS = load_campus(Path(__file__).resolve().parents[2] / "config" / "campus.json")
START = datetime(2026, 1, 5, 0, 0)  # a Monday


def daily_load(t: datetime, rng: random.Random) -> float:
    """Synthetic building: base load, teaching hours 9-17 (lunch dip), no classes on Sunday."""
    h = t.hour + t.minute / 60
    kw = 3.0
    if t.weekday() != 6 and 9 <= h < 17 and int(h) != 13:
        kw += 12 + 4 * math.sin(h)
    return kw + rng.gauss(0, 0.4)


def feed(svc: ForecastService, days: float, start=START, seed=1) -> datetime:
    rng = random.Random(seed)
    t = start
    end = start + timedelta(days=days)
    while t < end:
        for meter in svc.meter_to_building:
            svc.observe(meter, t.strftime("%Y-%m-%d %H:%M"), None, {"power_kw": daily_load(t, rng), "grid": "up"})
        t += timedelta(minutes=5)
    return t


def test_collecting_until_one_campus_day():
    svc = ForecastService(CAMPUS)
    feed(svc, 0.5)
    assert 0.45 < svc.progress() < 0.55
    assert svc.train(svc.snapshot()) is None
    f = svc.forecast("ALL")
    assert f["status"] == "collecting" and f["forecast"] == [] and f["history"]


def test_model_beats_naive_baselines_and_intervals_are_ordered():
    svc = ForecastService(CAMPUS)
    # one week ending Wednesday 08:30: the held-out test day is a teaching day (Tue 08:30 -> Wed 08:30)
    # and the next 2 h contain the 09:00 ramp-up
    feed(svc, 7 + 8.5 / 24, start=START + timedelta(days=2))
    info = svc.train(svc.snapshot())
    assert info is not None
    m = info["metrics"]["A"]
    assert m["mae_kw"] < 0.6 * m["mae_persistence_kw"], m      # clearly better than "load stays the same"
    assert 0.6 <= m["interval_coverage"] <= 0.97, m            # 80 % interval roughly calibrated

    f = svc.forecast("A")
    assert f["status"] == "ready" and len(f["forecast"]) == 24
    assert all(p["p10"] <= p["p50"] <= p["p90"] for p in f["forecast"])
    ramp = {p["t"][11:16]: p["p50"] for p in f["forecast"]}
    assert ramp["08:40"] < 6 and ramp["09:30"] > 10            # the model anticipates classes starting at 09:00

    campus = svc.forecast("ALL")
    assert abs(campus["forecast"][5]["p50"] - sum(svc.forecast(b)["forecast"][5]["p50"] for b in svc.series)) < 0.01
    assert campus["peak"]["p50"] == max(p["p50"] for p in campus["forecast"])
    assert campus["demand_limit_kw"] == CAMPUS["demand_limit_kw"]


def test_clock_reset_starts_a_new_run_and_outages_are_ignored():
    s = BuildingSeries(5)
    s.add(datetime(2026, 1, 5, 10, 0), 5)
    s.add(datetime(2026, 1, 5, 10, 5), 7)
    s.add(datetime(2026, 1, 5, 8, 30), 1)  # simulator restarted
    assert len(s.runs) == 2 and s.current() == {datetime(2026, 1, 5, 8, 30): 1}

    svc = ForecastService(CAMPUS)
    svc.observe("EM-A", "2026-01-05 10:00", None, {"power_kw": 0.0, "grid": "down"})
    assert svc.series["A"].n_buckets() == 0


def test_parse_clock_prefers_campus_time():
    assert parse_clock("2026-01-05 09:15", "2030-01-01T00:00:00+00:00") == datetime(2026, 1, 5, 9, 15)
    assert parse_clock(None, "2026-01-05T09:15:00+05:30") == datetime(2026, 1, 5, 3, 45)
