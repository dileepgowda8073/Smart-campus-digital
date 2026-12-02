"""IsolationForest room-anomaly model, trained and tested on the campus simulator's own physics."""
import json
import random
import sys
from collections import namedtuple
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app.anomaly import AnomalyDetector
from app.ml_anomaly import COL, RoomAnomalyModel, RoomFeaturizer
from app.twin import load_campus

ROOT = Path(__file__).resolve().parents[2]
CAMPUS = load_campus(ROOT / "config" / "campus.json")
Row = namedtuple("Row", "ts asset_id sim_time metrics")
START = datetime(2026, 1, 5, 0, 0)  # a Monday


@pytest.fixture(scope="module")
def sim():
    sys.path.insert(0, str(ROOT / "simulator"))
    try:
        import simulator
    except ImportError as e:  # paho-mqtt missing in a minimal environment
        pytest.skip(f"simulator not importable: {e}")
    return simulator


def run(sim, campus, start, days, step_min, on_step=None):
    """Advance the simulator; returns room rows. on_step(t, msgs) is called once per time step."""
    rows, t = [], start
    while t < start + timedelta(days=days):
        msgs = [m for m in campus.step(t, step_min) if m["type"] in ("classroom", "lab")]
        rows += [Row(t, m["asset_id"], m["sim_time"], m["metrics"]) for m in msgs]
        if on_step:
            on_step(t, msgs)
        t += timedelta(minutes=step_min)
    return rows


def test_featurizer_tracks_ac_runtime_and_skips_unknown_history():
    spec = next(a for a in CAMPUS["assets"] if a["type"] == "classroom")
    f = RoomFeaturizer(spec)
    t = datetime(2026, 1, 5, 9, 0)
    on = {"hvac_on": True, "lights_on": True, "occupied": True, "people": 30, "power_kw": 2.0, "temperature": 25}
    assert f.update(on, t) is None                       # AC already on: unknown since when
    assert f.update({**on, "hvac_on": False}, t + timedelta(minutes=5)) is not None
    x = f.update(on, t + timedelta(minutes=10))
    assert x[COL["hvac_on_min"]] == 0
    x = f.update(on, t + timedelta(minutes=40))
    assert x[COL["hvac_on_min"]] == 30
    assert f.update(on, t - timedelta(hours=2)) is None  # clock went backwards: new run, history unknown


def test_detects_ac_failures_with_few_false_alarms(sim, monkeypatch):
    random.seed(11)
    with open(sim.CAMPUS_FILE, encoding="utf-8") as fh:
        campus_spec = json.load(fh)

    # 6 clean days (equipment faults still happen; training leaves them out) at the stored 5-minute rate
    monkeypatch.setattr(sim, "HVAC_FAULT_RATE", 0.0)
    campus = sim.Campus(campus_spec)
    history = run(sim, campus, START, 6, 5)
    model = RoomAnomalyModel(CAMPUS)
    info = model.train(history)
    assert info is not None
    held_out = info["metrics"]
    assert held_out["flag_rate"] < 0.02, held_out

    # two more days, scored live (once per step, like the runtime loop), with frequent AC failures
    monkeypatch.setattr(sim, "HVAC_FAULT_RATE", 3.0)
    detector = AnomalyDetector()
    opened: list = []      # (asset, campus time, the fault episode under way or None, message)
    episodes: dict = {}    # (asset, fail_until) -> readings with the AC on while it was failed

    def on_step(t, msgs):
        for msg in msgs:
            aid = msg["asset_id"]
            detector.evaluate(model.specs[aid], msg["metrics"], t)
            model.observe(aid, msg["metrics"], msg["sim_time"], None)
            failed = campus.state[aid]["hvac_fail_until"]
            if failed and msg["metrics"]["hvac_on"]:
                episodes[(aid, failed)] = episodes.get((aid, failed), 0) + 1
        for kind, alert in model.score_pending(detector, t):
            if kind == "opened":
                opened.append((alert.asset_id, t, campus.state[alert.asset_id]["hvac_fail_until"], alert.message))

    run(sim, campus, START + timedelta(days=6), 2, 5, on_step)

    real = [k for k, n in episodes.items() if n >= 3]  # AC on for 15+ campus-minutes while failed
    assert len(real) >= 10, episodes
    caught = [k for k in real if any(o[0] == k[0] and o[2] == k[1] for o in opened)]
    false = [o for o in opened if o[2] is None]
    print(f"\nAC failures caught {len(caught)}/{len(real)}, false alerts {len(false)} in 48 room-days, held-out {held_out}")
    assert len(caught) >= 0.9 * len(real), (len(caught), len(real), opened)
    assert len(false) <= 2, false
    ac_msgs = [o for o in opened if o[2] and "AC may have failed" in o[3]]
    assert len(ac_msgs) >= 0.8 * len([o for o in opened if o[2]]), opened  # the alert names the likely cause
