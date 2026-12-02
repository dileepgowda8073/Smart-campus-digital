"""Digital Twin Management Layer: the live virtual replica of every campus asset."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

ROOM_TYPES = ("classroom", "lab", "library")


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def load_campus(path: str | Path) -> dict:
    with open(path, encoding="utf-8") as f:
        campus = json.load(f)
    ids = [a["id"] for a in campus["assets"]]
    if len(ids) != len(set(ids)):
        raise ValueError("campus.json contains duplicate asset ids")
    return campus


def derive_status(asset_type: str, m: dict) -> str:
    if asset_type in ROOM_TYPES:
        return "occupied" if m.get("occupied") else "free"
    if asset_type == "parking":
        return "full" if m.get("free_slots", 1) <= 0 else "available"
    if asset_type == "water_tank":
        lvl = m.get("level_pct", 100)
        return "critical" if lvl < 10 else "low" if lvl < 25 else "ok"
    if asset_type == "energy_meter":
        return "down" if m.get("grid") == "down" else "ok"
    if asset_type == "corridor":
        return "motion" if m.get("motion") else "quiet"
    return "ok"


class DigitalTwin:
    def __init__(self, campus: dict, stale_after_s: float = 20) -> None:
        self.campus = campus
        self.spec: dict[str, dict] = {a["id"]: a for a in campus["assets"]}
        self.buildings: dict[str, dict] = {b["id"]: b for b in campus["buildings"]}
        self.stale_after_s = stale_after_s
        self.state: dict[str, dict] = {
            aid: {"id": aid, "name": a["name"], "type": a["type"], "building": a["building"],
                  "status": "unknown", "online": False, "metrics": {}, "last_seen": None, "device_id": None}
            for aid, a in self.spec.items()
        }
        self._seen: dict[str, datetime] = {}
        self.sim_time: str | None = None
        self.simulator_online: bool | None = None
        self.dirty: set[str] = set()

    # ------------------------------------------------------------------ sync
    def apply(self, msg: dict, now: datetime | None = None) -> dict:
        """Synchronise one telemetry message into the twin. Raises KeyError/ValueError on bad input."""
        now = now or utcnow()
        aid = msg.get("asset_id")
        if aid not in self.spec:
            raise KeyError(aid)
        metrics = msg.get("metrics")
        if not isinstance(metrics, dict):
            raise ValueError("metrics must be an object")
        st = self.state[aid]
        st["metrics"] = metrics
        st["status"] = derive_status(st["type"], metrics)
        st["online"] = True
        st["last_seen"] = now.isoformat()
        st["device_id"] = msg.get("device_id")
        self._seen[aid] = now
        if msg.get("sim_time"):
            self.sim_time = msg["sim_time"]
        self.dirty.add(aid)
        return st

    def check_stale(self, now: datetime | None = None) -> list[str]:
        """Mark assets whose device stopped reporting as offline. Returns newly-offline ids."""
        now = now or utcnow()
        gone = []
        for aid, seen in self._seen.items():
            st = self.state[aid]
            if st["online"] and (now - seen).total_seconds() > self.stale_after_s:
                st["online"] = False
                st["status"] = "offline"
                self.dirty.add(aid)
                gone.append(aid)
        return gone

    def pop_dirty(self) -> list[dict]:
        changed = [self.state[a] for a in sorted(self.dirty)]
        self.dirty.clear()
        return changed

    def snapshot(self) -> list[dict]:
        return list(self.state.values())

    def in_building(self, building: str) -> list[dict]:
        return [s for s in self.state.values() if s["building"] == building]

    # ------------------------------------------------------------- analytics
    def summary(self) -> dict:
        people_by_b: dict[str, int] = {}
        power_by_b: dict[str, float] = {}
        energy_total = 0.0
        cls_occ = cls_total = labs_active = labs_total = equipment = 0
        lots: dict[str, dict] = {}
        water: dict[str, float] = {}
        online = 0
        for st in self.state.values():
            m, t, b = st["metrics"], st["type"], st["building"]
            online += st["online"]
            if t in ROOM_TYPES:
                if st["online"]:
                    people_by_b[b] = people_by_b.get(b, 0) + int(m.get("people", 0))
                if t == "classroom":
                    cls_total += 1
                    cls_occ += bool(st["online"] and m.get("occupied"))
                elif t == "lab":
                    labs_total += 1
                    labs_active += bool(st["online"] and m.get("occupied"))
                    equipment += int(m.get("equipment_in_use", 0)) if st["online"] else 0
            elif t == "energy_meter" and st["online"]:
                power_by_b[b] = round(float(m.get("power_kw", 0)), 3)
                energy_total += float(m.get("energy_kwh", 0))
            elif t == "parking":
                cap = int(self.spec[st["id"]].get("capacity", 0))
                lots[st["id"]] = {"free": int(m.get("free_slots", 0)) if st["online"] else None, "total": cap}
            elif t == "water_tank" and st["online"]:
                water[st["id"]] = round(float(m.get("level_pct", 0)), 1)
        free = sum(l["free"] or 0 for l in lots.values())
        return {
            "sim_time": self.sim_time,
            "simulator_online": self.simulator_online,
            "people_total": sum(people_by_b.values()),
            "people_by_building": people_by_b,
            "classrooms": {"occupied": cls_occ, "total": cls_total},
            "labs": {"active": labs_active, "total": labs_total, "equipment_in_use": equipment},
            "power_kw_total": round(sum(power_by_b.values()), 2),
            "power_by_building": power_by_b,
            "energy_kwh_total": round(energy_total, 2),
            "parking": {"free": free, "total": sum(l["total"] for l in lots.values()), "lots": lots},
            "water_level_pct": water,
            "assets_online": online,
            "assets_total": len(self.state),
        }
