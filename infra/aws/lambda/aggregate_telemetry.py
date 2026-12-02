"""
AWS Lambda - serverless analytics on archived telemetry.

Trigger: S3 ObjectCreated on  telemetry/*.jsonl.gz  (written by the backend archiver)
Output : reports/<same partition>/<file>.summary.json  with per-building energy stats,
         peak occupancy, parking and water extremes. Cheap, pay-per-use processing that
         never touches the live system.
"""
import gzip
import json
import os
import urllib.parse
from collections import defaultdict
from datetime import datetime

import boto3

s3 = boto3.client("s3", endpoint_url=os.getenv("S3_ENDPOINT_URL") or None)


def summarise(records: list[dict]) -> dict:
    power = defaultdict(list)
    people = defaultdict(int)
    # rows are sampled per asset every ~10 s: take each room once per 20 s window, then sum per building
    window_people = defaultdict(dict)  # (window, building) -> {asset: people}
    parking_min_free = {}
    water_min = {}
    first = last = None
    for r in records:
        first = r["ts"] if first is None or r["ts"] < first else first
        last = r["ts"] if last is None or r["ts"] > last else last
        m, t, aid = r["metrics"], r["type"], r["asset_id"]
        if t == "energy_meter":
            power[r["building"]].append(float(m.get("power_kw", 0)))
        elif t in ("classroom", "lab", "library"):
            w = int(datetime.fromisoformat(r["ts"]).timestamp() // 20)
            rooms = window_people[(w, r["building"])]
            rooms[aid] = max(rooms.get(aid, 0), int(m.get("people", 0)))
        elif t == "parking":
            parking_min_free[aid] = min(parking_min_free.get(aid, 10**9), int(m.get("free_slots", 0)))
        elif t == "water_tank":
            water_min[aid] = round(min(water_min.get(aid, 100.0), float(m.get("level_pct", 100))), 1)
    for (_w, b), rooms in window_people.items():
        people[b] = max(people[b], sum(rooms.values()))
    return {
        "window": {"from": first, "to": last, "records": len(records)},
        "power_kw": {b: {"avg": round(sum(v) / len(v), 2), "peak": round(max(v), 2), "samples": len(v)} for b, v in power.items()},
        "peak_people": dict(people),
        "parking_min_free": parking_min_free,
        "water_min_level_pct": water_min,
    }


def handler(event, _context=None):
    out = []
    for rec in event.get("Records", []):
        bucket = rec["s3"]["bucket"]["name"]
        key = urllib.parse.unquote_plus(rec["s3"]["object"]["key"])
        if not key.startswith("telemetry/") or not key.endswith(".jsonl.gz"):
            continue
        body = s3.get_object(Bucket=bucket, Key=key)["Body"].read()
        lines = gzip.decompress(body).decode().splitlines()
        report = summarise([json.loads(l) for l in lines if l.strip()])
        report["source"] = f"s3://{bucket}/{key}"
        out_key = "reports/" + key[len("telemetry/"):].replace(".jsonl.gz", ".summary.json")
        s3.put_object(Bucket=bucket, Key=out_key, Body=json.dumps(report, indent=2).encode(), ContentType="application/json")
        out.append(out_key)
    return {"reports": out}
