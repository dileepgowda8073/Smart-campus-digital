# Architecture: Cloud-Based Smart Campus Digital Twin

This document maps the 8-layer design to the code in this repository.

```
 ┌───────────────────────── 1. Physical environment ─────────────────────────┐
 │ 20 classrooms · 4 labs · library · 2 parking lots · 2 water tanks ·        │
 │ 2 corridors · 4 building energy meters      (model: config/campus.json)    │
 └──────────────────────────────────┬─────────────────────────────────────────┘
 2. IoT & sensors                   │  ESP32 nodes (firmware/) or virtual nodes (simulator/)
    PIR · DHT22 · ultrasonic ·      │  JSON telemetry every 2 s
    ACS712 current · water level    ▼
 3. Communication          ┌──────────────────┐  campus/telemetry/{building}/{asset}   (QoS 0)
    MQTT, user/password    │ Mosquitto broker │  campus/cmd/{asset}                    (QoS 1)
                           └────────┬─────────┘  campus/status/{node}  (retained, LWT)
 4. Cloud ingestion                 ▼
    backend/app/runtime.py  MqttBridge (paho thread) → asyncio queue → validation
 5. Data processing         anomaly.py (model residual + rules) · ml_anomaly.py (IsolationForest)
                            forecast.py (load forecast) · db.py (PostgreSQL)
                            archiver.py → S3 (gz JSONL) → Lambda aggregate_telemetry → reports/
 6. Twin management         twin.py: live state of every asset, staleness, summary
                            whatif.py: outage what-if · auto shut-off control loop
 7. Application / viz       FastAPI REST + WebSocket → React dashboard (frontend/)
 8. Security & monitoring   MQTT auth, non-root containers, secrets in env/K8s Secrets,
                            Prometheus /metrics → Grafana dashboard
```

## Data flow for one reading

1. A PIR sensor in classroom C101 sees motion. The ESP32 marks the room occupied and
   publishes `{"asset_id":"C101","metrics":{"occupied":true,"people":45,...}}` to
   `campus/telemetry/A/C101`.
2. Mosquitto delivers it to the backend subscriber `campus/telemetry/+/+`.
3. `Runtime.process` validates it, updates the twin (`DigitalTwin.apply`), runs the
   anomaly detector and buffers it for PostgreSQL. Each asset is stored at most once
   every 10 s.
4. Once a second, every changed asset, the campus summary and the alerts go to all
   dashboards over the WebSocket. Room C101 turns blue on the map.
5. Every 2 minutes, new rows are exported to S3. The S3 event triggers the Lambda,
   which writes an aggregated report.

## 3D visualization

`frontend/src/components/Campus3D.jsx` builds the 3D scene once from the same
`config/campus.json` geometry as the 2D map (1 map px = 0.1 m-scale units):

| Twin asset | 3D representation |
|---|---|
| Classroom, lab, library | Extruded block. The roof is an unlit plane with the layer colour and label, so lighting never distorts the data colour |
| Corridor | Low strip coloured by motion |
| Parking lot | Slots plus one instanced car per occupied slot |
| Water tank | Glass cylinder whose water column scales with `level_pct` |
| Building | Floor slab. Outline turns red, and the label reads "grid down", when its energy meter reports an outage |
| Alert | Badge pinned to the asset's roof (critical badges bob) |

Live updates only change materials, textures and instance counts, so the scene is
never rebuilt. Colour encodings come from `mapStyle.js`, which the 2D map shares, so
both views always agree. three.js (~130 kB gzipped) is lazy-loaded the first time the
3D view opens. If WebGL is unavailable, the dashboard falls back to 2D.

## Twin → physical (closed loop)

The twin doesn't only mirror the campus, it also acts on it:

| Trigger | Action |
|---|---|
| User presses *AC off* on the dashboard | `POST /api/commands/C101` → MQTT `campus/cmd/C101` → relay on the ESP32 |
| A room stays empty with lights/AC on for 30 s (`AUTO_SHUTOFF_AFTER_SECONDS`) | Backend sends `all_off` automatically and logs it as `source=auto` |
| Outage drill | `campus/cmd/campus {"action":"outage"}`: the simulator cuts power and the twin raises `grid_down` |

## Analytics ("AI" layer), current state

* **Model-based anomaly detection.** For every classroom and lab, the twin predicts
  the expected power from the observed state:
  `base + lights + AC × load factor + equipment × kW per machine`.
  An EWMA tracks the mean and variance of the residual (measured minus expected).
  The detector raises `power_spike` when the residual leaves the learned band
  (mean + 4σ, at least 1 kW). While an anomaly is open, the baseline is frozen.
  The simulator injects lab equipment faults so you can see this happen.
* **Rules:** energy waste, overheating, low water, grid down, full parking lot,
  sensor offline.
* **ML anomaly detection** (`backend/app/ml_anomaly.py`): an IsolationForest that learns
  normal room behaviour and flags what no rule names, described below.
* **What-if engine:** `POST /api/simulate/outage` combines building load, backup
  capacity, critical load, occupants, running lab machines and water-tank depletion
  into a severity rating and an action list.

* **ML load forecasting** (`backend/app/forecast.py`), described below.

Planned ML extensions:
1. Occupancy prediction to pre-cool rooms before scheduled classes.
2. Act on the forecast: shed non-critical AC load before a predicted demand-limit breach.

## ML anomaly detection

```
classroom/lab telemetry (the stored 5-min samples) ──► per-room featurizer (tracks how long the AC has been on)
                                                            │
      features: time of day, occupied, people/capacity, AC on, minutes since AC on,
                (measured − expected power) / full load, temperature − 23 °C setpoint
                                                            ▼
 every 30 min ──► IsolationForest (200 trees) on a week of PostgreSQL history,
                  rows the power-spike rule explains left out; threshold = 0.5% quantile of training scores
                                                            │
 live, every 2 s ─► score the newest stored reading per room ─► 3 anomalous in a row → `ml_anomaly` alert
                    (skipped while power spike / energy waste / offline / grid down explain it)
                    3 normal in a row → resolved
                                                            │
        ┌──────────────────────┬────────────────────────────┴──────┬──────────────────────┐
  GET /api/anomaly/model  Prometheus (flag rate, alerts)   S3 models/room-anomaly/   alert with "ML" tag
```

**Physics-informed features.** The twin's power model turns raw readings into deviations
from what it expects. The fault this targets is a failed AC: the unit reports "on" but has
stopped cooling, so the room draws *less* power than expected and warms up. The power-spike
rule only looks for excess power, and the overheat rule only fires above 29 °C while the
room is occupied. The `ml_anomaly` alert names the reading that looks most wrong, by
checking which aspect (power, temperature or usage), when reset to a typical value, makes
the reading look most normal.

**Why the training and scoring use the same samples.** The database keeps one reading per
room every 10 s (5 campus-minutes). A first version scored every live reading (1 campus-
minute). It then saw lab states from 2 minutes into a class, which never occur in the
5-minute training data, and raised false alerts. Scoring only stored readings fixed it.

**Feature selection.** On simulated AC failures (6 clean days to train, then 3 days with
failures injected, 0.5% threshold, 3 readings in a row):

| Features | Failures caught | Median time to alert | False alerts per room-day |
|---|---|---|---|
| all 11 (incl. lights, rest day, lab machines) | 15/25 | 15 min | 0.042 |
| **8 used** | **25/25** | **10 min** | **0.014** |

The three extra features add little information (lights always switch with the AC here)
but dilute the forest's random splits. An IsolationForest also scores a value beyond the
training range like the most extreme normal value. So a power drop alone looks only
"edge of normal". The fault shows up as a combination never seen in normal data: low
power *and* a warm room after the AC has run for a while.

**Overheat doesn't silence the ML alert.** An overheat alert is a symptom. The ML alert
adds the likely cause ("AC may have failed"), so the two can be open together.

## ML load forecasting

```
energy-meter telemetry ──► 5-min campus-time grid per building (runs split at clock resets, outages removed)
      │                                   │
      │ (startup: PostgreSQL history)     ▼
      │                      features: time of day, minute of hour, weekday, horizon,
      │                      current and recent load, yesterday / last week, "now + yesterday's change"
      ▼                                   ▼
 every 10 min ──► HistGradientBoostingRegressor (absolute-error loss) per building, all horizons in one model
                  + split-conformal 80% ranges (per horizon, teaching hours vs off-hours)
                                          │
        ┌───────────────────┬─────────────┴───────────┬──────────────────────┐
  GET /api/forecast   Prometheus gauges       S3 models/load-forecast/   dashboard card
                      (MAE, skill, coverage)  <version>/ + latest/       (chart, peak vs limit)
```

**Testing setup.** Data is split by time, never shuffled. The model is fit on everything
except the last two campus days, ranges are calibrated on the second-to-last day, and
the last day is the test set. Using whole days matters: an early version tested on the
most recent 10% of history, which happened to be night-time. Load is flat at night, so
"no change" looked unbeatable.

**Feature selection.** An offline comparison on the recorded data found two useful
additions. "Minute of the hour" captures the class rhythm (:00–:50 teaching, then a
break). "Now + yesterday's change" captures the daily shape. Together they cut the test
error for the academic blocks by about 20–30%. Replacing the weekday with weekend flags
didn't help.

**Training time.** Using one median model plus conformal ranges, instead of three
quantile models, keeps training at about 8 s for all four buildings on roughly 100k rows.
Training uses at most 4 threads and runs in a worker thread, so ingestion continues
while it trains.

## Moving to AWS

| Local component | AWS service |
|---|---|
| Mosquitto | AWS IoT Core (X.509 device certificates, rules engine) or Mosquitto on EKS |
| Docker Compose | Amazon EKS (`infra/k8s`) or ECS Fargate; images in Amazon ECR |
| PostgreSQL container | Amazon RDS for PostgreSQL (Multi-AZ) |
| SeaweedFS (local S3) | Amazon S3 (`infra/aws/template.yaml`) |
| Lambda tested locally | AWS Lambda, triggered by S3 events (SAM template) |
| Prometheus / Grafana | Amazon Managed Prometheus / Managed Grafana, or self-hosted on EKS |
| `.env` secrets | AWS Secrets Manager + IAM roles for service accounts (IRSA) |

## Scaling notes

* The twin's live state lives in memory, so the backend runs as **one replica**.
  To scale out, use MQTT shared subscriptions (`$share/twin/campus/telemetry/#`)
  and move twin state to Redis.
* Telemetry is downsampled before storage (`DB_SAMPLE_SECONDS`) and kept for
  `RETENTION_DAYS`. The S3 archive keeps everything cheaply.
* For long-term time-series queries, add the TimescaleDB extension to PostgreSQL.
