# Smart Campus Digital Twin (Cloud Computing Project)

A cloud-based virtual replica of a college campus that stays in sync with the real
campus. It combines **IoT + MQTT + cloud data processing + real-time visualization +
anomaly detection**.

Open the dashboard to see:
- which classrooms and labs are occupied, and by how many people
- how much power each building draws, live and over time
- free parking slots and water tank levels
- abnormal energy use: rooms left on while empty, faulty lab equipment
- a machine-learning anomaly detector that spots faults no rule describes, such as a failed AC
- a machine-learning forecast of each building's power use for the next 2 hours
- what would happen in a power outage (what-if simulation)

You can also **control** the campus from the twin, for example switching off the AC in an empty room.

## Architecture (8 layers)

| # | Layer | Implementation |
|---|---|---|
| 1 | Physical environment | `config/campus.json`: 35 assets in 6 zones with map geometry and power models |
| 2 | IoT & sensors | `firmware/`: ESP32 node (PIR, DHT22, ACS712, relays) · `simulator/`: 35 virtual ESP32 nodes |
| 3 | Communication | Eclipse **Mosquitto** MQTT broker with authentication · topics `campus/telemetry/…`, `campus/cmd/…` |
| 4 | Cloud ingestion | `backend/app/runtime.py`: MQTT subscriber, validation, buffered writes |
| 5 | Data processing | **PostgreSQL** time series · rule + **ML (IsolationForest)** anomaly detection · **ML load forecasting** · **S3** archive · **AWS Lambda** aggregation |
| 6 | Twin management | `backend/app/twin.py` live state · `whatif.py` outage simulation · auto shut-off loop |
| 7 | Application & viz | **FastAPI** REST + WebSocket · **React** dashboard: live 2D map + **3D campus (three.js)**, charts, controls |
| 8 | Security & monitoring | MQTT auth, non-root containers, secrets via env/K8s Secrets · **Prometheus + Grafana** |

Details and data flow: [docs/architecture.md](docs/architecture.md)

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | React 18 + Vite, SVG 2D map and charts, **three.js** 3D campus, served by nginx |
| Backend | Python 3.12, FastAPI, SQLAlchemy (async), paho-mqtt |
| Database | PostgreSQL 16 (SQLite fallback for quick local runs) |
| Messaging | MQTT (Eclipse Mosquitto 2) |
| Cloud storage | Amazon S3 (SeaweedFS as a local S3-compatible stand-in) |
| Serverless | AWS Lambda (`infra/aws/lambda`), deployed with AWS SAM |
| Containers | Docker, Docker Compose |
| Orchestration | Kubernetes (`infra/k8s`, Kustomize) |
| Monitoring | Prometheus + Grafana (dashboard provisioned automatically) |
| Machine learning | scikit-learn gradient boosting (load forecast), IsolationForest (room anomalies), statistical anomaly detection |
| Hardware | ESP32, PIR, DHT22, ACS712, relays |

## Quick start

You need Docker Desktop.

```bash
cp .env.example .env          # change the passwords
docker compose up --build -d
```

| What | URL |
|---|---|
| Dashboard | http://localhost:3000 |
| API docs (Swagger) | http://localhost:8000/docs |
| Grafana (dashboard "Smart Campus Digital Twin") | http://localhost:3001 |
| Prometheus | http://localhost:9090 |
| S3 file browser (archived telemetry) | http://localhost:8888/buckets/ |

The campus clock starts at 08:30 and runs 30× faster than real time
(`SIM_SPEED`, `SIM_START_HOUR` in `.env`). Classes start at 09:00, about a minute
after startup.

Stop with `docker compose down`. Add `-v` to also delete stored data.

### One-command start on Windows (PowerShell)

`run.ps1` does all of the above for you: checks Docker, creates `.env`, builds and starts
the stack, waits until the backend is healthy and opens the dashboard.
Double-click `run.cmd`, or in PowerShell:

```powershell
.\run.ps1              # start everything with Docker
.\run.ps1 -Backfill    # also add 6 past days so the ML forecast works immediately (once)
.\run.ps1 dev          # no-Docker dev mode: backend, simulator and frontend in 3 windows
.\run.ps1 status       # containers + backend health
.\run.ps1 logs         # follow backend and simulator logs
.\run.ps1 stop         # stop, keep data      (.\run.ps1 reset deletes all data)
```

If PowerShell blocks the script: `powershell -ExecutionPolicy Bypass -File .\run.ps1`.

### Things to try

1. Click a classroom on the map to see live readings, a history chart and remote-control buttons.
2. Switch the map layer to **Energy** or **Temperature**.
3. Press **3D** (or open http://localhost:3000/?view=3d). Drag to orbit, right-drag to pan,
   scroll to zoom and click any room. Rooms, parked cars and water levels update live.
4. Wait for a class to end. Some rooms are "forgotten" with the AC on. The twin raises
   **energy waste** and switches them off automatically after 30 s.
5. Lab equipment faults appear randomly and show up as a critical **power spike**.
6. **What-if: power outage**: choose buildings and a duration, then run the simulation.
7. Open *Run a live drill* and cut power to a block. The twin detects `grid_down` within seconds.
8. Scroll to **Load forecast**: the next 2 campus hours per building, with an 80% range,
   the expected peak against the 80 kW demand limit, and the model's test results.
9. Watch the alerts for one tagged **ML**: "AC may have failed". The simulator breaks a
   room's AC now and then (it reports on but stops cooling). Click the room and press
   **Reset AC fault** to send a technician.

### Using the dashboard

- **Live twin** and **Explore** pages (top bar). Explore keeps its filters in the URL, so a view can be shared.
- **Quick search:** press `/` or `Ctrl+K` to jump to any room, sensor or action.
- **Summary tiles** show a 10-minute trend and open Explore pre-filtered when clicked.
- **Notifications** pop up for critical and ML alerts (bell button or `N`: Important / All / Off).
- **Explore:** filter, sort, compare up to 8 assets over time, room-usage heatmap, alert and command history;
  click a row for details and remote control.
- Risky commands (cutting power, switching off an occupied room) ask for confirmation.
- Light / dark / auto theme (`T`), help and all shortcuts (`?`).

## ML load forecasting

The backend trains one gradient-boosted tree model per building (scikit-learn) to predict
power use for the next 2 campus hours, in 5-minute steps:

- **Inputs:** time of day, minute within the hour (class periods), weekday, current and
  recent load, and the same time yesterday and last week.
- **Range:** an 80% range calibrated from the model's own errors on data it hasn't seen
  (split-conformal prediction).
- **Testing:** trained on everything except the last two campus days, ranges calibrated on
  the second-to-last day, tested on the last day. Compared with "no change" and
  "same as yesterday".
- **Retraining:** every 10 minutes (`FORECAST_RETRAIN_SECONDS`). Each version is saved to
  S3 under `models/load-forecast/<version>/` (`model.joblib` + `metrics.json`) and
  exported to Prometheus/Grafana.

The first training needs one campus day of history (about 48 minutes at `SIM_SPEED=30`).
To start with a week of history, backfill simulated past days:

```bash
docker compose run --rm -T simulator python backfill.py --days 6 | docker compose exec -T postgres psql -U twin -d campus_twin -c "COPY telemetry(ts,asset_id,building,type,sim_time,metrics) FROM STDIN WITH (FORMAT csv)"
curl -X POST "http://localhost:8000/api/forecast/retrain?reload=true"
```

Results from the last test day in this repo's run (MAE, lower is better):

| Building | Model | "No change" | "Same as yesterday" | 80% range coverage |
|---|---|---|---|---|
| Block A | **0.73 kW** | 2.47 | 1.07 | 95% |
| Block B | **0.64 kW** | 2.43 | 0.67 | 87% |
| Labs | 1.90 kW | 3.56 | **1.63** | 78% |
| Library | **0.07 kW** | 0.66 | 0.21 | 83% |

The labs are the hard case: the simulator injects random equipment faults that no model
can see coming. The dashboard always shows the current numbers, including where a naive
baseline wins.

## ML anomaly detection

Rules catch the faults someone wrote them for. An **IsolationForest** (scikit-learn) learns
how classrooms and labs normally behave and flags readings that don't fit:

- **Inputs:** time of day, occupancy, AC on and for how long, power compared with what the
  twin's power model expects, and temperature compared with the 23 °C setpoint.
- **Alerts:** 3 anomalous readings in a row (10 campus-minutes) open an `ml_anomaly` alert that
  says what looks wrong, e.g. *"Classroom 107: AC may have failed. It reports on for 40 min but
  the room is 28.5°C and draws 0.8 kW (expected ~1.9 kW)"*. It stays quiet while a rule
  already explains the room (power spike, energy waste, outage, offline sensor).
- **Training:** every 30 minutes (`ANOMALY_RETRAIN_SECONDS`) on the stored history, saved to S3
  under `models/room-anomaly/<version>/`. The dashboard shows how often it fires on held-out data.
- **Testing:** the simulator injects AC failures (`HVAC_FAULT_RATE_PER_HOUR`, default 0.3). In
  `backend/tests/test_ml_anomaly.py` the model trains on 6 clean simulated days, then replays 2
  days with failures: it caught **16 of 16 failures with 0 false alerts in 48 room-days**.
  Design notes and the feature comparison: [docs/architecture.md](docs/architecture.md#ml-anomaly-detection).

## API overview

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Broker, database and simulator status |
| GET | `/api/campus` | Static campus model |
| GET | `/api/twin` · `/api/twin/{id}` | Live twin state and summary |
| GET | `/api/assets/{id}/history?minutes=30` | Time series for one asset |
| GET | `/api/energy/history?minutes=30&bucket=20` | Power per building |
| GET | `/api/alerts?active=false` | Open alerts / alert history |
| POST | `/api/commands/{id}` | Send a command (`lights_off`, `hvac_off`, `all_off`, `reset` (clears equipment/AC faults), `pump`) |
| POST | `/api/commands/campus` | Outage drill (`outage` / `restore`) |
| POST | `/api/simulate/outage` | What-if outage analysis |
| GET | `/api/forecast?building=ALL` | ML load forecast (median + 80% range) and model metrics |
| POST | `/api/forecast/retrain?reload=true` | Retrain now (`reload` re-reads history from the database) |
| GET | `/api/anomaly/model` | ML anomaly model: status, held-out results, latest score per room |
| POST | `/api/anomaly/retrain` | Retrain the anomaly model now |
| WS | `/ws` | Live updates (snapshot, then a delta every second) |
| GET | `/metrics/` | Prometheus metrics |

## Project layout

```
config/campus.json          campus model shared by all services
simulator/                  virtual ESP32 sensor nodes (MQTT publisher/subscriber)
firmware/                   real ESP32 Arduino sketch
mosquitto/                  broker configuration
backend/app/                FastAPI digital-twin service
  twin.py  anomaly.py  ml_anomaly.py  forecast.py  whatif.py  runtime.py  db.py  archiver.py  metrics.py  main.py
backend/tests/              unit tests (pytest)
frontend/                   React dashboard (src/components/Campus3D.jsx = 3D view)
infra/monitoring/           Prometheus config, Grafana provisioning and dashboard
infra/k8s/                  Kubernetes manifests (kubectl apply -k)
infra/aws/                  SAM template + Lambda function
docs/architecture.md        design notes, AWS mapping, scaling
```

## Development without Docker

```bash
# backend (uses SQLite unless DATABASE_URL is set; needs a broker on localhost:1883)
cd backend
python -m venv .venv && .venv\Scripts\activate      # Windows
pip install -r requirements-dev.txt
pytest
uvicorn app.main:app --reload

# simulator
cd simulator && pip install -r requirements.txt && python simulator.py

# frontend (proxies /api and /ws to localhost:8000)
cd frontend && npm install && npm run dev            # http://localhost:5173
```

If the broker requires a login, set `MQTT_USERNAME` and `MQTT_PASSWORD` in your shell.
`docker compose up mosquitto postgres` starts only the infrastructure.

> **Tip:** this folder is inside OneDrive. `node_modules` and `.venv` contain thousands
> of files that OneDrive will try to sync. Consider moving the project out of OneDrive
> or excluding those folders.

## Kubernetes

```bash
docker compose build                                   # builds campus-twin/*:0.1.0 images
cp infra/k8s/secrets.env.example infra/k8s/secrets.env # edit passwords
kubectl apply -k infra/k8s
kubectl -n campus-twin port-forward svc/frontend 8080:80   # http://localhost:8080
```

Docker Desktop's built-in Kubernetes can use the locally built images directly.
For EKS, push the images to ECR and update `images:` in `infra/k8s/kustomization.yaml`.

## AWS (serverless part)

```bash
sam build -t infra/aws/template.yaml
sam deploy --guided            # creates the encrypted S3 bucket + Lambda trigger
```

Then set `S3_BUCKET` on the backend. Leave `S3_ENDPOINT_URL` empty and give the pod
or task an IAM role. Every archived file then gets a `reports/…summary.json`.

## Connecting a real ESP32

1. Open `firmware/esp32_classroom_node/` in the Arduino IDE (board: ESP32 Dev Module).
   Install PubSubClient, ArduinoJson 7 and the DHT sensor library.
2. Copy `config.example.h` to `config.h` and set Wi-Fi, the broker IP (your PC) and the MQTT password.
3. Set `SIM_EXCLUDE=C101` in `.env` and run `docker compose up -d simulator`.
   The virtual C101 goes quiet, and the real room takes its place on the map.

## Roadmap

- [x] ML load forecasting (gradient boosting + conformal prediction intervals)
- [x] IsolationForest anomaly model (finds failed ACs that no rule describes)
- [ ] Occupancy prediction for pre-cooling
- [x] 3D campus view (three.js) on top of the same twin API
- [ ] 3D: multi-storey buildings and floor switching; glTF models of the real campus
- [ ] User login (Amazon Cognito / JWT) and role-based control permissions
- [ ] TLS on MQTT (port 8883) and X.509 device certificates (AWS IoT Core)
- [ ] CI pipeline (GitHub Actions: tests, image build, push to ECR)
