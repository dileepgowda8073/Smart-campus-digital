from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from app.anomaly import AnomalyDetector, expected_power
from app.twin import DigitalTwin, load_campus
from app.whatif import simulate_outage

CAMPUS = load_campus(Path(__file__).resolve().parents[2] / "config" / "campus.json")
T0 = datetime(2026, 1, 5, 10, tzinfo=timezone.utc)


def room_msg(aid="C101", occupied=True, people=30, power=2.0, lights=True, hvac=True, **extra):
    return {"asset_id": aid, "device_id": "x", "sim_time": "2026-01-05 10:00",
            "metrics": {"occupied": occupied, "people": people, "power_kw": power, "temperature": 24,
                        "lights_on": lights, "hvac_on": hvac, **extra}}


def test_apply_updates_state_and_summary():
    t = DigitalTwin(CAMPUS)
    st = t.apply(room_msg(), T0)
    assert st["status"] == "occupied" and st["online"]
    t.apply({"asset_id": "EM-A", "metrics": {"power_kw": 12.5, "energy_kwh": 3, "grid": "up"}}, T0)
    s = t.summary()
    assert s["people_total"] == 30
    assert s["classrooms"] == {"occupied": 1, "total": 20}
    assert s["power_by_building"] == {"A": 12.5}


def test_unknown_asset_and_bad_payload_rejected():
    t = DigitalTwin(CAMPUS)
    with pytest.raises(KeyError):
        t.apply({"asset_id": "NOPE", "metrics": {}})
    with pytest.raises(ValueError):
        t.apply({"asset_id": "C101", "metrics": "x"})


def test_stale_devices_go_offline():
    t = DigitalTwin(CAMPUS, stale_after_s=10)
    t.apply(room_msg(), T0)
    assert t.check_stale(T0 + timedelta(seconds=5)) == []
    assert t.check_stale(T0 + timedelta(seconds=11)) == ["C101"]
    assert t.state["C101"]["status"] == "offline"


def test_energy_waste_needs_consecutive_readings_and_clears():
    d, spec = AnomalyDetector(), {a["id"]: a for a in CAMPUS["assets"]}["C101"]
    m = room_msg(occupied=False, people=0, power=1.5)["metrics"]
    assert d.evaluate(spec, m, T0) == [] and d.evaluate(spec, m, T0) == []
    ev = d.evaluate(spec, m, T0)
    assert [(e, a.kind) for e, a in ev] == [("opened", "energy_waste")]
    off = room_msg(occupied=False, people=0, power=0.15, lights=False, hvac=False)["metrics"]
    assert [(e, a.kind) for e, a in d.evaluate(spec, off, T0)] == [("resolved", "energy_waste")]


def test_power_spike_detected_against_model_and_not_on_normal_jumps():
    d, spec = AnomalyDetector(), {a["id"]: a for a in CAMPUS["assets"]}["L2"]
    for i in range(30):  # alternate idle / busy lab: normal behaviour, must not alert
        busy = i % 2 == 0
        m = {"occupied": busy, "people": 20 if busy else 0, "equipment_in_use": 15 if busy else 0,
             "lights_on": busy, "hvac_on": busy, "temperature": 24}
        m["power_kw"] = expected_power(spec, m) * 1.02
        assert d.evaluate(spec, m, T0) == []
    fault = {"occupied": True, "people": 20, "equipment_in_use": 15, "lights_on": True, "hvac_on": True,
             "temperature": 24}
    fault["power_kw"] = expected_power(spec, fault) + 5
    ev = d.evaluate(spec, fault, T0)
    assert [(e, a.kind, a.severity) for e, a in ev] == [("opened", "power_spike", "critical")]


def test_outage_whatif_reports_people_and_water():
    t = DigitalTwin(CAMPUS)
    t.apply(room_msg("L1", people=35, power=9, equipment_in_use=30), T0)
    t.apply({"asset_id": "EM-LAB", "metrics": {"power_kw": 22.0, "grid": "up"}}, T0)
    t.apply({"asset_id": "WT1", "metrics": {"level_pct": 10, "capacity_l": 50000, "outflow_lpm": 100}}, T0)
    r = simulate_outage(t, ["LAB", "UTIL"], duration_min=120)
    lab = r["buildings"][0]
    assert lab["people_affected"] == 35 and lab["unserved_kw"] == 7.0 and lab["lab_equipment_interrupted"] == 30
    assert r["water"][0]["minutes_until_empty"] == 50.0 and r["water"][0]["runs_dry_during_outage"]
    assert r["severity"] == "critical"
    with pytest.raises(ValueError):
        simulate_outage(t, ["MARS"], 10)
