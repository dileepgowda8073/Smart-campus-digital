"""
Virtual IoT layer for the Smart Campus Digital Twin.

Emulates the ESP32 sensor nodes described in the architecture (PIR, DHT22,
ultrasonic counters, current sensors, water-level sensors) and publishes their
readings over MQTT, exactly as real devices would. Swap any virtual device for a
real ESP32 (see firmware/) - the backend can't tell the difference.

Topics
  publish   campus/telemetry/{building}/{asset_id}   JSON telemetry (QoS 0)
  subscribe campus/cmd/{asset_id}                    commands from the twin (QoS 1)
  subscribe campus/cmd/campus                        campus-wide drills (outage/restore)
  publish   campus/status/simulator                  online/offline (retained, LWT)
"""
from __future__ import annotations

import json
import logging
import math
import os
import random
import threading
import time
import zlib
from datetime import datetime, timedelta, timezone

import paho.mqtt.client as mqtt

log = logging.getLogger("simulator")

BROKER = os.getenv("MQTT_HOST", "localhost")
PORT = int(os.getenv("MQTT_PORT", "1883"))
USERNAME = os.getenv("MQTT_USERNAME") or None
PASSWORD = os.getenv("MQTT_PASSWORD") or None
CAMPUS_FILE = os.getenv("CAMPUS_FILE", os.path.join(os.path.dirname(__file__), "..", "config", "campus.json"))
INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "2"))       # real seconds between readings
SPEED = float(os.getenv("SIM_SPEED", "30"))                 # sim seconds per real second
START_HOUR = float(os.getenv("SIM_START_HOUR", "8.5"))      # campus clock at start (-1 = real local time)
WASTE_PROB = float(os.getenv("WASTE_PROB", "0.15"))         # chance a room is left with lights/AC on
FAULT_RATE = float(os.getenv("FAULT_RATE_PER_HOUR", "0.5"))  # lab equipment faults per sim hour (campus-wide)
# AC (HVAC) failures per sim hour, campus-wide: the unit still reports "on" but the compressor
# has stopped, so the room warms up and draws less power. No rule names this; the ML detector finds it.
HVAC_FAULT_RATE = float(os.getenv("HVAC_FAULT_RATE_PER_HOUR", "0.3"))
SEED = int(os.getenv("SIM_SEED", "42"))
# Assets served by real hardware (e.g. "C101,L1"): the simulator stops publishing for them.
EXCLUDE = {a.strip() for a in os.getenv("SIM_EXCLUDE", "").split(",") if a.strip()}


def seeded(*parts) -> random.Random:
    """Deterministic RNG so a room's timetable is stable for a given day/hour."""
    return random.Random(zlib.crc32("|".join(map(str, (SEED, *parts))).encode()))


class SimClock:
    def __init__(self) -> None:
        self.t0 = time.monotonic()
        now = datetime.now()
        if START_HOUR < 0:
            self.start = now
        else:
            self.start = now.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(hours=START_HOUR)

    def now(self) -> datetime:
        return self.start + timedelta(seconds=(time.monotonic() - self.t0) * SPEED)


def outdoor_temp(t: datetime) -> float:
    h = t.hour + t.minute / 60
    return 27 + 6 * math.sin((h - 9) / 24 * 2 * math.pi)


class Campus:
    def __init__(self, spec: dict) -> None:
        self.spec = spec
        self.assets = {a["id"]: a for a in spec["assets"]}
        self.n_rooms = sum(1 for a in spec["assets"] if a["type"] in ("classroom", "lab"))
        self.outage: set[str] = set()
        self.lock = threading.Lock()
        self.state: dict[str, dict] = {}
        for a in spec["assets"]:
            s: dict = {"lights_on": False, "hvac_on": False, "left_on": False, "manual_off": False,
                       "was_occupied": False, "temperature": 26.0}
            if a["type"] == "parking":
                s["occupied"] = 0
            if a["type"] == "water_tank":
                s.update(level_l=a["capacity_l"] * 0.7, pump_on=False, pump_mode="auto")
            if a["type"] == "energy_meter":
                s["energy_kwh"] = 0.0
            if a["type"] == "lab":
                s["fault_until"] = None
            if a["type"] in ("classroom", "lab"):
                s["hvac_fail_until"] = None
            self.state[a["id"]] = s

    # ---------- commands coming down from the digital twin ----------
    def command(self, asset_id: str, cmd: dict) -> None:
        action = cmd.get("action")
        with self.lock:
            if asset_id == "campus":
                if action == "outage":
                    self.outage |= set(cmd.get("buildings") or [b["id"] for b in self.spec["buildings"]])
                elif action == "restore":
                    self.outage -= set(cmd.get("buildings") or list(self.outage))
                log.warning("campus drill %s -> outage=%s", action, sorted(self.outage))
                return
            s = self.state.get(asset_id)
            if s is None:
                log.warning("command for unknown asset %s", asset_id)
                return
            if action in ("lights_off", "hvac_off", "all_off"):
                if action in ("lights_off", "all_off"):
                    s["lights_on"] = False
                if action in ("hvac_off", "all_off"):
                    s["hvac_on"] = False
                s["left_on"] = False
                s["manual_off"] = True
            elif action == "pump":
                s["pump_mode"] = cmd.get("state", "auto")
            elif action == "reset":  # maintenance visit: clears equipment and AC faults
                s["fault_until"] = None
                s["hvac_fail_until"] = None
            log.info("command %s -> %s", asset_id, cmd)

    # ---------- physics / behaviour models ----------
    def class_in_session(self, asset_id: str, t: datetime, prob: float, first: int, last: int) -> bool:
        if not (first <= t.hour < last) or t.hour == 13 or t.weekday() >= 6:
            return False
        return t.minute < 50 and seeded(asset_id, t.date(), t.hour).random() < prob

    def step(self, t: datetime, dt_min: float) -> list[dict]:
        with self.lock:
            return self._step(t, dt_min)

    def _step(self, t: datetime, dt_min: float) -> list[dict]:
        out: list[dict] = []
        power: dict[str, float] = {}
        people_total = 0
        building_people: dict[str, int] = {}
        hour = t.hour + t.minute / 60

        for a in self.spec["assets"]:
            aid, typ, b = a["id"], a["type"], a["building"]
            s = self.state[aid]
            down = b in self.outage
            m: dict

            if typ in ("classroom", "lab"):
                pm = a["power_model"]
                occ = self.class_in_session(aid, t, 0.7 if typ == "classroom" else 0.75, 9, 17)
                if occ:
                    r = seeded(aid, t.date(), t.hour, "n")
                    people = max(1, int(a["capacity"] * r.uniform(0.45, 0.95)) + random.randint(-1, 1))
                else:
                    people = 0
                if occ and not s["was_occupied"]:
                    s["manual_off"] = False
                if not occ and s["was_occupied"]:
                    s["left_on"] = random.random() < WASTE_PROB
                s["was_occupied"] = occ
                on = (occ or s["left_on"]) and not s["manual_off"] and not down
                if s["left_on"] and hour >= 22:
                    s["left_on"] = False
                s["lights_on"] = s["hvac_on"] = on
                if s["hvac_fail_until"] is None and on and occ and random.random() < HVAC_FAULT_RATE * dt_min / 60 / self.n_rooms:
                    s["hvac_fail_until"] = t + timedelta(minutes=random.uniform(40, 90))
                    log.warning("injecting AC failure in %s", aid)
                if s["hvac_fail_until"] is not None and t >= s["hvac_fail_until"]:
                    s["hvac_fail_until"] = None
                cooling = s["hvac_on"] and s["hvac_fail_until"] is None
                target = 23.0 if cooling else outdoor_temp(t) + 1
                target += 0.03 * people
                s["temperature"] += (target - s["temperature"]) * min(1.0, 0.08 * dt_min)
                kw = 0.0 if down else pm["base_kw"]
                if s["lights_on"]:
                    kw += pm["lights_kw"]
                if s["hvac_on"]:
                    hvac = pm["hvac_kw"] * (0.6 + 0.4 * min(1.0, people / a["capacity"]))
                    kw += hvac if cooling else 0.15 * pm["hvac_kw"]  # failed: only the fan runs
                m = {"occupied": occ, "people": people, "temperature": round(s["temperature"] + random.gauss(0, 0.15), 2),
                     "humidity": round(45 + people * 0.12 + random.gauss(0, 1), 1),
                     "lights_on": s["lights_on"], "hvac_on": s["hvac_on"]}
                if typ == "lab":
                    eq = 0 if down or not occ else min(a["equipment_total"], int(people * random.uniform(0.7, 1.0)))
                    kw += eq * pm["per_equipment_kw"]
                    if s["fault_until"] is None and not down and occ and random.random() < FAULT_RATE * dt_min / 60 / 4:
                        s["fault_until"] = t + timedelta(minutes=random.uniform(20, 45))
                        log.warning("injecting equipment fault in %s", aid)
                    if s["fault_until"] is not None:
                        if t >= s["fault_until"]:
                            s["fault_until"] = None
                        elif not down:
                            kw += 4.5 + random.uniform(-0.5, 1.5)
                    m["equipment_in_use"] = eq
                    m["equipment_total"] = a["equipment_total"]
                m["power_kw"] = round(max(0.0, kw * random.uniform(0.97, 1.03)), 3)
                power[b] = power.get(b, 0) + m["power_kw"]
                people_total += people
                building_people[b] = building_people.get(b, 0) + people

            elif typ == "library":
                pm = a["power_model"]
                open_ = 8 <= hour < 22 and not down
                curve = max(0.0, math.sin((hour - 8) / 14 * math.pi)) ** 1.5 if 8 <= hour < 22 else 0
                people = int(a["capacity"] * 0.85 * curve * random.uniform(0.92, 1.08))
                target = (23.0 if open_ else outdoor_temp(t) + 1) + 0.008 * people
                s["temperature"] += (target - s["temperature"]) * min(1.0, 0.05 * dt_min)
                kw = 0.0 if down else pm["base_kw"] + (pm["lights_kw"] + pm["hvac_kw"] * (0.5 + 0.5 * curve) if open_ else 0)
                m = {"occupied": people > 0, "people": people, "temperature": round(s["temperature"] + random.gauss(0, 0.1), 2),
                     "humidity": round(44 + people * 0.02 + random.gauss(0, 0.8), 1),
                     "lights_on": open_, "hvac_on": open_, "power_kw": round(kw * random.uniform(0.98, 1.02), 3)}
                power[b] = power.get(b, 0) + m["power_kw"]
                people_total += people
                building_people[b] = building_people.get(b, 0) + people

            elif typ == "parking":
                cap = a["capacity"]
                if aid == "P1":  # staff
                    frac = 0.88 if 8.5 <= hour < 17 else (0.4 if 8 <= hour < 8.5 or 17 <= hour < 18 else 0.05)
                else:            # students
                    frac = 0.95 if 9.5 <= hour < 15.5 else (0.5 if 8.5 <= hour < 9.5 or 15.5 <= hour < 17.5 else 0.08)
                target = int(cap * frac)
                moves = max(1, int(cap * 0.1 * dt_min / 5))
                diff = target - s["occupied"]
                s["occupied"] += max(-moves, min(moves, diff)) + random.choice((-1, 0, 0, 1))
                s["occupied"] = max(0, min(cap, s["occupied"]))
                m = {"total_slots": cap, "occupied_slots": s["occupied"], "free_slots": cap - s["occupied"]}

            elif typ == "corridor":
                continue  # computed after rooms (needs building totals)
            elif typ in ("water_tank", "energy_meter"):
                continue  # computed after everything else
            else:
                continue
            out.append(self._msg(a, t, m))

        for a in self.spec["assets"]:
            aid, typ, b = a["id"], a["type"], a["building"]
            s = self.state[aid]
            if typ == "corridor":
                pop = building_people.get(b, 0)
                busy = 3.0 if (t.minute >= 48 or t.minute < 5) else 1.0
                ev = int(max(0, random.gauss(pop / 25 * busy, 1.0)))
                m = {"motion": ev > 0, "motion_events_per_min": ev}
            elif typ == "water_tank":
                share = a["capacity_l"] / sum(x["capacity_l"] for x in self.spec["assets"] if x["type"] == "water_tank")
                outflow = (40 + people_total * 0.5) * share * random.uniform(0.9, 1.1)
                pct = s["level_l"] / a["capacity_l"] * 100
                if s["pump_mode"] == "auto":
                    if pct < 35:
                        s["pump_on"] = True
                    elif pct > 92:
                        s["pump_on"] = False
                else:
                    s["pump_on"] = s["pump_mode"] == "on"
                running = s["pump_on"] and "UTIL" not in self.outage
                inflow = a["pump_lpm"] if running else 0
                s["level_l"] = max(0.0, min(a["capacity_l"], s["level_l"] + (inflow - outflow) * dt_min))
                m = {"level_pct": round(s["level_l"] / a["capacity_l"] * 100 + random.gauss(0, 0.2), 2),
                     "capacity_l": a["capacity_l"], "inflow_lpm": inflow, "outflow_lpm": round(outflow, 1),
                     "pump_on": running, "pump_mode": s["pump_mode"]}
            elif typ == "energy_meter":
                down = b in self.outage
                kw = 0.0 if down else power.get(b, 0) + self.spec["building_base_kw"].get(b, 0) * random.uniform(0.95, 1.05)
                s["energy_kwh"] += kw * dt_min / 60
                volt = 0.0 if down else round(random.gauss(230, 1.5), 1)
                m = {"power_kw": round(kw, 3), "energy_kwh": round(s["energy_kwh"], 3), "voltage": volt,
                     "current_a": round(kw * 1000 / (3 * 230 * 0.95), 2) if not down else 0.0, "grid": "down" if down else "up"}
            else:
                continue
            out.append(self._msg(a, t, m))
        return out

    def _msg(self, a: dict, t: datetime, metrics: dict) -> dict:
        return {"asset_id": a["id"], "type": a["type"], "building": a["building"],
                "device_id": f"esp32-{a['id'].lower()}",
                "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                "sim_time": t.strftime("%Y-%m-%d %H:%M"), "metrics": metrics}


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    with open(CAMPUS_FILE, encoding="utf-8") as f:
        campus = Campus(json.load(f))

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"campus-simulator-{os.getpid()}")
    if USERNAME:
        client.username_pw_set(USERNAME, PASSWORD)
    client.will_set("campus/status/simulator", "offline", qos=1, retain=True)

    def on_connect(c, _u, _f, rc, _p):
        if rc.is_failure:
            log.error("MQTT connect failed: %s", rc)
            return
        log.info("connected to mqtt://%s:%s", BROKER, PORT)
        c.subscribe("campus/cmd/#", qos=1)
        c.publish("campus/status/simulator", "online", qos=1, retain=True)

    def on_message(_c, _u, msg):
        try:
            campus.command(msg.topic.rsplit("/", 1)[-1], json.loads(msg.payload))
        except Exception:  # noqa: BLE001 - never let a bad command kill the device loop
            log.exception("bad command on %s", msg.topic)

    client.on_connect = on_connect
    client.on_message = on_message
    client.reconnect_delay_set(1, 30)
    while True:
        try:
            client.connect(BROKER, PORT, keepalive=30)
            break
        except OSError as e:
            log.warning("broker not reachable (%s), retrying...", e)
            time.sleep(2)
    client.loop_start()

    clock = SimClock()
    dt_min = INTERVAL * SPEED / 60
    log.info("simulating %d devices, every %.1fs, speed x%.0f", len(campus.assets), INTERVAL, SPEED)
    next_tick = time.monotonic()
    while True:
        for msg in campus.step(clock.now(), dt_min):
            if msg["asset_id"] in EXCLUDE:
                continue
            client.publish(f"campus/telemetry/{msg['building']}/{msg['asset_id']}", json.dumps(msg), qos=0)
        next_tick += INTERVAL
        time.sleep(max(0.0, next_tick - time.monotonic()))


if __name__ == "__main__":
    main()
