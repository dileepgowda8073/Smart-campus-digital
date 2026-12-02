"""What-if simulation: predict the impact of a power outage on the *current* campus state
without touching the real (physical) campus. Runs entirely on the twin."""
from __future__ import annotations

from .twin import DigitalTwin


def simulate_outage(twin: DigitalTwin, buildings: list[str] | None, duration_min: float) -> dict:
    targets = buildings or list(twin.buildings)
    unknown = [b for b in targets if b not in twin.buildings]
    if unknown:
        raise ValueError(f"unknown building(s): {', '.join(unknown)}")
    if duration_min <= 0:
        raise ValueError("duration_min must be positive")

    impacts = []
    worst = "low"
    people_total = 0
    load_total = unserved_total = 0.0

    for bid in targets:
        b = twin.buildings[bid]
        states = twin.in_building(bid)
        meter = twin.state.get(b.get("meter") or "")
        if meter and meter["online"]:
            load = float(meter["metrics"].get("power_kw", 0))
        else:
            load = sum(float(s["metrics"].get("power_kw", 0)) for s in states)
        rooms = [s for s in states if s["type"] in ("classroom", "lab", "library") and s["metrics"].get("occupied")]
        people = sum(int(s["metrics"].get("people", 0)) for s in rooms)
        labs = [s for s in states if s["type"] == "lab" and s["metrics"].get("equipment_in_use", 0) > 0]
        equipment = sum(int(s["metrics"]["equipment_in_use"]) for s in labs)
        backup, critical = float(b.get("backup_kw", 0)), float(b.get("critical_kw", 0))
        unserved = max(0.0, load - backup)
        critical_ok = backup >= critical

        actions: list[str] = []
        if people:
            actions.append(f"Notify {people} occupants in {len(rooms)} room(s); open emergency lighting circuits.")
        if labs:
            names = ", ".join(twin.spec[s["id"]]["name"] for s in labs)
            actions.append(f"Safely shut down {equipment} running lab machine(s) in {names} to avoid data loss/damage.")
        crit_labs = [s for s in labs if twin.spec[s["id"]].get("critical")]
        if crit_labs and not critical_ok:
            actions.append("Backup capacity below critical load: prioritise " + ", ".join(twin.spec[s["id"]]["name"] for s in crit_labs) + ".")
        if load > backup > 0:
            actions.append(f"Shed {load - backup:.1f} kW non-critical load (AC, corridor lighting) to stay within {backup:.0f} kW backup.")

        level = "low"
        if people > 100 or unserved > 10:
            level = "high"
        if not critical_ok:
            level = "critical"
        elif people > 0 and level == "low":
            level = "medium"
        worst = max(worst, level, key=["low", "medium", "high", "critical"].index)

        people_total += people
        load_total += load
        unserved_total += unserved
        impacts.append({
            "building": bid, "name": b["name"], "load_kw": round(load, 2), "backup_kw": backup,
            "critical_load_kw": critical, "critical_load_covered": critical_ok,
            "unserved_kw": round(unserved, 2), "people_affected": people, "occupied_rooms": len(rooms),
            "lab_equipment_interrupted": equipment, "severity": level, "actions": actions,
        })

    water = []
    if "UTIL" in targets:
        for s in twin.state.values():
            if s["type"] != "water_tank" or not s["metrics"]:
                continue
            m = s["metrics"]
            litres = float(m.get("level_pct", 0)) / 100 * float(m.get("capacity_l", 0))
            out = float(m.get("outflow_lpm", 0))
            minutes_left = litres / out if out > 0 else None
            runs_dry = minutes_left is not None and minutes_left < duration_min
            water.append({"tank": s["id"], "level_pct": m.get("level_pct"), "outflow_lpm": out,
                          "minutes_until_empty": round(minutes_left, 1) if minutes_left is not None else None,
                          "runs_dry_during_outage": runs_dry})
            if runs_dry:
                worst = "critical"

    recs = [a for i in impacts for a in i["actions"]]
    if any(w["runs_dry_during_outage"] for w in water):
        recs.append("Water pumps are down and a tank will run dry within the outage window: start water rationing / arrange tanker.")
    elif water:
        recs.append("Pumps are offline; tank reserves cover the outage window. Monitor levels.")

    return {
        "scenario": {"type": "power_outage", "buildings": targets, "duration_min": duration_min},
        "based_on_sim_time": twin.sim_time,
        "severity": worst,
        "totals": {
            "people_affected": people_total,
            "load_lost_kw": round(load_total, 2),
            "unserved_kw": round(unserved_total, 2),
            "energy_unserved_kwh": round(unserved_total * duration_min / 60, 2),
        },
        "buildings": impacts,
        "water": water,
        "recommendations": recs,
    }
