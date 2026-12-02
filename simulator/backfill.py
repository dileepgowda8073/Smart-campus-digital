"""
Generate historical telemetry for the simulated campus (cold start for the ML forecaster).

Runs the same campus model as simulator.py over past days at 5-minute steps and writes
CSV rows for PostgreSQL COPY to stdout. Rows get past timestamps (ending yesterday
midnight UTC), so they never mix with live data in time windows.

  docker compose run --rm -T simulator python backfill.py --days 6 |
    docker compose exec -T postgres psql -U twin -d campus_twin -c "COPY telemetry(ts,asset_id,building,type,sim_time,metrics) FROM STDIN WITH (FORMAT csv)"
  curl -X POST "localhost:8000/api/forecast/retrain?reload=true"

Keep --days below RETENTION_DAYS (default 7) or the retention job will delete the rows.
"""
import argparse
import csv
import json
import random
import sys
from datetime import datetime, timedelta, timezone

import simulator as sim


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=float, default=6)
    ap.add_argument("--step-min", type=float, default=5)
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    random.seed(args.seed)
    with open(sim.CAMPUS_FILE, encoding="utf-8") as f:
        campus = sim.Campus(json.load(f))
    end = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    t = end - timedelta(days=args.days)
    out = csv.writer(sys.stdout, lineterminator="\n")
    n = 0
    while t < end:
        clock = t.replace(tzinfo=None)
        for msg in campus.step(clock, args.step_min):
            out.writerow([t.isoformat(), msg["asset_id"], msg["building"], msg["type"],
                          clock.strftime("%Y-%m-%d %H:%M"), json.dumps(msg["metrics"])])
            n += 1
        t += timedelta(minutes=args.step_min)
    print(f"backfill: {n} rows, {args.days} days", file=sys.stderr)


if __name__ == "__main__":
    main()
